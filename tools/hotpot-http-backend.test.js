const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { memoryDb } = require('./ledger-memory-db');

const APP_ID = 'wx0123456789abcdef';
const APP_SECRET = 'mock-app-secret';
const SESSION_SECRET = 'test-only-session-key-at-least-32-bytes';
const OPEN_ID = 'mock-authoritative-owner-openid';

function setup(t, fetch, cloudOptions = {}) {
    const variables = {
        WECHAT_APP_ID: APP_ID,
        WECHAT_APP_SECRET: APP_SECRET,
        HOTPOT_SESSION_SECRET: SESSION_SECRET,
        QR_ENV_VERSION: 'trial',
    };
    const previous = new Map(Object.keys(variables).map((name) => [name, process.env[name]]));
    Object.assign(process.env, variables);
    t.after(() => {
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    t.mock.method(globalThis, 'fetch', fetch);
    const cloud = {
        DYNAMIC_CURRENT_ENV: 'testing',
        init() {},
        database: () => memoryDb({
            merchant_access: [{ _id: 'team', owner: { role: 'owner', openid: OPEN_ID, memberId: 'test-owner' } }],
            tables: [{ _id: 'table_TEST02', code: 'TEST02', name: '测试桌' }],
        }, { throwOnNotFound: true, wrapTransaction: true }),
        ...cloudOptions,
    };
    const load = Module._load;
    const interception = t.mock.method(Module, '_load', function loadSdk(name, ...args) {
        return name === 'wx-server-sdk' ? cloud : load.call(this, name, ...args);
    });
    const path = require.resolve('../cloudfunctions/hotpot/http');
    delete require.cache[path];
    let handler;
    try {
        handler = require(path).main;
    } finally {
        interception.mock.restore();
    }
    return async (action, payload, token, overrides) => {
        const response = await handler({
            httpMethod: 'POST', path: '/hotpot',
            headers: { 'x-forwarded-proto': 'https', 'x-Hotpot-SESSION': token },
            body: JSON.stringify({ action, payload }), ...overrides,
        });
        return { status: response.statusCode, headers: response.headers, result: JSON.parse(response.body) };
    };
}

test('HTTP validates envelope, limits, private login and secure session lifetime', async (t) => {
    let now = 1700000000000;
    t.mock.method(Date, 'now', () => now);
    const calls = [];
    const call = setup(t, (address, options) => {
        const url = new URL(address);
        calls.push(url.pathname);
        assert.equal(url.origin, 'https://api.weixin.qq.com');
        assert.equal(url.pathname, '/sns/jscode2session');
        assert.equal(url.searchParams.get('appid'), APP_ID);
        assert.equal(url.searchParams.get('secret'), APP_SECRET);
        assert.equal(url.searchParams.get('grant_type'), 'authorization_code');
        assert.equal(options.redirect, 'error');
        const code = url.searchParams.get('js_code');
        if (code === 'network-down') throw new Error('must not echo URL or ' + APP_SECRET);
        if (code === 'code-rejected') return new Response(JSON.stringify({ errcode: 40029, errmsg: APP_SECRET }));
        assert.equal(code, 'test-login-code');
        return new Response(JSON.stringify({ openid: OPEN_ID, session_key: 'test-private-wechat-key' }));
    });
    assert.equal((await call('auth.login', {}, null, { headers: { 'x-forwarded-proto': 'http', Forwarded: 'proto=https' } })).result.code,
        'HTTPS_REQUIRED');
    assert.equal((await call('auth.login', {}, null, { headers: {} })).status, 403);
    assert.equal((await call('auth.login', {}, null, { httpMethod: 'GET' })).status, 405);
    assert.equal((await call('auth.login', {}, null, { path: '/other' })).status, 404);
    assert.equal((await call('auth.login', {}, null, { body: '{bad' })).status, 400);
    assert.equal((await call('auth.login', [], null)).status, 400);
    assert.equal((await call('auth.login', {}, null, { body: 'x'.repeat(1024 * 1024 + 1) })).status, 413);
    assert.equal((await call('auth.login', { code: 'bad code' })).status, 400);
    assert.equal(calls.length, 0);

    const denied = await call('auth.login', { code: 'code-rejected' });
    assert.equal(denied.status, 400);
    assert.equal(denied.result.code, 'INVALID_LOGIN_CODE');
    assert.doesNotMatch(JSON.stringify(denied.result), /mock-app-secret/);
    assert.equal((await call('auth.login', { code: 'network-down' })).result.code, 'WECHAT_UNAVAILABLE');

    const login = await call('auth.login', { code: 'test-login-code', openid: 'untrusted-user' });
    assert.equal(login.status, 200);
    assert.equal(login.headers['Cache-Control'], 'no-store');
    const { token, expiresAt } = login.result.data;
    assert.equal(expiresAt, now + 3600000);
    assert.match(token, /^v1\./);
    assert.equal(Buffer.from(token.slice(3), 'base64url').includes(Buffer.from(OPEN_ID)), false);
    assert.deepEqual(Object.keys(login.result.data).sort(), ['expiresAt', 'token']);

    let auth = await call('merchant.status', { openid: OPEN_ID });
    assert.equal(auth.status, 401);
    assert.equal(auth.result.code, 'AUTH_REQUIRED');
    const change = token[10] === 'a' ? 'b' : 'a';
    auth = await call('merchant.status', {}, token.slice(0, 10) + change + token.slice(11));
    assert.equal(auth.status, 401);

    const base64 = Buffer.from(JSON.stringify({ action: 'merchant.status', payload: { openid: 'made-up' } })).toString('base64');
    const accepted = await call('merchant.status', {}, token, { path: '/', isBase64Encoded: true, body: base64 });
    assert.equal(accepted.result.data.role, 'owner');
    now = expiresAt;
    auth = await call('merchant.status', {}, token);
    assert.equal(auth.status, 401);
    assert.equal(auth.result.code, 'AUTH_REQUIRED');
});

test('HTTP QR uses WeChat HTTPS credentials and retains business error handling', async (t) => {
    const png = Buffer.from('89504e470d0a1a0adb', 'hex');
    let tokenExchanges = 0;
    let qrRequests = 0;
    const call = setup(t, (address, options) => {
        const url = new URL(address);
        if (url.pathname === '/sns/jscode2session') return new Response(JSON.stringify({ openid: OPEN_ID }));
        if (url.pathname === '/cgi-bin/stable_token') {
            tokenExchanges++;
            assert.equal(options.method, 'POST');
            assert.deepEqual(JSON.parse(options.body), {
                appid: APP_ID, secret: APP_SECRET, grant_type: 'client_credential', force_refresh: false,
            });
            return new Response(JSON.stringify({ access_token: 'mock-access-token', expires_in: 7200 }));
        }
        qrRequests++;
        assert.equal(url.pathname, '/wxa/getwxacodeunlimit');
        assert.equal(url.searchParams.get('access_token'), 'mock-access-token');
        assert.deepEqual(JSON.parse(options.body), {
            scene: 'table=TEST02', page: 'pages/index/index', width: 640, check_path: false, env_version: 'trial',
        });
        if (qrRequests > 2) return new Response(JSON.stringify({ errcode: 41030, errmsg: 'mock-access-token' }));
        return new Response(png);
    }, {
        async uploadFile({ cloudPath, fileContent }) {
            assert.equal(cloudPath, 'qrcodes/table_TEST02.png');
            assert.deepEqual(fileContent, png);
            return { fileID: 'cloud://test/qrcodes/table_TEST02.png' };
        },
        async getTempFileURL({ fileList }) {
            return { fileList: fileList.map((fileID) => ({ fileID, tempFileURL: 'https://example.test/test.png' })) };
        },
    });
    const login = await call('auth.login', { code: 'owner' });
    const { token } = login.result.data;
    const invalidTable = await call('merchant.qrcode', { id: 'absent' }, token);
    assert.equal(invalidTable.result.ok, false);
    assert.match(invalidTable.result.message, /餐桌不存在/);
    assert.equal(tokenExchanges, 0);
    for (let attempt = 0; attempt < 2; attempt++) {
        const qrcode = await call('merchant.qrcode', { id: 'table_TEST02' }, token);
        assert.deepEqual(qrcode.result.data, {
            fileID: 'cloud://test/qrcodes/table_TEST02.png', imageUrl: 'https://example.test/test.png', code: 'TEST02',
        });
    }
    const failedQr = await call('merchant.qrcode', { id: 'table_TEST02' }, token);
    assert.equal(failedQr.result.code, 'WECHAT_QR_FAILED');
    assert.doesNotMatch(JSON.stringify(failedQr.result), /mock-access-token/);
    assert.equal(tokenExchanges, 1);
    assert.equal(qrRequests, 3);
});

test('HTTP accepts a full-size image and hides infrastructure errors', async (t) => {
    const image = Buffer.alloc(640 * 1024);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(image);
    let uploadFails = false;
    const call = setup(t, () => new Response(JSON.stringify({ openid: OPEN_ID })), {
        async uploadFile({ cloudPath, fileContent }) {
            assert.match(cloudPath, /^menu\/[a-f0-9]{28}\.png$/);
            assert.deepEqual(fileContent, image);
            if (uploadFails) throw new Error('mock storage context with ' + OPEN_ID + ' ' + APP_SECRET);
            return { fileID: 'cloud://test/' + cloudPath };
        },
    });
    const login = await call('auth.login', { code: 'owner' });
    const { token } = login.result.data;
    const body = Buffer.from(JSON.stringify({ action: 'merchant.uploadImage', payload: { base64: image.toString('base64') } }));
    const upload = () => call('merchant.uploadImage', {}, token, { body: body.toString('base64'), isBase64Encoded: true });
    assert.match((await upload()).result.data.fileID, /^cloud:\/\/test\/menu\//);
    const raw = await call('merchant.uploadImage', {}, token, { body: body.toString('utf8'), isBase64Encoded: false });
    assert.equal(raw.result.ok, true, raw.result.message);
    assert.match(raw.result.data.fileID, /^cloud:\/\/test\/menu\//);
    uploadFails = true;
    const log = t.mock.method(console, 'error', () => {});
    const failure = await upload();
    assert.deepEqual(failure.result, { ok: false, code: 'SERVER', message: '云端处理失败，请稍后重试' });
    assert.deepEqual(log.mock.calls[0].arguments, ['[hotpot-http] 操作失败', 'merchant.uploadImage']);
    process.env.HOTPOT_SESSION_SECRET = '';
    assert.equal((await call('merchant.status', {}, token)).status, 503);
});
