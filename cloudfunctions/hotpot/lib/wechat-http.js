const BusinessError = require('./business-error');

const WECHAT_ORIGIN = 'https://api.weixin.qq.com';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_QR_BYTES = 1024 * 1024;
const LOGIN_UNAVAILABLE = { ok: false, status: 502, code: 'WECHAT_UNAVAILABLE', message: '微信登录暂不可用，请稍后重试' };
let accessTokenCache;

function wechatRequest(path, options) {
    return fetch(WECHAT_ORIGIN + path, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(7000),
    });
}

function postOptions(body) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

async function login(appId, secret, code) {
    const query = new URLSearchParams({ appid: appId, secret, js_code: code, grant_type: 'authorization_code' });
    try {
        const response = await wechatRequest('/sns/jscode2session?' + query);
        if (!response.ok) return LOGIN_UNAVAILABLE;
        const result = await response.json();
        const errorCode = Number(result.errcode ?? 0);
        if (errorCode === 0 && typeof result.openid === 'string' && result.openid && result.openid.length <= 128) {
            return { ok: true, openid: result.openid };
        }
        if ([40029, 40163, 40226].includes(errorCode)) {
            return { ok: false, status: 400, code: 'INVALID_LOGIN_CODE', message: '微信登录凭证无效，请重新登录' };
        }
    } catch (error) {
        // 微信接口的错误可能包含登录链接，响应和日志都只使用固定文本。
    }
    return LOGIN_UNAVAILABLE;
}

function stableToken(appId, secret) {
    if (!accessTokenCache || accessTokenCache.appId !== appId || accessTokenCache.secret !== secret) {
        accessTokenCache = { appId, secret, token: '', expiresAt: 0, pending: null };
    }
    const cache = accessTokenCache;
    if (cache.token && cache.expiresAt > Date.now()) return cache.token;
    if (!cache.pending) {
        cache.pending = (async () => {
            const response = await wechatRequest('/cgi-bin/stable_token', postOptions({
                appid: appId,
                secret,
                grant_type: 'client_credential',
                force_refresh: false,
            }));
            if (!response.ok) throw new Error('WeChat token request failed');
            const result = await response.json();
            const seconds = Number(result.expires_in);
            if (typeof result.access_token !== 'string' || !result.access_token || !Number.isFinite(seconds) || seconds <= 0) {
                throw new Error('WeChat token unavailable');
            }
            cache.token = result.access_token;
            cache.expiresAt = Date.now() + Math.max(0, seconds - 60) * 1000;
            return cache.token;
        })().finally(() => { cache.pending = null; });
    }
    return cache.pending;
}

async function qrcode(appId, secret, options) {
    try {
        const accessToken = await stableToken(appId, secret);
        const response = await wechatRequest('/wxa/getwxacodeunlimit?' + new URLSearchParams({ access_token: accessToken }), postOptions({
            scene: options.scene,
            page: options.page,
            width: options.width,
            check_path: options.checkPath,
            env_version: options.envVersion,
        }));
        if (response.ok && Number(response.headers.get('content-length')) <= MAX_QR_BYTES) {
            const buffer = Buffer.from(await response.arrayBuffer());
            const isPng = buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
            const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
            if (buffer.length <= MAX_QR_BYTES && (isPng || isJpeg)) return { buffer };
        }
    } catch (error) {
        // 不向调用方公开稳定版接口令牌或微信接口的响应内容。
    }
    throw new BusinessError('小程序码生成失败，请检查小程序发布状态', 'WECHAT_QR_FAILED');
}

async function subscribeSend(accessToken, message) {
    const response = await wechatRequest('/cgi-bin/message/subscribe/send?' + new URLSearchParams({ access_token: accessToken }), postOptions(message));
    const result = await response.json().catch(() => ({}));
    const errorCode = Number(result.errcode ?? 0);
    if (errorCode === 0) return result;
    const error = new Error('subscribe send failed');
    error.errCode = errorCode;
    error.errMsg = result.errmsg || '';
    throw error;
}

module.exports = { login, qrcode, stableToken, subscribeSend };
