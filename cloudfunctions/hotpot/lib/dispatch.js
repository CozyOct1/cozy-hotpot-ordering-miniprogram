const core = require('./core');
const BusinessError = require('./business-error');
const ledger = require('./ledger');
const merchant = require('./merchant');
const legacyHistory = require('./legacy-history');

const routes = { ...ledger, ...merchant.routes, ...legacyHistory };

async function dispatch(event, openid, cloud, http = false) {
    const action = event.action;
    if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(routes, action)) {
        return core.failure('此操作已更新，请使用新版小程序');
    }
    if (!openid) return { ok: false, code: 'UNAUTHORIZED', message: '请通过微信小程序打开' };
    const context = {
        openid,
        cloud,
        requireRole: (minimum, reader) => merchant.requireRole(openid, minimum, reader),
    };
    try {
        return await routes[action](event.payload || {}, context);
    } catch (error) {
        const genericMessage = '云端处理失败，请稍后重试';
        if (http && !(error instanceof BusinessError)) {
            // HTTP 请求和 SDK 错误都可能含凭证或用户标识。日志只保留已匹配的操作名。
            console.error('[hotpot-http] 操作失败', action);
            return { ok: false, code: 'SERVER', message: genericMessage };
        }
        if (!http && !error.code) console.error('[hotpot]', action, error.message);
        return { ok: false, message: error.message || genericMessage, code: error.code || 'SERVER' };
    }
}

module.exports = dispatch;
