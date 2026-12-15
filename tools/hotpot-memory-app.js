/** Isolated test transport that runs the deployed handler with a CloudBase document adapter. */
const assert = require('node:assert/strict');
const Module = require('node:module');
const { AsyncLocalStorage } = require('node:async_hooks');
const { memoryDb } = require('./ledger-memory-db');
const seed = require('../miniprogram/utils/seed');

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const TEST_ENVIRONMENT = {
    WECHAT_APP_ID: 'wx0000000000000000',
    WECHAT_APP_SECRET: 'test-only-wechat-placeholder',
    HOTPOT_SESSION_SECRET: 'test-only-session-placeholder-with-over-32-bytes',
};

function createHttpTransport(testContext, handler, qrCalls) {
    const environment = TEST_ENVIRONMENT;
    const prior = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
    Object.assign(process.env, environment);
    testContext.after(() => {
        for (const [key, value] of Object.entries(prior)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    const loginCodes = new Map();
    const sessions = new Map();
    const wechatAccessToken = 'mock-wechat-access-token';
    let loginSequence = 0;
    function issueLoginCode(openid) {
        const code = 'memory-login-' + ++loginSequence;
        loginCodes.set(code, openid);
        return code;
    }

    testContext.mock.method(globalThis, 'fetch', async (address, options) => {
        const url = new URL(address);
        assert.equal(url.origin, 'https://api.weixin.qq.com');
        if (url.pathname === '/sns/jscode2session') {
            assert.equal(url.searchParams.get('appid'), environment.WECHAT_APP_ID);
            assert.equal(url.searchParams.get('secret'), environment.WECHAT_APP_SECRET);
            assert.equal(url.searchParams.get('grant_type'), 'authorization_code');
            const code = url.searchParams.get('js_code');
            const openid = loginCodes.get(code);
            loginCodes.delete(code);
            return Response.json(openid ? { openid } : { errcode: 40029 });
        }
        assert.equal(options.method, 'POST');
        const body = JSON.parse(options.body);
        if (url.pathname === '/cgi-bin/stable_token') {
            assert.equal(body.appid, environment.WECHAT_APP_ID);
            assert.equal(body.secret, environment.WECHAT_APP_SECRET);
            return Response.json({ access_token: wechatAccessToken, expires_in: 7200 });
        }
        assert.equal(url.pathname, '/wxa/getwxacodeunlimit');
        assert.equal(url.searchParams.get('access_token'), wechatAccessToken);
        qrCalls.push(body);
        return new Response(PNG_SIGNATURE, { headers: { 'Content-Type': 'image/png' } });
    });

    async function httpRequest(data, headers = {}) {
        const { statusCode, body } = await handler({
            path: '/hotpot',
            httpMethod: 'POST',
            headers: { ...headers, 'x-forwarded-proto': 'https' },
            body: JSON.stringify(data),
        });
        return { statusCode, data: JSON.parse(body) };
    }

    async function login(openid) {
        const { statusCode, data } = await httpRequest({ action: 'auth.login', payload: { code: issueLoginCode(openid) } });
        assert.equal(statusCode, 200);
        assert.equal(data.ok, true, data.message);
        assert.equal(typeof data.data.token, 'string');
        assert.ok(data.data.expiresAt > Date.now());
        return data.data.token;
    }

    async function call(openid, action, payload) {
        const headers = {};
        if (openid) {
            if (!sessions.has(openid)) sessions.set(openid, login(openid));
            headers['X-Hotpot-Session'] = await sessions.get(openid);
        }
        return (await httpRequest({ action, payload }, headers)).data;
    }

    return { call, httpRequest, issueLoginCode };
}

function createMemoryApp(initial = {}, { httpTest, ...dbOptions } = {}) {
    const identities = new AsyncLocalStorage();
    const upload = new Map();
    const qrCalls = [];
    const database = memoryDb({
        categories: seed.CATEGORIES,
        dishes: seed.DISHES,
        tables: seed.TABLES,
        ...initial,
    }, { throwOnNotFound: true, wrapTransaction: true, ...dbOptions });
    const cloud = {
        DYNAMIC_CURRENT_ENV: 'test',
        init() {},
        database: () => database,
        getWXContext: () => ({ OPENID: identities.getStore() }),
        async uploadFile({ cloudPath, fileContent }) {
            const fileID = 'cloud://test.example/' + cloudPath;
            upload.set(fileID, fileContent);
            return { fileID };
        },
        async getTempFileURL({ fileList }) {
            return { fileList: fileList.map((value) => {
                const fileID = typeof value === 'string' ? value : value.fileID;
                return { fileID, tempFileURL: 'https://example.test/' + encodeURIComponent(fileID), status: 0 };
            }) };
        },
        openapi: { wxacode: { async getUnlimited(options) {
            qrCalls.push(options);
            return { buffer: Buffer.from('test qr') };
        } } },
    };
    const originalLoad = Module._load;
    let route;
    Module._load = function load(name, ...args) {
        return name === 'wx-server-sdk' ? cloud : originalLoad.call(this, name, ...args);
    };
    try {
        const entry = httpTest ? '../cloudfunctions/hotpot/http' : '../cloudfunctions/hotpot';
        delete require.cache[require.resolve(entry)];
        if (httpTest) delete require.cache[require.resolve('../cloudfunctions/hotpot/lib/wechat-http')];
        route = require(entry).main;
    } finally {
        Module._load = originalLoad;
    }
    return {
        call: (openid, action, payload) => identities.run(openid, () => route({ action, payload })),
        database, upload, qrCalls,
        ...(httpTest ? createHttpTransport(httpTest, route, qrCalls) : {}),
    };
}

module.exports = { createMemoryApp, TEST_ENVIRONMENT };
