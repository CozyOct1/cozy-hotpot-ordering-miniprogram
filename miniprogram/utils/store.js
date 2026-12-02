/**
 * 统一数据层入口 —— 页面只依赖这个文件，不直接碰 wx.cloud 或本地存储。
 * 配置 HTTPS 接口或微信云环境后进入云端模式。两项均留空时使用本地演示数据。
 */
const config = require('./config');
const local = require('./local-store');
const cloud = require('./cloud-store');

let impl = local;
let mode = 'local';

function init() {
    if (config.HTTP_API_URL || config.ENV_ID) {
        try {
            cloud.init();
            impl = cloud;
            mode = 'cloud';
            return Promise.resolve({ mode: mode });
        } catch (err) {
            impl = local;
            mode = 'local';
            console.warn('[store] 云环境未就绪，使用演示模式：', err.message);
        }
    }
    return local.init().then(() => {
        impl = local;
        mode = 'local';
        return { mode: mode };
    });
}

function getMode() {
    return mode;
}

function call(method) {
    return function () {
        const args = Array.prototype.slice.call(arguments);
        try {
            return impl[method].apply(impl, args);
        } catch (err) {
            return Promise.resolve({
                data: null,
                error: { message: (err && err.message) || '操作失败，请重试' },
            });
        }
    };
}

module.exports = {
    init,
    getMode,
    service(action, payload) {
        if (typeof impl.service === 'function') return call('service')(action, payload);
        return Promise.resolve({ data: null, error: { code: 'CLOUD_REQUIRED', message: '请连接店铺云环境后使用桌账点餐' } });
    },
    listCategories: call('listCategories'),
    listDishes: call('listDishes'),
    listTables: call('listTables'),
    listOrders: call('listOrders'),
    sessionGet: call('sessionGet'),
    sessionStart: call('sessionStart'),
    sessionSaveItems: call('sessionSaveItems'),
    sessionReset: call('sessionReset'),
    createOrder: call('createOrder'),
    setOrderStatus: call('setOrderStatus'),
    updateOrderPersons: call('updateOrderPersons'),
    saveCategory: call('saveCategory'),
    removeCategory: call('removeCategory'),
    saveDish: call('saveDish'),
    removeDish: call('removeDish'),
    saveTable: call('saveTable'),
    removeTable: call('removeTable'),
    verifyAdmin: call('verifyAdmin'),
    bootstrap: call('bootstrap'),
    exportData: call('exportData'),
    genTableQrcode: call('genTableQrcode'),
};
