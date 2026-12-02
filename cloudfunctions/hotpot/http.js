const cloud = require('wx-server-sdk');
const store = require('./lib/db');
const dispatch = require('./lib/dispatch');
const session = require('./lib/http-session');
const wechat = require('./lib/wechat-http');

// 云函数类型仍是事件函数，HTTP 网关负责接入 HTTPS 并转换请求和响应。
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
store.bind(cloud.database());

// 现有 640 KiB 图片在 JSON 中以 Base64 传输。
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ENCODED_BYTES = Math.ceil(MAX_BODY_BYTES / 3) * 4;

function reply(statusCode, result, headers = {}) {
    return {
        statusCode,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
        body: JSON.stringify(result),
        isBase64Encoded: false,
    };
}

function failure(status, code, message) {
    return reply(status, { ok: false, code, message });
}

function readBody(event) {
    const body = event.body;
    if (typeof body !== 'string') return null;
    const encoded = event.isBase64Encoded === true;
    if (Buffer.byteLength(body) > (encoded ? MAX_ENCODED_BYTES : MAX_BODY_BYTES)) {
        return { tooLarge: true };
    }
    const decoded = encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
    if (decoded.length > MAX_BODY_BYTES) return { tooLarge: true };
    try {
        const input = JSON.parse(decoded.toString('utf8'));
        if (!input || typeof input.action !== 'string' || !input.action || input.action.length > 64) return null;
        if (input.payload != null && (typeof input.payload !== 'object' || Array.isArray(input.payload))) return null;
        return { action: input.action, payload: input.payload || {} };
    } catch (error) {
        return null;
    }
}

function readHeader(headers, name) {
    const value = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name);
    return value && value[1];
}

exports.main = async (inputEvent) => {
    const event = inputEvent || {};
    // 网关按实际接入协议覆盖此请求头。默认域名同时开放 HTTP 和 HTTPS。
    if (readHeader(event.headers, 'x-forwarded-proto') !== 'https') {
        return failure(403, 'HTTPS_REQUIRED', '请通过 HTTPS 访问点餐服务');
    }
    if (event.path && event.path !== '/hotpot' && event.path !== '/') {
        return failure(404, 'NOT_FOUND', '此地址不存在');
    }
    if (event.httpMethod !== 'POST') {
        return reply(405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '此接口只接受 POST 请求' }, { Allow: 'POST' });
    }
    const input = readBody(event);
    if (input && input.tooLarge) return failure(413, 'PAYLOAD_TOO_LARGE', '请求内容过大');
    if (!input) return failure(400, 'INVALID_REQUEST', '请求内容无效');

    const { WECHAT_APP_ID: appId, WECHAT_APP_SECRET: wechatSecret, HOTPOT_SESSION_SECRET: sessionSecret } = process.env;
    if (!/^wx[0-9a-f]{16}$/i.test(appId || '') || !wechatSecret || Buffer.byteLength(sessionSecret || '') < 32) {
        return failure(503, 'SERVICE_UNAVAILABLE', '点餐服务暂不可用，请稍后重试');
    }

    if (input.action === 'auth.login') {
        const code = input.payload.code;
        if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(code)) {
            return failure(400, 'INVALID_LOGIN_CODE', '微信登录凭证无效，请重新登录');
        }
        const login = await wechat.login(appId, wechatSecret, code);
        if (!login.ok) return failure(login.status, login.code, login.message);
        return reply(200, { ok: true, data: session.issue(appId, sessionSecret, login.openid) });
    }

    const openid = session.open(appId, sessionSecret, readHeader(event.headers, 'x-hotpot-session'));
    if (!openid) return failure(401, 'AUTH_REQUIRED', '登录已失效，请重新登录');

    const services = {
        uploadFile: (options) => cloud.uploadFile(options),
        getTempFileURL: (options) => cloud.getTempFileURL(options),
        openapi: { wxacode: { getUnlimited: (options) => wechat.qrcode(appId, wechatSecret, options) } },
    };
    return reply(200, await dispatch(input, openid, services, true));
};
