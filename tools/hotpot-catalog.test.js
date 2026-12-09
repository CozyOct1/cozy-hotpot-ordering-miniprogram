const assert = require('node:assert/strict');
const test = require('node:test');
const { memoryDb } = require('./ledger-memory-db');
const db = require('../cloudfunctions/hotpot/lib/db');
const { routes } = require('../cloudfunctions/hotpot/lib/merchant-catalog');
const merchant = require('../miniprogram/utils/merchant-ui');

const ORIGINAL_IMAGE = '/images/cat-meat.jpg';
const OTHER_IMAGE = '/images/newer-photo.jpg';
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const JPEG = Buffer.from('ffd8ffdb', 'hex').toString('base64');
const beef = { _id: 'dish_beef', name: '手切鲜牛肉', categoryId: 'cat_meat', price: 3900, image: ORIGINAL_IMAGE, tags: ['店长推荐'] };
const tripe = { _id: 'dish_tripe', name: '鲜毛肚', categoryId: 'cat_meat', price: 2900, image: ORIGINAL_IMAGE, aliases: ['牛百叶'] };
const category = { _id: 'cat_meat', name: '肉类' };

test('catalog carries optional aliases through merchant edits and customer reads', async () => {
    db.bind(memoryDb({ categories: [category], dishes: [beef] }, { throwOnNotFound: true, wrapTransaction: true }));
    const ctx = { async requireRole(role) { assert.equal(role, 'owner'); } };
    const save = (dish) => routes['merchant.saveDish']({ dish }, ctx);
    const customer = () => routes['merchant.publicDishes']({}, {});
    assert.deepEqual((await customer()).data[0].aliases, []);
    const result = await save({ ...beef, aliases: [' 鲜切肥牛 ', 'Beef', 'beef', '', '鲜切肥牛'] });
    assert.deepEqual(result.data.aliases, ['鲜切肥牛', 'Beef']);
    assert.deepEqual((await routes['merchant.catalog']({}, ctx)).data.dishes[0].aliases, result.data.aliases);
    assert.deepEqual((await customer()).data[0].aliases, result.data.aliases);
    assert.deepEqual((await save({ ...beef, price: 4100 })).data.aliases, result.data.aliases);
    await assert.rejects(save({ ...beef, aliases: '牛肉' }), /最多设置/);
    await assert.rejects(save({ ...beef, aliases: ['牛'.repeat(25)] }), /最多设置/);
    await assert.rejects(save({ ...beef, aliases: Array(11).fill('别名') }), /最多设置/);
    await save({ ...beef, aliases: [] });
    assert.deepEqual((await customer()).data[0].aliases, []);
});

test('photo writes are owner-only, preserve concurrent fields and reject stale replacements', async () => {
    const archived = { ...beef, _id: 'dish_archived', archived: true };
    const perPerson = { ...beef, _id: 'dish_fee', perPerson: true };
    const database = memoryDb({ categories: [category], dishes: [beef, tripe, archived, perPerson] }, {
        throwOnNotFound: true, wrapTransaction: true, rejectParallelTransactionOperations: true,
    });
    db.bind(database);
    const record = (id) => database.collection('dishes').doc(id);
    const paths = [];
    let onUpload = () => {};
    const ctx = {
        async requireRole(role) { assert.equal(role, 'owner'); },
        cloud: {
            async uploadFile({ cloudPath, fileContent }) {
                assert.ok(Buffer.isBuffer(fileContent));
                paths.push(cloudPath);
                await onUpload();
                return { fileID: 'cloud://test.example/' + cloudPath };
            },
            async getTempFileURL({ fileList }) {
                return { fileList: fileList.map((fileID) => ({ fileID, tempFileURL: 'https://example.test/' + fileID.split('/').pop() })) };
            },
        },
    };
    const setPhoto = (id, base64 = PNG, expectedImage = ORIGINAL_IMAGE, context = ctx) =>
        routes['merchant.setDishPhoto']({ id, expectedImage, base64 }, context);
    const staff = { ...ctx, async requireRole() { throw new Error('forbidden'); } };
    await assert.rejects(setPhoto(beef._id, PNG, ORIGINAL_IMAGE, staff), /forbidden/);
    await assert.rejects(setPhoto(archived._id), /已移除/);
    await assert.rejects(setPhoto(perPerson._id), /已移除/);
    await assert.rejects(setPhoto(beef._id, 'aW52YWxpZA=='), /JPG/);
    assert.equal(paths.length, 0);

    onUpload = () => record(beef._id).update({ data: { price: 4600, aliases: ['肥牛'], soldOut: true } });
    const saved = (await setPhoto(beef._id)).data;
    assert.match(saved.image, /^cloud:\/\/test\.example\/menu\/[a-f0-9]{28}\.png$/);
    const stored = (await record(beef._id).get()).data;
    assert.equal(stored.image, saved.image);
    assert.equal(stored.price, 4600);
    assert.equal(stored.soldOut, true);
    assert.deepEqual(stored.tags, beef.tags);
    assert.deepEqual(stored.aliases, ['肥牛']);
    assert.deepEqual((await setPhoto(beef._id)).data, saved);
    await assert.rejects(setPhoto(beef._id, JPEG), { code: 'PHOTO_CONFLICT' });
    assert.equal(paths.length, 1);

    onUpload = () => record(tripe._id).update({ data: { image: OTHER_IMAGE } });
    await assert.rejects(setPhoto(tripe._id), { code: 'PHOTO_CONFLICT' });
    assert.equal((await record(tripe._id).get()).data.image, OTHER_IMAGE);
    assert.notEqual(paths[0], paths[1]);

    // Saving unrelated edits from an already-open v2 editor preserves the newer photo.
    const edited = await routes['merchant.saveDish']({
        dish: { ...beef, price: 4700 }, expectedImage: ORIGINAL_IMAGE,
    }, ctx);
    assert.equal(edited.data.image, saved.image);
    await assert.rejects(routes['merchant.saveDish']({
        dish: { ...beef, image: OTHER_IMAGE }, expectedImage: ORIGINAL_IMAGE,
    }, ctx), { code: 'PHOTO_CONFLICT' });
    const publicDish = (await routes['merchant.publicDishes']({}, ctx)).data.find((dish) => dish._id === beef._id);
    assert.match(publicDish.image, /^https:\/\/example\.test\/[a-f0-9]{28}\.png$/);
});

test('batch mapping is explicit and retry skips photos that already succeeded', async (t) => {
    let page;
    t.mock.method(merchant, 'call', async (action, payload) => {
        if (action === 'merchant.catalog') return { dishes: [beef, tripe], categories: [category] };
        assert.equal(action, 'merchant.setDishPhoto');
        uploads.push(payload);
        if (payload.id === tripe._id && uploads.length === 2) throw new Error('连接中断，请重试');
        return { _id: payload.id, image: 'cloud://test.example/menu/' + 'a'.repeat(28) + '.png' };
    });
    const uploads = [];
    const tempPaths = [{ tempFilePath: '/tmp/photo-1', size: 42 }, { tempFilePath: '/tmp/photo-2', size: 8 * 1024 * 1024 }];
    const compressedPath = '/tmp/photo-2-compressed';
    const compressed = [];
    const readPaths = [];
    globalThis.Page = (definition) => {
        page = { ...definition, data: structuredClone(definition.data), setData(patch, callback) {
            Object.assign(this.data, patch);
            if (callback) callback();
        } };
    };
    globalThis.wx = {
        chooseMedia({ count, success, complete }) {
            assert.equal(count, 9);
            success({ tempFiles: tempPaths });
            complete();
        },
        getFileSystemManager() {
            return { readFile({ filePath, success }) {
                readPaths.push(filePath);
                success({ data: PNG });
            } };
        },
        compressImage({ src, success }) {
            compressed.push(src);
            success({ tempFilePath: compressedPath });
        },
    };
    globalThis.getApp = () => ({ ready: async () => {} });
    t.after(() => {
        delete globalThis.Page;
        delete globalThis.wx;
        delete globalThis.getApp;
    });
    require('../miniprogram/pages/admin-dishes/admin-dishes');
    const selection = (id) => ({ currentTarget: { dataset: { id } } });
    await page.loadData();
    page.onSearch({ detail: { value: '牛百叶' } });
    assert.equal(page.data.displayList[0]._id, tripe._id);
    page.openBatch();
    page.chooseBatchPhotos();
    const [first, second] = page.data.batchRows;
    assert.equal(page.data.batchUnmapped, 2);
    await page.uploadBatch();
    assert.equal(uploads.length, 0);

    page.openBatchDishPicker(selection(first.id));
    page.assignBatchDish(selection(beef._id));
    page.openBatchDishPicker(selection(second.id));
    assert.deepEqual(page.data.batchChoices.map((choice) => choice._id), [tripe._id]);
    page.assignBatchDish(selection(beef._id));
    assert.equal(page.data.batchUnmapped, 1);
    page.onBatchDishSearch({ detail: { value: '牛百叶' } });
    page.assignBatchDish(selection(tripe._id));
    assert.equal(page.data.batchUnmapped, 0);
    await page.uploadBatch();
    assert.deepEqual(page.data.batchRows.map((row) => row.status), ['saved', 'error']);
    assert.deepEqual(uploads.map(({ id }) => id), [beef._id, tripe._id]);
    assert.equal(page.data.batchSaved, 1);
    assert.equal(page.data.batchFailed, 1);
    assert.match(page.data.batchRows[1].error, /连接中断/);
    await page.uploadBatch();
    assert.equal(page.data.batchSaved, 2);
    assert.equal(page.data.batchFailed, 0);
    assert.deepEqual(uploads.map(({ id }) => id), [beef._id, tripe._id, tripe._id]);
    assert.ok(uploads.every(({ expectedImage }) => expectedImage === ORIGINAL_IMAGE));
    assert.deepEqual(compressed, ['/tmp/photo-2']);
    assert.deepEqual(readPaths, ['/tmp/photo-1', compressedPath, compressedPath]);
});
