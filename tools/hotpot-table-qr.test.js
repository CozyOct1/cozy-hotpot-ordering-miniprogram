const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const qrCard = require('../miniprogram/utils/table-qr-card');
const merchant = require('../miniprogram/utils/merchant-ui');

const PAGE = path.join(__dirname, '../miniprogram/pages/admin-tables/admin-tables');

function fakeContext() {
    const calls = { texts: [], images: [], rects: [], strokes: 0 };
    const ctx = {
        calls,
        save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
        quadraticCurveTo() {}, arc() {}, clip() {},
        fill() {}, stroke() { calls.strokes += 1; },
        fillRect(x, y, width, height) { calls.rects.push({ x, y, width, height }); },
        measureText(text) {
            const match = String(ctx.font || '').match(/(\d+)px/);
            const size = match ? Number(match[1]) : 20;
            return { width: String(text).length * size * 0.6 };
        },
        fillText(text, x, y) {
            calls.texts.push({ text: String(text), x, y, font: ctx.font, fill: ctx.fillStyle });
        },
        drawImage(image, x, y, width, height) { calls.images.push({ image, x, y, width, height }); },
    };
    return ctx;
}

function openTables(t, options = {}) {
    const ctx = fakeContext();
    const images = [];
    const callbackCalls = [];
    const toasts = [];
    const today = { tables: [
        { _id: 'table_1', code: '1001', displayCode: 'A01', name: '靠窗', seats: 4, enabled: true, sort: 1 },
    ] };
    const rawQr = 'https://example.test/qr.png';
    const canvas = {
        width: 0,
        height: 0,
        getContext(type) {
            assert.equal(type, '2d');
            return ctx;
        },
        createImage() {
            const image = {};
            Object.defineProperty(image, 'src', {
                get() { return image._src; },
                set(value) {
                    image._src = value;
                    Promise.resolve().then(() => {
                        if (options.logoLoadFails && /brand-logo/.test(value)) {
                            if (image.onerror) image.onerror(new Error('logo load failed'));
                            return;
                        }
                        if (image.onload) image.onload();
                    });
                },
            });
            images.push(image);
            return image;
        },
    };
    const wx = {
        getImageInfo({ src, success, fail }) {
            if (options.imageInfoFails) { if (fail) fail({ errMsg: 'getImageInfo:fail' }); return; }
            const fromQr = src === rawQr;
            const fromLogo = src === '/images/brand-logo.png';
            if (options.qrImageFails && fromQr) { if (fail) fail({ errMsg: 'getImageInfo:fail' }); return; }
            if (success) success({ path: fromQr ? '/tmp/raw-qr.png' : (fromLogo ? '/tmp/brand-logo.png' : '/tmp/qr-source.png') });
        },
        createSelectorQuery() {
            const query = {
                in() { return query; },
                select(selector) {
                    assert.equal(selector, '#qrCardCanvas');
                    return {
                        fields(fields) {
                            assert.deepEqual(fields, { node: true, size: true });
                            return { exec(done) { done([{ node: canvas, width: 900, height: 1200 }]); } };
                        },
                    };
                },
            };
            return query;
        },
        canvasToTempFilePath(settings) {
            callbackCalls.push({ type: 'canvasToTempFilePath', settings });
            if (options.exportFails) {
                if (settings.fail) settings.fail({ errMsg: 'canvasToTempFilePath:fail' });
                return;
            }
            if (settings.success) settings.success({ tempFilePath: '/tmp/table-card.png' });
        },
        saveImageToPhotosAlbum(settings) {
            callbackCalls.push({ type: 'saveImageToPhotosAlbum', settings });
            if (options.saveFails) {
                if (settings.fail) settings.fail({ errMsg: options.saveFails });
                return;
            }
            if (settings.success) settings.success();
        },
        showToast(settings) { toasts.push(settings.title); },
        showModal(settings) { callbackCalls.push({ type: 'showModal', settings }); if (settings.success) settings.success({ confirm: true }); },
        openSetting(settings) { callbackCalls.push({ type: 'openSetting', settings }); },
    };
    const previous = { Page: globalThis.Page, wx: globalThis.wx, getApp: globalThis.getApp };
    globalThis.wx = wx;
    globalThis.getApp = () => ({ ready: async () => {} });
    let page;
    globalThis.Page = (definition) => {
        page = {
            ...definition,
            data: structuredClone(definition.data),
            setData(patch) { Object.assign(this.data, patch); },
        };
    };
    const calls = [];
    t.mock.method(merchant, 'call', async (action, payload) => {
        calls.push({ action, payload });
        if (action === 'merchant.tables') return today.tables;
        if (action === 'merchant.qrcode') {
            if (options.qrFails) throw new Error('小程序码生成失败');
            return { imageUrl: rawQr, fileID: 'cloud://test.qrcodes/table_1001.png', code: '1001' };
        }
        throw new Error('unexpected action ' + action);
    });
    delete require.cache[require.resolve(PAGE)];
    require(PAGE);
    t.after(() => {
        delete require.cache[require.resolve(PAGE)];
        globalThis.Page = previous.Page;
        globalThis.wx = previous.wx;
        globalThis.getApp = previous.getApp;
    });
    return { page, ctx, images, canvas, callbackCalls, toasts, calls, rawQr };
}

test('table QR generation draws a branded card with the table number and QR code, then saves the card', async (t) => {
    const { page, ctx, images, canvas, callbackCalls, toasts } = openTables(t);
    await page.loadData();
    page.openQrcode({ currentTarget: { dataset: { id: 'table_1' } } });
    assert.equal(page.data.showQr, true);
    assert.equal(page.data.qrTitle, 'A01');
    assert.equal(page.data.qrAlias, '靠窗');

    await page.generateQrcode();
    assert.equal(page.data.qrImage, 'https://example.test/qr.png');
    assert.equal(page.data.qrCardPath, '/tmp/table-card.png');
    assert.equal(page.data.qrNote, '');
    assert.equal(page.data.qrError, '');
    assert.equal(page.data.qrLoading, false);
    assert.equal(canvas.width, qrCard.CARD_WIDTH);
    assert.equal(canvas.height, qrCard.CARD_HEIGHT);
    assert.equal(images.length, 2);
    assert.equal(images[0].src, '/tmp/raw-qr.png');
    assert.equal(images[1].src, '/tmp/brand-logo.png');
    assert.deepEqual(ctx.calls.images.map(({ x, y, width, height }) => ({ x, y, width, height })), [
        { x: 70, y: 84, width: 88, height: 88 },
        { x: 250, y: 540, width: 400, height: 400 },
    ]);
    const texts = ctx.calls.texts.map((item) => item.text);
    assert.ok(texts.includes('小牛火锅点餐'));
    assert.ok(!texts.includes('牛'));
    assert.ok(texts.includes('A01'));
    assert.ok(texts.includes('靠窗'));
    assert.ok(texts.includes('桌  号'));
    assert.ok(texts.includes('扫码开桌 · 点菜 · 加菜'));
    assert.ok(ctx.calls.strokes > 0);
    const exported = callbackCalls.find((item) => item.type === 'canvasToTempFilePath').settings;
    assert.equal(exported.canvas, canvas);
    assert.equal(exported.width, qrCard.CARD_WIDTH);
    assert.equal(exported.height, qrCard.CARD_HEIGHT);
    assert.equal(exported.destWidth, qrCard.CARD_WIDTH);
    assert.equal(exported.destHeight, qrCard.CARD_HEIGHT);
    assert.equal(exported.fileType, 'png');

    await page.saveQrCard();
    const saved = callbackCalls.find((item) => item.type === 'saveImageToPhotosAlbum').settings;
    assert.equal(saved.filePath, '/tmp/table-card.png');
    assert.equal(toasts.at(-1), '桌码卡片已保存到相册');
    assert.equal(page.data.savingQr, false);
});

test('card export failure falls back to the raw QR image and raw saving still works', async (t) => {
    const { page, callbackCalls, toasts } = openTables(t, { exportFails: true });
    await page.loadData();
    page.openQrcode({ currentTarget: { dataset: { id: 'table_1' } } });
    await page.generateQrcode();
    assert.equal(page.data.qrImage, 'https://example.test/qr.png');
    assert.equal(page.data.qrCardPath, '');
    assert.equal(page.data.qrError, '');
    assert.match(page.data.qrNote, /原始桌码/);
    await page.saveQrCard();
    const saved = callbackCalls.find((item) => item.type === 'saveImageToPhotosAlbum').settings;
    assert.equal(saved.filePath, '/tmp/raw-qr.png');
    assert.equal(toasts.at(-1), '桌码已保存到相册');
});

test('album permission denial opens the settings prompt instead of showing a generic error', async (t) => {
    const { page, callbackCalls } = openTables(t, { saveFails: 'saveImageToPhotosAlbum:fail auth deny' });
    await page.loadData();
    page.openQrcode({ currentTarget: { dataset: { id: 'table_1' } } });
    await page.generateQrcode();
    await page.saveQrCard();
    const modal = callbackCalls.find((item) => item.type === 'showModal');
    assert.ok(modal);
    assert.equal(modal.settings.title, '需要相册权限');
    assert.equal(callbackCalls.filter((item) => item.type === 'openSetting').length, 1);
    assert.equal(page.data.qrError, '');
    assert.equal(page.data.savingQr, false);
});

test('a logo load failure still exports the card with the fallback brand badge', async (t) => {
    const { page, ctx } = openTables(t, { logoLoadFails: true });
    await page.loadData();
    page.openQrcode({ currentTarget: { dataset: { id: 'table_1' } } });
    await page.generateQrcode();
    assert.equal(page.data.qrCardPath, '/tmp/table-card.png');
    assert.equal(page.data.qrNote, '');
    assert.ok(ctx.calls.texts.some((item) => item.text === '牛'));
});

test('the card canvas draws long table names and codes without overflowing their slots', () => {
    const ctx = fakeContext();
    const image = { width: 640, height: 640 };
    qrCard.drawTableQrCard(ctx, image, {
        shopName: '小牛火锅点餐',
        displayCode: 'VERY-LONG-TABLE-NUMBER',
        tableName: '这是一张名字特别特别长的靠窗景观桌位'.repeat(3),
    });
    const code = ctx.calls.texts.find((item) => item.text.startsWith('VERY'));
    assert.ok(code);
    assert.ok(code.text.endsWith('…'));
    assert.ok(Number(code.font.match(/(\d+)px/)[1]) <= 168);
    const alias = ctx.calls.texts.find((item) => item.text.startsWith('这是'));
    assert.ok(alias && alias.text.endsWith('…'));
    assert.ok(ctx.calls.texts.some((item) => item.text === '牛'));
});
