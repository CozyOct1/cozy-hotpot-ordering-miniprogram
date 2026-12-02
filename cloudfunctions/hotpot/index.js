/**
 * 小火锅点餐云端入口。
 * 所有经营操作使用微信登录身份。管理员口令只用于首次绑定店主。
 */
const cloud = require('wx-server-sdk');
const store = require('./lib/db');
const dispatch = require('./lib/dispatch');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
store.bind(cloud.database());

exports.main = async (input) => {
    const { OPENID } = cloud.getWXContext();
    return dispatch(input || {}, OPENID, cloud);
};
