/**
 * 微信云开发数据层：环境属于店铺方自己的小程序账号。
 * 客户端读写均走 hotpot。云函数按微信身份判断是否为该桌顾客、店员或店主。
 */
const config = require('./config');

const REQUEST_TIMEOUT_MS = 30000;
const SESSION_EXPIRY_MARGIN_MS = 5000;
const MENU_TTL_MS = 15000;
const MENU_WRITES = new Set([
    'merchant.saveCategory', 'merchant.removeCategory', 'merchant.saveDish',
    'merchant.selloutDish', 'merchant.removeDish', 'merchant.initialize', 'merchant.setDishPhoto',
    'category.save', 'category.remove', 'dish.save', 'dish.remove', 'admin.bootstrap',
]);
const menuReads = new Map();

let session;
let pendingLogin;

function init() {
    if (config.HTTP_API_URL) {
        if (typeof wx === 'undefined' || typeof wx.request !== 'function' || typeof wx.login !== 'function') {
            throw new Error('当前环境不支持小程序网络请求');
        }
        return { mode: 'cloud' };
    }
    if (!config.ENV_ID) throw new Error('未配置云开发环境 ID');
    if (typeof wx === 'undefined' || !wx.cloud) throw new Error('当前环境不支持微信云开发');
    wx.cloud.init({ env: config.ENV_ID, traceUser: true });
    return { mode: 'cloud' };
}

function ok(data) {
    return Promise.resolve({ data: data, error: null });
}

function fail(message) {
    return Promise.resolve({ data: null, error: { message: message } });
}

// 开发版 / 体验版把微信网关的原始错误码显示在界面上，正式版只给顾客友好提示。
function isDebugBuild() {
    try {
        const version = wx.getAccountInfoSync().miniProgram.envVersion;
        return version === 'develop' || version === 'trial';
    } catch (err) {
        return false;
    }
}

function networkError(err) {
    const rawMsg = String((err && (err.errMsg || err.message)) || '');
    // 部分基础库把 errCode 包成 -1，真实错误码（如 -501000 / -601034）只出现在 errMsg 里。
    const msgCodeMatch = rawMsg.match(/errCode[:\s=]*(-?\d+)/i)
        || rawMsg.match(/(-\d{6})\b/)
        || rawMsg.match(/\[(\d{6})\]/);
    const rawCode = err && err.errCode != null ? err.errCode : '';
    const cloudCode = (rawCode === -1 || rawCode === 0 || rawCode === '' || rawCode == null)
        && msgCodeMatch ? Number(msgCodeMatch[1]) : rawCode;
    const cloudMsg = rawMsg
        .replace(/^cloud\.callFunction:fail\s*/i, '')
        .replace(/^Error:\s*/i, '')
        .trim();
    const detail = isDebugBuild() && (cloudCode !== '' || cloudMsg)
        ? '（云端错误 ' + (cloudCode !== '' ? cloudCode : '未知') + (cloudMsg ? '：' + cloudMsg : '') + '）'
        : '';
    console.warn('[cloud-store] 云函数调用失败', cloudCode, cloudMsg);
    return {
        data: null,
        error: {
            code: 'NETWORK',
            cloudCode: cloudCode,
            message: '云端连接中断，请检查网络后重试' + detail,
        },
    };
}

// CloudBase HTTP 网关对文本类型（如 application/json）请求体限制为 100 KiB。
// 图片等大载荷改用非文本 Content-Type，使网关允许到 6 MiB（函数入口仍限制 1 MiB）。
const TEXT_BODY_LIMIT = 96 * 1024;

function utf8Length(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; index += 1; }
        else bytes += 3;
    }
    return bytes;
}

function gatewayFailure(result, statusCode) {
    if (result && typeof result === 'object' && !Object.prototype.hasOwnProperty.call(result, 'ok')) {
        if (result.code === 'EXCEED_MAX_PAYLOAD_SIZE' || Number(statusCode) === 413) {
            return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: '照片过大，请换一张照片后重试' };
        }
        if (typeof result.code === 'string' && typeof result.message === 'string') {
            return { ok: false, code: result.code, message: result.message };
        }
    }
    return null;
}

function requestHttp(data, token) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(data);
        const large = utf8Length(body) > TEXT_BODY_LIMIT;
        const header = { 'Content-Type': large ? 'application/octet-stream' : 'application/json' };
        if (token) header['X-Hotpot-Session'] = token;
        wx.request({
            url: config.HTTP_API_URL,
            method: 'POST',
            timeout: REQUEST_TIMEOUT_MS,
            data: large ? body : data,
            header,
            success(res) {
                const result = res.data;
                const successStatus = res.statusCode >= 200 && res.statusCode < 300;
                if (result && (result.ok === false || (successStatus && result.ok === true))) {
                    resolve(result);
                } else {
                    const gateway = gatewayFailure(result, res.statusCode);
                    if (gateway) resolve(gateway);
                    else reject({ errCode: res.statusCode, errMsg: 'HTTPS 接口返回了无法识别的响应' });
                }
            },
            fail: reject,
        });
    });
}

function getSession() {
    if (session && session.expiresAt > Date.now() + SESSION_EXPIRY_MARGIN_MS) return Promise.resolve(session);
    if (!pendingLogin) {
        pendingLogin = new Promise((resolve, reject) => {
            wx.login({
                timeout: REQUEST_TIMEOUT_MS,
                success(res) {
                    if (res.code) resolve(res.code);
                    else reject({ errMsg: '未收到微信登录凭证' });
                },
                fail: reject,
            });
        }).then((code) => requestHttp({ action: 'auth.login', payload: { code } }))
            .then((result) => {
                if (!result.ok) throw { errCode: result.code, errMsg: result.message || '微信登录失败，请重试' };
                const next = result.data;
                if (!next || typeof next.token !== 'string' || !next.token ||
                    !Number.isFinite(next.expiresAt) || next.expiresAt <= Date.now()) {
                    throw new Error('微信登录响应无效');
                }
                session = next;
                return session;
            })
            .finally(() => {
                pendingLogin = null;
            });
    }
    return pendingLogin;
}

async function invokeHttp(data) {
    const current = await getSession();
    const result = await requestHttp(data, current.token);
    // 只有后端在执行业务前拒绝会话时，才更新登录并重发这一笔请求。
    if (result.ok || result.code !== 'AUTH_REQUIRED') return result;
    if (session === current) session = null;
    const replacement = await getSession();
    const retried = await requestHttp(data, replacement.token);
    if (!retried.ok && retried.code === 'AUTH_REQUIRED' && session === replacement) session = null;
    return retried;
}

async function call(action, payload, pin) {
    const data = { action, payload: payload || {} };
    if (pin) data.pin = pin;
    const changesMenu = MENU_WRITES.has(action);
    if (changesMenu) menuReads.clear();
    try {
        const result = config.HTTP_API_URL
            ? await invokeHttp(data)
            : (await wx.cloud.callFunction({ name: config.CLOUD_FUNCTION, data }))?.result;
        if (!result) return { data: null, error: { message: '云函数没有返回内容，请确认已部署' } };
        if (!result.ok) return {
            data: result.data || null,
            error: { message: result.message || '操作失败，请重试', code: result.code || '' },
        };
        return { data: result.data, error: null };
    } catch (err) {
        return networkError(err);
    } finally {
        if (changesMenu) menuReads.clear();
    }
}

function readMenu(action, options) {
    const cached = menuReads.get(action);
    if (cached?.pending) return cached.pending;
    if (!options?.force && cached?.expiresAt > Date.now()) return Promise.resolve(cached.result);

    const entry = {};
    entry.pending = call(action).then((result) => {
        if (menuReads.get(action) === entry) {
            if (result.error) menuReads.delete(action);
            else {
                entry.pending = null;
                entry.result = result;
                entry.expiresAt = Date.now() + MENU_TTL_MS;
            }
        }
        return result;
    });
    menuReads.set(action, entry);
    return entry.pending;
}

function listCategories(options) {
    return readMenu('merchant.publicCategories', options);
}

function listDishes(options) {
    return readMenu('merchant.publicDishes', options);
}

function listTables() {
    return call('merchant.activeTables');
}

function listOrders(query) {
    const q = query || {};
    const action = q.all ? 'order.listAll' : 'order.listMine';
    return call(action, { tableCode: q.tableCode || '', status: q.status || '', limit: q.limit || 100 }, q.all ? q.pin : '')
        .then((res) => {
            if (res.error) return res;
            return ok(res.data || []);
        });
}

function sessionGet(tableCode) {
    return call('session.get', { tableCode: tableCode });
}

function sessionStart(tableCode, persons) {
    return call('session.start', { tableCode: tableCode, persons: persons });
}

function sessionSaveItems(tableCode, items) {
    return call('session.saveItems', { tableCode: tableCode, items: items });
}

function sessionReset(tableCode, pin) {
    return call('session.reset', { tableCode: tableCode }, pin);
}

function createOrder(payload) {
    return call('order.create', payload);
}

function setOrderStatus(id, status, pin) {
    return call('order.setStatus', { id: id, status: status }, pin);
}

function updateOrderPersons(id, persons, pin) {
    return call('order.updatePersons', { id: id, persons: persons }, pin);
}

function saveCategory(payload, pin) {
    return call('category.save', payload, pin);
}

function removeCategory(id, pin) {
    return call('category.remove', { id: id }, pin);
}

function saveDish(payload, pin) {
    return call('dish.save', payload, pin);
}

function removeDish(id, pin) {
    return call('dish.remove', { id: id }, pin);
}

function saveTable(payload, pin) {
    return call('table.save', payload, pin);
}

function removeTable(id, pin) {
    return call('table.remove', { id: id }, pin);
}

function verifyAdmin(pin) {
    return call('admin.verify', {}, pin);
}

function bootstrap(pin) {
    return call('admin.bootstrap', {}, pin);
}

function exportData(pin) {
    return call('admin.export', {}, pin);
}

function genTableQrcode(tableId, pin) {
    return call('table.qrcode', { id: tableId }, pin);
}

module.exports = {
    init,
    service: call,
    listCategories,
    listDishes,
    listTables,
    listOrders,
    sessionGet,
    sessionStart,
    sessionSaveItems,
    sessionReset,
    createOrder,
    setOrderStatus,
    updateOrderPersons,
    saveCategory,
    removeCategory,
    saveDish,
    removeDish,
    saveTable,
    removeTable,
    verifyAdmin,
    bootstrap,
    exportData,
    genTableQrcode,
};
