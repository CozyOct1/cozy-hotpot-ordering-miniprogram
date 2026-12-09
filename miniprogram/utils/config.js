const domain = require('./domain');
const { ENV_ID, HTTP_API_URL } = require('./config.local');

module.exports = {
    ENV_ID,
    HTTP_API_URL,
    SHOP_NAME: '小牛火锅点餐',
    CLOUD_FUNCTION: 'hotpot',
    DEMO_ADMIN_PIN: '1234',
    TABLE_QR_PATH: 'pages/index/index',
    STATUS_TEXT: domain.STATUS_TEXT,
    STATUS_FLOW: domain.STATUS_FLOW,
    STATUS_ORDER: domain.STATUS_ORDER,
};
