
const axios = require('axios');
const axiosRetry = require('axios-retry').default;

// 预定义的用户代理池，模拟不同浏览器和环境
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0',
  'Mozilla/5.0 (X11; Linux x86_64; rv:152.0) Gecko/20100101 Firefox/152.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0',
  'Mozilla/5.0 (Windows NT 6.1; WOW64; Trident/7.0; rv:11.0) like Gecko',
  'Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/39.0.2171.71 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.11 (KHTML, like Gecko) Chrome/23.0.1271.64 Safari/537.11',
  'Mozilla/5.0 (Windows NT 5.1) AppleWebKit/535.11 (KHTML, like Gecko) Chrome/17.0.963.84 Safari/535.11 SE 2.X MetaSr 1.0',
  'Mozilla/5.0 (Linux; U; Android 2.2.1; zh-cn; HTC_Wildfire_A3333 Build/FRG83D) AppleWebKit/533.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/533.1'
];

/**
 * 获取随机 User-Agent
 * @returns {string} 随机选择的 UA 字符串
 */
function getRandomUA() {
  const index = Math.floor(Math.random() * USER_AGENTS.length);
  return USER_AGENTS[index];
}

/**
 * 创建 Axios 实例并配置重试策略
 */
const createAxiosInstance = () => {
  const instance = axios.create({
    timeout: 30000,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
      'Connection': 'keep-alive',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache'
    }
  });

  axiosRetry(instance, {
    retries: 10,
    retryDelay: (retryCount) => {
      const baseDelay = 5000;
      const delay = baseDelay * Math.pow(2, retryCount) + Math.random() * 500;
      return Math.min(delay, 10000);
    },
    retryCondition: (error) => {
      if (error.code === 'ENOTFOUND') {
        return false;
      }
      return axiosRetry.isNetworkOrIdempotentRequestError(error) ||
             (error.response && error.response.status >= 500) ||
             (error.response && error.response.status === 429) ||
             error.code === 'ECONNABORTED' ||
             error.code === 'ECONNRESET' ||
             error.code === 'ETIMEDOUT';
    },
    shouldResetTimeout: true,
    onRetry: (retryCount, error, requestConfig) => {
      const status = error.response?.status || 'N/A';
      const code = error.code || 'N/A';
      console.warn(`[Req.js] 请求失败(状态码: ${status}, 错误码: ${code})，正在进行第 ${retryCount} 次重试... URL: ${requestConfig.url}`);
      if (requestConfig.headers) {
        requestConfig.headers['User-Agent'] = getRandomUA();
      } else {
        requestConfig.headers = { 'User-Agent': getRandomUA() };
      }
    }
  });

  instance.interceptors.request.use((config) => {
    if (!config.headers['User-Agent']) {
      config.headers['User-Agent'] = getRandomUA();
    }
    return config;
  }, (error) => {
    return Promise.reject(error);
  });

  return instance;
};

const httpClient = createAxiosInstance();

/**
 * 封装 GET 请求
 * @param {string} url - 请求地址
 * @param {object} params - 查询参数
 * @param {object} config - 额外配置
 * @returns {Promise<any>} 响应数据
 */
const logRequestError = (method, url, error) => {
  const status = error.response?.status || 'N/A';
  const responseData = error.response?.data;
  const responseSummary = responseData ? 
    typeof responseData === 'string' ? responseData.substring(0, 200) : 
    JSON.stringify(responseData).substring(0, 200) : 'N/A';
  console.error(`[Req.js] ${method} 请求失败: ${url}`);
  console.error(`  - 状态码: ${status}`);
  console.error(`  - 错误信息: ${error.message}`);
  if (responseSummary !== 'N/A') {
    console.error(`  - 响应摘要: ${responseSummary}`);
  }
};

const get = (url, params = {}, config = {}) => {
  return httpClient.get(url, { params, ...config })
    .then(response => response)
    .catch(error => {
      logRequestError('GET', url, error);
      throw error;
    });
};

const post = (url, data = {}, config = {}) => {
  return httpClient.post(url, data, config)
    .then(response => response)
    .catch(error => {
      logRequestError('POST', url, error);
      throw error;
    });
};

const put = (url, data = {}, config = {}) => {
  return httpClient.put(url, data, config)
    .then(response => response)
    .catch(error => {
      logRequestError('PUT', url, error);
      throw error;
    });
};

const del = (url, config = {}) => {
  return httpClient.delete(url, config)
    .then(response => response)
    .catch(error => {
      logRequestError('DELETE', url, error);
      throw error;
    });
};

module.exports = {
  get,
  post,
  put,
  delete: del,
  // instance: httpClient // 导出原始实例以供高级用户自定义
};
