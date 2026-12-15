const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const PAGE = path.join(__dirname, '../miniprogram/pages/admin-dishes/admin-dishes');
const merchant = require('../miniprogram/utils/merchant-ui');

function openDishes(t, wx) {
    let page;
    const previous = { Page: globalThis.Page, wx: globalThis.wx, getApp: globalThis.getApp };
    globalThis.wx = wx;
    globalThis.getApp = () => ({ ready: async () => {} });
    globalThis.Page = (definition) => {
        page = {
            ...definition,
            data: structuredClone(definition.data),
            setData(patch, callback) {
                Object.assign(this.data, patch);
                if (callback) callback();
            },
        };
    };
    delete require.cache[require.resolve(PAGE)];
    t.after(() => {
        delete require.cache[require.resolve(PAGE)];
        globalThis.Page = previous.Page;
        globalThis.wx = previous.wx;
        globalThis.getApp = previous.getApp;
    });
    require(PAGE);
    return page;
}

test('uploading a large dish photo compresses in steps until it fits the JSON request budget', async (t) => {
    const compressed = [];
    const lengths = { '/tmp/step-1': 300000, '/tmp/step-2': 200000, '/tmp/step-3': 80000 };
    const uploads = [];
    t.mock.method(merchant, 'call', async (action, payload) => {
        uploads.push({ action, ...payload });
        return { fileID: 'cloud://test.example/menu/photo.jpg' };
    });
    const page = openDishes(t, {
        getFileSystemManager: () => ({
            readFile({ filePath, success }) {
                const length = lengths[filePath] || 120000;
                success({ data: 'A'.repeat(length) });
            },
        }),
        compressImage({ src, quality, compressedWidth, success, fail }) {
            const next = '/tmp/step-' + (compressed.length + 1);
            compressed.push({ src, quality, compressedWidth, next });
            if (!lengths[next]) fail({ errMsg: 'compress failed' });
            else success({ tempFilePath: next });
        },
    });
    await page.uploadImage({ tempFilePath: '/tmp/original', size: 8 * 1024 * 1024 });
    assert.equal(compressed.length, 3);
    assert.deepEqual(compressed.map(({ quality, compressedWidth }) => ({ quality, compressedWidth })), [
        { quality: 55, compressedWidth: 900 },
        { quality: 42, compressedWidth: 760 },
        { quality: 32, compressedWidth: 640 },
    ]);
    assert.equal(compressed[0].src, '/tmp/original');
    assert.equal(compressed[1].src, '/tmp/step-1');
    assert.equal(compressed[2].src, '/tmp/step-2');
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].action, 'merchant.uploadImage');
    assert.equal(uploads[0].base64.length, 80000);
    assert.equal(page.data['form.image'], 'cloud://test.example/menu/photo.jpg');
    assert.equal(page.data.formError, '');
});

test('when compression is unavailable a photo under the server limit still uploads unchanged', async (t) => {
    const uploads = [];
    t.mock.method(merchant, 'call', async (action, payload) => {
        uploads.push({ action, ...payload });
        return { fileID: 'cloud://test.example/menu/fallback.jpg' };
    });
    const page = openDishes(t, {
        getFileSystemManager: () => ({
            readFile({ success }) { success({ data: 'B'.repeat(400000) }); },
        }),
        compressImage({ fail }) { fail({ errMsg: 'compressImage:fail not supported' }); },
    });
    await page.uploadImage({ tempFilePath: '/tmp/original', size: 300 * 1024 });
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].base64.length, 400000);
    assert.equal(page.data['form.image'], 'cloud://test.example/menu/fallback.jpg');
    assert.equal(page.data.formError, '');
});

test('a photo that stays over the server limit after all compression steps shows no manual-compression prompt', async (t) => {
    let uploads = 0;
    let steps = 0;
    t.mock.method(merchant, 'call', async () => {
        uploads += 1;
        return { fileID: 'cloud://test.example/menu/never.jpg' };
    });
    const page = openDishes(t, {
        getFileSystemManager: () => ({
            readFile({ success }) { success({ data: 'C'.repeat(900000) }); },
        }),
        compressImage({ success }) {
            steps += 1;
            success({ tempFilePath: '/tmp/too-large-' + steps });
        },
    });
    await page.uploadImage({ tempFilePath: '/tmp/original', size: 8 * 1024 * 1024 });
    assert.equal(steps, 5);
    assert.equal(uploads, 0);
    assert.equal(page.data.formError, '照片仍无法处理，请换一张照片后重试');
    assert.doesNotMatch(page.data.formError, /压缩/);
});

test('retrying a batch photo reuses the exact compressed bytes recorded on the row', async (t) => {
    const compressed = [];
    const readPaths = [];
    const uploads = [];
    let attempts = 0;
    t.mock.method(merchant, 'call', async (action, payload) => {
        if (action === 'merchant.catalog') {
            return {
                categories: [{ _id: 'cat_1', name: '推荐' }],
                dishes: [{ _id: 'dish_1', name: '鲜牛肉', categoryId: 'cat_1', price: 3900, image: '' }],
            };
        }
        attempts += 1;
        uploads.push(payload);
        if (attempts === 1) throw new Error('连接中断，请重试');
        return { _id: 'dish_1', image: 'cloud://test.example/menu/photo.jpg' };
    });
    const page = openDishes(t, {
        chooseMedia({ success, complete }) {
            success({ tempFiles: [{ tempFilePath: '/tmp/original', size: 8 * 1024 * 1024 }] });
            complete();
        },
        getFileSystemManager: () => ({
            readFile({ filePath, success }) {
                readPaths.push(filePath);
                success({ data: 'D'.repeat(80000) });
            },
        }),
        compressImage({ src, success }) {
            compressed.push(src);
            success({ tempFilePath: '/tmp/compressed' });
        },
    });
    await page.loadData();
    page.openBatch();
    page.chooseBatchPhotos();
    const row = page.data.batchRows[0];
    page.openBatchDishPicker({ currentTarget: { dataset: { id: row.id } } });
    page.assignBatchDish({ currentTarget: { dataset: { id: 'dish_1' } } });
    await page.uploadBatch();
    assert.equal(page.data.batchRows[0].status, 'error');
    assert.equal(page.data.batchRows[0].uploadPath, '/tmp/compressed');
    await page.uploadBatch();
    assert.equal(page.data.batchRows[0].status, 'saved');
    assert.equal(compressed.length, 1);
    assert.deepEqual(readPaths, ['/tmp/compressed', '/tmp/compressed']);
    assert.equal(uploads.length, 2);
    assert.equal(uploads[0].base64, uploads[1].base64);
});
