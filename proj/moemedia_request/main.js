
/*
参考 get_list.js 和 get_info.js 生成一个 获取近期更新数据的nodejs 脚本

获取近期更新的影视剧列表: 
    const listUrl = `${site.api}?ac=list&t=${type.type_id}&pg=${pageIndex}&h=${hours}`;
    hours 是近期的小时数，默认 24小时

    请求链接可以获取到vod_id列表

使用请求的vod_id列表，请求影视剧信息
    const requestUrl = `${site.api}?ac=detail&ids=${idsStr}`;
    idsStr是逗号分隔的vod_id字符串，比如：178119,178077,177774
    每次请求vod_id数量为15个

步骤：

读取 site_cfg.json 

根据site_cfg配置，分站点，分类别(group)，获取近期更新的影视剧列表（请求内容可参考：out/haohuazy/爱情片_1.json），进而获取影视剧信息列表（请求内容可参考：out_details/haohuazy/爱情片_25738,25729,25728,25706,25672.json）

影视剧信息列表数据清洗，只保留影视剧信息列表中每个元素的下面这些字段：
    vod_name
    vod_sub
    vod_en
    vod_letter
    vod_tag
    vod_class
    vod_pic
    vod_actor
    vod_director
    vod_blurb
    vod_pubdate
    vod_area
    vod_lang
    vod_year
    vod_time
    vod_content
    vod_play_from
    vod_play_server
    vod_play_note
    vod_play_url

    同时，给这些元素增加字段 1. vid（参考 concat_info.js 中vid的生成方法） 2. group 影视剧的类别（group） 

数据清洗后，合并为一个数据集
数据集结构：
{
    <site name(site_cfg中每个站点的的name)>:[
        { vid:xxxxx, group: xxxx, vod_name: xxxx, vod_sub: xxxx, .... },
        { vid:xxxxx, group: xxxx, vod_name: xxxx, vod_sub: xxxx, .... }, ....
    ], 
    <site name(site_cfg中每个站点的的name)>:[
        { vid:xxxxx, group: xxxx, vod_name: xxxx, vod_sub: xxxx, .... },
        { vid:xxxxx, group: xxxx, vod_name: xxxx, vod_sub: xxxx, .... }, ....
    ], 
    ....
}

数据集对象转换为JSON文本，然后gz压缩（使用nodejs自带的 node:zlib 库），保存为 gz 文件

*/

const { get } = require('./req.js');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');

const siteCfg = require('./site_cfg.json');

/**
 * 近期更新小时数，默认 24 小时
 */
const DEFAULT_UPDATE_HOURS = 24 * 1;
/**
 * 请求随机延迟范围，单位毫秒
 */
const REQUEST_DELAY_MIN = 2000;
const REQUEST_DELAY_MAX = 3000;
/**
 * 检测站点连通性超时时间，单位毫秒
 */
const PRECHECK_TIMEOUT = 8000;
/**
 * 每次详情请求携带的 vod_id 数量
 */
const DETAIL_CHUNK_SIZE = 15;
/**
 * 单次请求超时时间，单位毫秒
 */
const REQUEST_TIMEOUT = 15000;
/**
 * 单次请求最大重试次数
 * 注：req.js 默认重试 10 次、超时 30s，站点故障时单个请求最坏要 6 分钟以上
 */
const REQUEST_RETRIES = 3;
/**
 * 同时处理的站点数量（不同站点是不同域名，并行不会放大单站点的请求频率）
 */
const SITE_CONCURRENCY = 4;
/**
 * 站点连续失败多少次后，放弃该站点的剩余分类
 */
const SITE_FAIL_LIMIT = 8;
/**
 * 整个任务的总耗时上限，超时后直接写入已获取的数据，避免任务无限跑
 */
const GLOBAL_DEADLINE_MS = 50 * 60 * 1000;

/**
 * 任务开始时间，用于计算总耗时和判断是否超时
 */
const startedAt = Date.now();

/**
 * 是否已超过任务总耗时上限
 */
function isDeadlineReached() {
    return Date.now() - startedAt > GLOBAL_DEADLINE_MS;
}
/**
 * 输出目录：仓库根目录下的 MoeMediaRepository
 * 脚本位于 <repo>/proj/moemedia_request/，因此 ../.. 即仓库根目录
 */
const OUTPUT_DIR = path.resolve(__dirname, '../..', 'MoeMediaRepository');

/**
 * 数据清洗时只保留的字段
 */
const KEEP_FIELDS = [
    'vod_name',
    'vod_sub',
    'vod_en',
    'vod_letter',
    'vod_tag',
    'vod_class',
    'vod_pic',
    'vod_actor',
    'vod_director',
    'vod_blurb',
    'vod_pubdate',
    'vod_area',
    'vod_lang',
    'vod_year',
    'vod_time',
    'vod_content',
    'vod_play_from',
    'vod_play_server',
    'vod_play_note',
    'vod_play_url'
];

/**
 * 将 vod_year 统一转换为 4 位整数年份字符串
 * 支持：2026、2026.0、'2026'、'2026.0'、'2026–'、'1995–1999'
 * 无法解析（空、0、剧情等）返回空字符串
 * @param {*} value - 原始年份值
 * @returns {string} - 4 位年份字符串，无法解析时为空字符串
 */
function normalizeYear(value) {
    if (value === null || value === undefined) return '';

    let text;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return '';
        text = String(Math.trunc(value));
    } else {
        text = String(value).trim();
    }
    if (!text) return '';

    // 标准年份：2026 / 2026.0 / '2026' / '2026.0'
    const exact = text.match(/^(\d{4})(?:\.\d+)?$/);
    if (exact) return exact[1];

    // 区间或带后缀：2026– / 1995–1999，取第一个 19xx/20xx/21xx 年份
    const loose = text.match(/(?:^|\D)((?:19|20|21)\d{2})(?:\D|$)/);
    return loose ? loose[1] : '';
}

/**
 * 归一化单条详情：在数据解析的最早阶段把 vod_year 转成 4 位整数字符串
 * @param {object} detail - 接口返回的原始影视剧详情
 * @returns {object} - 归一化后的详情对象
 */
function normalizeDetail(detail) {
    if (!detail || typeof detail !== 'object') return detail;
    return { ...detail, vod_year: normalizeYear(detail.vod_year) };
}

async function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 随机等待 2000-3000 毫秒，避免对目标服务器造成过大压力
 */
async function waitRandom() {
    const ms = REQUEST_DELAY_MIN + Math.floor(Math.random() * (REQUEST_DELAY_MAX - REQUEST_DELAY_MIN + 1));
    await delay(ms);
    return ms;
}

/**
 * 检测站点连通性
 */
async function precheckSite(api, name) {
    console.log(`[Get Update] 正在检测站点: ${name} (${api})`);
    try {
        const response = await get(api, {}, {
            timeout: PRECHECK_TIMEOUT,
            // 连通性检测只需要一次重试，失败就跳过该站点
            'axios-retry': { retries: 1, retryDelay: () => 1000 }
        });
        if (response && response.data) {
            console.log(`[Get Update] 站点 ${name} 检测通过 ✅`);
            return true;
        }
        console.log(`[Get Update] 站点 ${name} 响应异常，跳过 ❌`);
        return false;
    } catch (error) {
        console.error(`[Get Update] 站点 ${name} 检测失败，跳过 ❌ - ${error.message}`);
        return false;
    }
}

/**
 * 请求接口并返回 data
 * 请求前随机延迟；请求失败时返回 null，不中断整体流程
 */
async function requestJson(url) {
    // 已超时则不再发起新请求，交由调用方尽快收尾
    if (isDeadlineReached()) return null;

    const waited = await waitRandom();
    console.log(`[Get Update] [${(new Date()).toLocaleString()}] 等待${waited}毫秒后请求: ${url}`);
    try {
        const res = await get(url, {}, {
            timeout: REQUEST_TIMEOUT,
            // 覆盖 req.js 的默认重试策略，避免单个坏请求长时间阻塞任务
            'axios-retry': {
                retries: REQUEST_RETRIES,
                retryDelay: (retryCount) => Math.min(1000 * Math.pow(2, retryCount), 5000)
            }
        });
        if (!res || !res.data) return null;
        return res.data;
    } catch (error) {
        console.error(`[Get Update] 请求失败: ${url} - ${error.message}`);
        return null;
    }
}

/**
 * 限制并发数地执行异步任务，返回结果顺序与输入一致
 * @param {Array} items - 待处理列表
 * @param {number} limit - 最大并发数
 * @param {(item: any, index: number) => Promise<any>} worker - 处理函数
 * @returns {Promise<Array>} 结果数组
 */
async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const runnerCount = Math.min(limit, items.length);
    const runners = Array.from({ length: runnerCount }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await worker(items[index], index);
        }
    });
    await Promise.all(runners);
    return results;
}

/**
 * 分站点、分类别(group)获取近期更新的 vod_id 列表
 * 使用 ac=list 接口，自动处理分页
 * @param {object} site - 站点配置对象
 * @param {number} hours - 近期小时数
 * @returns {Promise<Map<string, string>>} vod_id -> group 的映射
 */
async function fetchUpdateIds(site, hours) {
    const idGroupMap = new Map();
    let consecutiveFailures = 0;

    typesLoop:
    for (const typeInfo of site.type || []) {
        if (isDeadlineReached()) {
            console.log(`[Get Update] [${site.name}] 已达任务总耗时上限，停止获取更新列表`);
            break;
        }
        const typeId = typeInfo.type_id;
        const typeName = typeInfo.type_name;
        const group = typeInfo.group || '';

        let pageIndex = 1;
        let pageCount = 1;

        while (pageIndex <= pageCount) {
            const listUrl = `${site.api}?ac=list&t=${typeId}&pg=${pageIndex}&h=${hours}`;
            const data = await requestJson(listUrl);
            if (!data) {
                consecutiveFailures++;
                console.log(`[Get Update] [${site.name}] ${typeName} 第${pageIndex}页请求失败，跳过该类别`);
                if (consecutiveFailures >= SITE_FAIL_LIMIT) {
                    console.log(`[Get Update] [${site.name}] 连续失败 ${consecutiveFailures} 次，放弃该站点剩余分类`);
                    break typesLoop;
                }
                break;
            }
            consecutiveFailures = 0;

            if (pageIndex === 1) {
                pageCount = parseInt(data.pagecount) || 1;
            }

            const list = data.list;
            if (!Array.isArray(list) || list.length === 0) {
                console.log(`[Get Update] [${site.name}] ${typeName} 第${pageIndex}页无数据`);
                break;
            }

            for (const item of list) {
                if (item.vod_id != null && item.vod_id !== '') {
                    const key = String(item.vod_id);
                    if (!idGroupMap.has(key)) {
                        idGroupMap.set(key, group);
                    }
                }
            }
            console.log(`[Get Update] [${site.name}] ${typeName} ${group} 第${pageIndex}/${pageCount}页获取 ${list.length} 条，累计 ${idGroupMap.size} 个 vod_id`);

            pageIndex++;
        }
    }

    return idGroupMap;
}

/**
 * 根据 vod_id 列表获取影视剧详情
 * 每 DETAIL_CHUNK_SIZE 个 id 请求一次 ac=detail 接口
 * @param {object} site - 站点配置对象
 * @param {Map<string, string>} idGroupMap - vod_id -> group 的映射
 * @returns {Promise<object[]>} 影视剧详情数组
 */
async function fetchDetails(site, idGroupMap) {
    const ids = Array.from(idGroupMap.keys());
    const details = [];
    let consecutiveFailures = 0;

    for (let i = 0; i < ids.length; i += DETAIL_CHUNK_SIZE) {
        if (isDeadlineReached()) {
            console.log(`[Get Update] [${site.name}] 已达任务总耗时上限，停止获取详情`);
            break;
        }
        const chunk = ids.slice(i, i + DETAIL_CHUNK_SIZE);
        const idsStr = chunk.join(',');
        const batchNo = Math.floor(i / DETAIL_CHUNK_SIZE) + 1;
        const detailUrl = `${site.api}?ac=detail&ids=${idsStr}`;

        const data = await requestJson(detailUrl);
        if (!data) {
            consecutiveFailures++;
            console.log(`[Get Update] [${site.name}] 详情第${batchNo}批请求失败: ${idsStr}`);
            if (consecutiveFailures >= SITE_FAIL_LIMIT) {
                console.log(`[Get Update] [${site.name}] 连续失败 ${consecutiveFailures} 次，放弃该站点剩余详情`);
                break;
            }
            continue;
        }
        if (data.code !== 1) {
            consecutiveFailures++;
            console.log(`[Get Update] [${site.name}] 详情第${batchNo}批业务返回失败，code=${data.code}, msg=${data.msg || ''}`);
            if (consecutiveFailures >= SITE_FAIL_LIMIT) {
                console.log(`[Get Update] [${site.name}] 连续失败 ${consecutiveFailures} 次，放弃该站点剩余详情`);
                break;
            }
            continue;
        }
        consecutiveFailures = 0;
        if (Array.isArray(data.list) && data.list.length > 0) {
            // 在解析的最早阶段归一化 vod_year，后续过滤、清洗、生成 vid 都使用整数年份
            details.push(...data.list.map(normalizeDetail));
            console.log(`[Get Update] [${site.name}] 详情第${batchNo}批获取 ${data.list.length} 条`);
        } else {
            console.log(`[Get Update] [${site.name}] 详情第${batchNo}批返回空数据`);
        }
    }

    return details;
}

/**
 * 生成 vid，参考 concat_info.js 中的生成方法
 * md5(`${vod_name}|${vod_en}|${vod_year}|${group}`)
 */
function buildVid(detail, group) {
    const name = detail.vod_name || '';
    const en = detail.vod_en || '';
    // 兜底归一化，确保 vid 始终使用 4 位整数年份
    const year = normalizeYear(detail.vod_year);
    return crypto.createHash('md5').update(`${name}|${en}|${year}|${group}`, 'utf-8').digest('hex');
}

/**
 * 数据清洗：只保留 KEEP_FIELDS 字段，并增加 vid 和 group 字段
 * @param {object} detail - 原始影视剧详情对象
 * @param {string} group - 影视剧类别（group）
 * @returns {object} 清洗后的对象
 */
function cleanDetail(detail, group) {
    const cleaned = {
        vid: buildVid(detail, group),
        group: group
    };
    for (const field of KEEP_FIELDS) {
        cleaned[field] = detail[field] !== undefined ? detail[field] : '';
    }
    // 输出前再次确保年份为 4 位整数字符串
    cleaned.vod_year = normalizeYear(cleaned.vod_year);
    return cleaned;
}

async function main() {
    // 命令行参数：node get_update.js [hours] [outputFile]
    const hours = Number.parseInt(process.argv[2], 10) || DEFAULT_UPDATE_HOURS;
    

    console.log(`[Get Update] 开始获取近期 ${hours} 小时的更新数据...`);

    // 1. 并行检测站点连通性
    console.log('\n[Get Update] 开始检测所有站点连通性...');
    const siteKeys = Object.keys(siteCfg);
    const precheckResults = await mapLimit(siteKeys, siteKeys.length, async (siteUrl) => {
        const site = siteCfg[siteUrl];
        return (await precheckSite(site.api, site.name)) ? siteUrl : null;
    });
    const availableSites = precheckResults.filter(Boolean);
    console.log(`\n[Get Update] 检测完成，可用站点: ${availableSites.length}/${siteKeys.length}`);
    if (availableSites.length === 0) {
        console.error('[Get Update] 没有可用站点，程序退出');
        process.exit(0);
    }

    // 2. 分站点、分类别(group)获取近期更新列表及影视剧信息
    //    不同站点是不同域名，按站点并行处理，站点内部保持串行 + 请求间隔，不放大单站点 QPS
    const dataSet = {};
    console.log(`\n[Get Update] 开始获取数据，站点并发度: ${Math.min(SITE_CONCURRENCY, availableSites.length)}`);
    await mapLimit(availableSites, SITE_CONCURRENCY, async (siteUrl) => {
        const site = siteCfg[siteUrl];
        console.log(`\n[Get Update] ========== 开始获取 ${site.name} 更新数据 ==========`);

        const idGroupMap = await fetchUpdateIds(site, hours);
        console.log(`[Get Update] [${site.name}] 共获取 ${idGroupMap.size} 个更新 vod_id`);

        if (idGroupMap.size === 0) {
            dataSet[site.name] = [];
            console.log(`[Get Update] ========== ${site.name} 无更新数据 ==========`);
            return;
        }

        const details = await fetchDetails(site, idGroupMap);

        // 数据清洗前，过滤掉 vod_name、vod_en、vod_year 为空或空字符串的元素
        const isValid = (value) => value !== null && value !== undefined && String(value).trim() !== '';
        const filteredDetails = details.filter(detail =>
            isValid(detail.vod_name) && isValid(detail.vod_en) && isValid(detail.vod_year)
        );
        if (filteredDetails.length !== details.length) {
            console.log(`[Get Update] [${site.name}] 过滤无效元素 ${details.length - filteredDetails.length} 条（vod_name/vod_en/vod_year 为空）`);
        }

        const cleanedList = filteredDetails.map(detail => {
            const group = idGroupMap.get(String(detail.vod_id)) || '';
            return cleanDetail(detail, group);
        });
        dataSet[site.name] = cleanedList;
        console.log(`[Get Update] ========== ${site.name} 获取完成，清洗后 ${cleanedList.length} 条 ==========`);
    });

    // 3. 合并为数据集，转换为 JSON 文本后 gz 压缩保存
    const jsonText = JSON.stringify(dataSet);
    const gzBuffer = gzipSync(Buffer.from(jsonText, 'utf-8'));
    const now = new Date();
    const outFile = process.argv[3] || path.join(OUTPUT_DIR, `./${now.getFullYear()}/${now.getMonth()+1}/${now.getDate()}.json.gz`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, gzBuffer);

    const total = Object.values(dataSet).reduce((sum, list) => sum + list.length, 0);
    console.log(`\n[Get Update] 数据已保存: ${outFile}`);
    console.log(`[Get Update] 站点数: ${Object.keys(dataSet).length}，总条数: ${total}`);
    console.log(`[Get Update] 原始 JSON 大小: ${Buffer.byteLength(jsonText)} 字节，gz 压缩后: ${gzBuffer.length} 字节`);
    console.log(`[Get Update] 总耗时: ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`);
}

main().catch(error => {
    console.error('[Get Update] 程序执行出错:', error.message);
    process.exit(1);
});
