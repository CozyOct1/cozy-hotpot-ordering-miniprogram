/**
 * 小牛火锅点餐 · 本地交互预览服务（仅开发/测试使用）。
 *
 * - 直接复用 cloudfunctions/hotpot/http.js 入口与 tools/ledger-memory-db.js 内存数据库；
 * - 模拟微信登录与接口调用，所有数据只存在本进程内存中；
 * - 只监听 127.0.0.1，不读取 .env，不连接正式云环境或任何外部服务。
 */
const http = require('node:http');
const zlib = require('node:zlib');
const session = require('../../cloudfunctions/hotpot/lib/http-session');
const { TEST_ENVIRONMENT } = require('../hotpot-memory-app');
const {
    IDENTITIES, DEFAULT_IDENTITY, SCENE_TABLES, createPreviewApp, seedDemoScene,
} = require('./scene');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const realFetch = globalThis.fetch.bind(globalThis);

function sendJson(res, status, value) {
    const text = JSON.stringify(value);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('请求内容过大'), { code: 'TOO_LARGE' }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

async function readJson(req) {
    const text = await readBody(req);
    if (!text) return {};
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let c = 0xffffffff;
    for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
}

/** 生成一张不可扫描的占位「桌码」PNG，供预览中的桌码图片正常显示。 */
function makePlaceholderQrPng() {
    const size = 132;
    const cell = 4;
    const margin = 24;
    const modules = (size - margin * 2) / cell;
    const raw = Buffer.alloc((size + 1) * size, 255);
    for (let y = 0; y < size; y += 1) raw[y * (size + 1)] = 0;
    const dark = (x, y) => {
        if (x < margin || y < margin || x >= size - margin || y >= size - margin) return false;
        const mx = Math.floor((x - margin) / cell);
        const my = Math.floor((y - margin) / cell);
        const finder = (ox, oy) => {
            const dx = mx - ox;
            const dy = my - oy;
            if (dx < 0 || dy < 0 || dx > 6 || dy > 6) return false;
            const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
            return ring === 3 || ring <= 1;
        };
        if (finder(0, 0) || finder(modules - 7, 0) || finder(0, modules - 7)) return true;
        return ((mx * 7 + my * 13 + mx * my * 3) % 5) < 2;
    };
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            if (!dark(x, y)) continue;
            const offset = y * (size + 1) + 1 + x * 3;
            raw[offset] = 0x2a;
            raw[offset + 1] = 0x22;
            raw[offset + 2] = 0x1e;
        }
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        pngChunk('IHDR', header),
        pngChunk('IDAT', zlib.deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

const PLACEHOLDER_QR_PNG = makePlaceholderQrPng();

function listen(server, port) {
    return new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once('error', onError);
        server.listen(port, '127.0.0.1', () => {
            server.removeListener('error', onError);
            resolve();
        });
    });
}

async function bindServer(server, preferredPort) {
    if (preferredPort === 0) {
        await listen(server, 0);
        return;
    }
    for (let offset = 0; offset < 10; offset += 1) {
        try {
            await listen(server, preferredPort + offset);
            return;
        } catch (error) {
            if (error.code !== 'EADDRINUSE' || offset === 9) throw error;
        }
    }
}

async function createPreviewServer(options = {}) {
    const preferredPort = Number.isInteger(options.port)
        ? options.port
        : Number(process.env.HOTPOT_PREVIEW_PORT || 3210);
    const state = { app: null, activeIdentity: DEFAULT_IDENTITY, port: 0 };
    const baseUrl = () => 'http://127.0.0.1:' + state.port;
    const currentOpenid = () => IDENTITIES[state.activeIdentity].openid;

    async function mount() {
        const { app } = createPreviewApp();
        await seedDemoScene(app);
        const wechatFetch = globalThis.fetch;
        globalThis.fetch = async (address, init) => {
            const url = String(address);
            if (url.startsWith('https://api.weixin.qq.com/')) {
                if (url.includes('/wxa/getwxacodeunlimit')) {
                    return new Response(PLACEHOLDER_QR_PNG, { headers: { 'Content-Type': 'image/png' } });
                }
                return wechatFetch(address, init);
            }
            return realFetch(address, init);
        };
        state.app = app;
        state.activeIdentity = DEFAULT_IDENTITY;
    }

    function serveFile(res, encodedFileId) {
        let fileID;
        try { fileID = decodeURIComponent(encodedFileId); } catch (error) { fileID = ''; }
        const stored = fileID && state.app && state.app.upload.get(fileID);
        if (!stored) return sendJson(res, 404, { ok: false, code: 'FILE_NOT_FOUND', message: '预览文件不存在' });
        const bytes = Buffer.isBuffer(stored) ? stored : Buffer.from(stored);
        const type = bytes.length > 3 && bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png'
            : bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
                : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': bytes.length });
        res.end(bytes);
    }

    async function handleHotpot(req, res) {
        const raw = await readBody(req);
        let data;
        try {
            data = JSON.parse(raw);
        } catch (error) {
            return sendJson(res, 400, { ok: false, code: 'INVALID_REQUEST', message: '请求内容无效' });
        }
        if (!data || typeof data.action !== 'string') {
            return sendJson(res, 400, { ok: false, code: 'INVALID_REQUEST', message: '请求内容无效' });
        }
        const token = typeof req.headers['x-hotpot-session'] === 'string' ? req.headers['x-hotpot-session'] : '';
        if (data.action !== 'auth.login' && token) {
            const openid = session.open(TEST_ENVIRONMENT.WECHAT_APP_ID, TEST_ENVIRONMENT.HOTPOT_SESSION_SECRET, token);
            if (openid && openid !== currentOpenid()) {
                return sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', message: '登录已失效，请重新登录' });
            }
        }
        const headers = token ? { 'X-Hotpot-Session': token } : {};
        const { statusCode, data: result } = await state.app.httpRequest(data, headers);
        const text = JSON.stringify(result).replaceAll('https://example.test/', baseUrl() + '/__preview/file/');
        res.writeHead(statusCode, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(text),
        });
        res.end(text);
    }

    async function handle(req, res) {
        const url = new URL(req.url, 'http://127.0.0.1');
        const pathname = url.pathname;

        if (req.method === 'GET' && pathname === '/') {
            return sendJson(res, 200, {
                ok: true, service: 'hotpot-preview', activeIdentity: state.activeIdentity, port: state.port,
            });
        }
        if (req.method === 'GET' && pathname === '/__preview/state') {
            return sendJson(res, 200, {
                ok: true,
                activeIdentity: state.activeIdentity,
                identities: Object.values(IDENTITIES).map(({ id, label }) => ({ id, label })),
                tables: SCENE_TABLES,
            });
        }
        if (req.method === 'GET' && pathname.startsWith('/__preview/file/')) {
            return serveFile(res, pathname.slice('/__preview/file/'.length));
        }
        if (req.method === 'POST' && pathname === '/__preview/identity') {
            const body = await readJson(req);
            if (!Object.prototype.hasOwnProperty.call(IDENTITIES, body.identity)) {
                return sendJson(res, 400, { ok: false, code: 'INVALID_IDENTITY', message: '未知的测试身份' });
            }
            state.activeIdentity = body.identity;
            return sendJson(res, 200, { ok: true, activeIdentity: state.activeIdentity });
        }
        if (req.method === 'POST' && pathname === '/__preview/login-code') {
            const body = await readJson(req);
            if (Object.prototype.hasOwnProperty.call(IDENTITIES, body.identity)) state.activeIdentity = body.identity;
            return sendJson(res, 200, {
                ok: true,
                identity: state.activeIdentity,
                code: state.app.issueLoginCode(currentOpenid()),
            });
        }
        if (req.method === 'POST' && pathname === '/__preview/reset') {
            await mount();
            return sendJson(res, 200, { ok: true, activeIdentity: state.activeIdentity });
        }
        if (req.method === 'POST' && pathname === '/hotpot') {
            return handleHotpot(req, res);
        }
        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '此预览地址不存在' });
    }

    await mount();
    const server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
            const tooLarge = error && error.code === 'TOO_LARGE';
            if (!res.headersSent) {
                sendJson(res, tooLarge ? 413 : 500, {
                    ok: false, code: tooLarge ? 'PAYLOAD_TOO_LARGE' : 'PREVIEW_SERVER_ERROR',
                    message: tooLarge ? '请求内容过大' : '本地预览服务处理失败',
                });
            } else {
                res.end();
            }
        });
    });
    await bindServer(server, preferredPort);
    state.port = server.address().port;

    return {
        server, state, url: baseUrl(),
        reset: async () => { await mount(); },
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

module.exports = { createPreviewServer };
