const assert = require('node:assert/strict');
const test = require('node:test');

const config = require('../miniprogram/utils/config');
const modulePath = require.resolve('../miniprogram/utils/cloud-store');
const endpoint = 'https://hotpot.example.invalid/hotpot';

function runtime(t, respond, version = 'develop') {
    const previousWx = global.wx;
    const previousModule = require.cache[modulePath];
    const previousUrl = config.HTTP_API_URL;
    const calls = [];
    let loginCount = 0;
    config.HTTP_API_URL = endpoint;
    global.wx = {
        getAccountInfoSync: () => ({ miniProgram: { envVersion: version } }),
        login(options) { options.success({ code: 'code-' + (++loginCount) }); },
        request(options) {
            calls.push(options);
            Promise.resolve().then(() => respond(options)).then((result) => {
                if (result.errMsg) options.fail(result);
                else options.success(result);
            }, options.fail);
        },
    };
    delete require.cache[modulePath];
    t.after(() => {
        global.wx = previousWx;
        config.HTTP_API_URL = previousUrl;
        delete require.cache[modulePath];
        if (previousModule) require.cache[modulePath] = previousModule;
    });
    return { api: require('../miniprogram/utils/cloud-store'), calls, logins: () => loginCount };
}

function loginResponse(request) {
    return {
        statusCode: 200,
        data: {
            ok: true,
            data: { token: 'token-' + request.data.payload.code, expiresAt: Date.now() + 60_000 },
        },
    };
}

function ok(data) {
    return { statusCode: 200, data: { ok: true, data } };
}

const expired = { statusCode: 401, data: { ok: false, code: 'AUTH_REQUIRED', message: '请重新登录' } };

test('HTTPS initialization and concurrent calls exchange one code and preserve data and business errors', async (t) => {
    const { api, calls, logins } = runtime(t, (request) => {
        if (request.data.action === 'auth.login') return loginResponse(request);
        if (request.data.action === 'bill.list') {
            return { statusCode: 403, data: { ok: false, code: 'FORBIDDEN', message: '仅商家可查看' } };
        }
        return ok(request.data.payload);
    });
    assert.deepEqual(api.init(), { mode: 'cloud' });
    assert.equal(logins(), 0);
    const results = await Promise.all([
        api.service('bill.view', { tableCode: 'TEST02' }),
        api.service('bill.list'),
    ]);
    assert.deepEqual(results, [
        { data: { tableCode: 'TEST02' }, error: null },
        { data: null, error: { code: 'FORBIDDEN', message: '仅商家可查看' } },
    ]);
    assert.equal(logins(), 1);
    assert.deepEqual(calls.map((item) => item.data.action), ['auth.login', 'bill.view', 'bill.list']);
    assert.equal(calls[0].header['X-Hotpot-Session'], undefined);
    for (const call of calls.slice(1)) {
        assert.equal(call.header['X-Hotpot-Session'], 'token-code-1');
        assert.equal(call.url, endpoint);
        assert.equal(call.method, 'POST');
    }
});

test('concurrent AUTH_REQUIRED responses share one refreshed login and retry each payload once', async (t) => {
    const { api, calls, logins } = runtime(t, (request) => {
        if (request.data.action === 'auth.login') return loginResponse(request);
        if (request.header['X-Hotpot-Session'] === 'token-code-1') return expired;
        return ok(request.data.payload.requestId);
    });
    const results = await Promise.all([
        api.service('bill.cart', { requestId: 'first' }),
        api.service('bill.cart', { requestId: 'second' }),
    ]);
    assert.deepEqual(results.map((item) => item.data), ['first', 'second']);
    assert.equal(logins(), 2);
    for (const requestId of ['first', 'second']) {
        assert.deepEqual(
            calls.filter((item) => item.data.payload.requestId === requestId).map((item) => item.header['X-Hotpot-Session']),
            ['token-code-1', 'token-code-2'],
        );
    }
});

test('a second AUTH_REQUIRED surfaces as a business error with no extra replay', async (t) => {
    const { api, calls, logins } = runtime(t, (request) => request.data.action === 'auth.login' ? loginResponse(request) : expired);
    const result = await api.service('bill.cart', { requestId: 'retry-once' });
    assert.deepEqual(result.error, { code: 'AUTH_REQUIRED', message: '请重新登录' });
    assert.equal(logins(), 2);
    assert.equal(calls.filter((item) => item.data.action === 'bill.cart').length, 2);
});

test('an uncertain HTTPS write is not replayed and release shows the generic error', async (t) => {
    const { api, calls, logins } = runtime(t, (request) => request.data.action === 'auth.login'
        ? loginResponse(request) : { errCode: -1, errMsg: 'request:fail timeout detail' }, 'release');
    const result = await api.service('bill.submit', { requestId: 'uncertain-write' });
    assert.equal(result.error.code, 'NETWORK');
    assert.equal(result.error.message, '云端连接中断，请检查网络后重试');
    assert.equal(logins(), 1);
    assert.equal(calls.filter((item) => item.data.action === 'bill.submit').length, 1);
});

test('large uploads switch to a raw octet-stream JSON body while small calls stay JSON objects', async (t) => {
    const received = [];
    const { api, calls } = runtime(t, (request) => {
        if (request.data && request.data.action === 'auth.login') return loginResponse(request);
        received.push(request);
        const body = typeof request.data === 'string' ? JSON.parse(request.data) : request.data;
        return ok({ action: body.action, size: (body.payload.base64 || '').length });
    });
    const upload = await api.service('merchant.uploadImage', { base64: 'x'.repeat(100 * 1024) });
    const status = await api.service('merchant.status', {});
    assert.equal(upload.error, null);
    assert.deepEqual(upload.data, { action: 'merchant.uploadImage', size: 100 * 1024 });
    assert.equal(status.error, null);
    assert.equal(received.length, 2);
    assert.equal(typeof received[0].data, 'string');
    assert.equal(received[0].header['Content-Type'], 'application/octet-stream');
    assert.equal(JSON.parse(received[0].data).action, 'merchant.uploadImage');
    assert.equal(typeof received[1].data, 'object');
    assert.equal(received[1].header['Content-Type'], 'application/json');
    assert.equal(calls.filter((call) => typeof call.data === 'string').length, 1);
});

test('a gateway 413 payload rejection surfaces a specific size error instead of a network failure', async (t) => {
    const { api } = runtime(t, (request) => {
        if (request.data && request.data.action === 'auth.login') return loginResponse(request);
        return { statusCode: 413, data: { code: 'EXCEED_MAX_PAYLOAD_SIZE', message: 'payload too large' } };
    }, 'release');
    const result = await api.service('merchant.uploadImage', { base64: 'x'.repeat(20 * 1024 * 1024) });
    assert.equal(result.error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(result.error.message, '照片过大，请换一张照片后重试');
});
