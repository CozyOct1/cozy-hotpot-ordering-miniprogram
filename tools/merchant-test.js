const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mock } = require('node:test');
const store = require('../cloudfunctions/hotpot/lib/db');
const merchant = require('../cloudfunctions/hotpot/lib/merchant');
const seed = require('../miniprogram/utils/seed');
const { memoryDb } = require('./ledger-memory-db');

function call(action, payload, openid, cloud = {}) {
    return merchant.routes['merchant.' + action](payload, {
        openid, cloud, requireRole: (role, reader) => merchant.requireRole(openid, role, reader),
    }).then((result) => result.data);
}

async function checkDefaultInitialization(owner) {
    store.bind(memoryDb({}, { throwOnNotFound: true, wrapTransaction: true }));
    await call('claim', { name: owner, pin: process.env.ADMIN_PIN }, owner);
    const preset = path.join(__dirname, '..', 'cloudfunctions', 'hotpot', 'initial-catalog.local.json');
    const readFile = fs.readFileSync;
    const absentPreset = mock.method(fs, 'readFileSync', (file, ...options) => {
        if (file === preset) throw Object.assign(new Error('Preset not installed'), { code: 'ENOENT' });
        return readFile(file, ...options);
    });
    try {
        assert.deepEqual(await call('initialize', {}, owner), { importedCategories: 0, importedDishes: 0, importedTables: 11 });
        assert.deepEqual(await call('publicCategories', {}, 'guest'), []);
        assert.deepEqual(await call('publicDishes', {}, 'guest'), []);
        assert.deepEqual(await call('initialize', {}, owner), { importedCategories: 0, importedDishes: 0, importedTables: 0 });
    } finally {
        absentPreset.mock.restore();
    }
}

async function test() {
    const db = memoryDb({}, { throwOnNotFound: true, wrapTransaction: true });
    store.bind(db);
    process.env.ADMIN_PIN = 'test-bootstrap-secret';
    assert.deepEqual(await call('status', {}, 'unbound'), { role: null, name: '', memberId: '', hasOwner: false });
    await assert.rejects(call('claim', { name: '未授权', pin: 'wrong' }, 'unbound'), /口令不正确/);
    for (let attempt = 1; attempt < 5; attempt += 1) {
        await assert.rejects(call('claim', { name: '未授权', pin: 'wrong' }, 'unbound'), { code: 'FORBIDDEN' });
    }
    await assert.rejects(call('claim', { name: '锁定', pin: process.env.ADMIN_PIN }, 'unbound'), { code: 'RATE_LIMITED' });

    const candidates = await Promise.allSettled(['owner-a', 'owner-b'].map((id) =>
        call('claim', { name: id, pin: process.env.ADMIN_PIN }, id)));
    assert.equal(candidates.filter((result) => result.status === 'fulfilled').length, 1);
    const owner = candidates[0].status === 'fulfilled' ? 'owner-a' : 'owner-b';
    assert.equal((await merchant.requireRole(owner, 'staff')).role, 'owner');
    assert.equal((await call('status', {}, owner)).role, 'owner');
    assert.deepEqual(await merchant.getFees(), { condiments: 300, tableware: 100 });

    const invite = await call('invite', {}, owner);
    const joined = await Promise.allSettled(['worker-a', 'worker-b'].map((id) =>
        call('join', { name: id, code: invite.code }, id)));
    assert.equal(joined.filter((result) => result.status === 'fulfilled').length, 1);
    const worker = joined[0].status === 'fulfilled' ? 'worker-a' : 'worker-b';
    const member = await call('join', { name: worker, code: invite.code }, worker);
    assert.equal(member.role, 'staff');
    await assert.rejects(call('catalog', {}, worker), { code: 'FORBIDDEN' });
    await assert.rejects(call('saveSettings', { condiments: 0, tableware: 0 }, worker), { code: 'FORBIDDEN' });
    const team = await call('staff', {}, owner);
    assert.equal(team.members.length, 2);
    assert.ok(team.members.every((person) => !('openid' in person)));
    assert.equal(team.self.isPrimaryOwner, true);
    assert.equal(team.members.find((person) => person.memberId === member.memberId).isPrimaryOwner, false);
    const promote = { memberId: member.memberId, role: 'owner' };
    await assert.rejects(call('setMemberRole', promote, worker), { code: 'FORBIDDEN' });
    await assert.rejects(call('setMemberRole', promote, 'unbound'), { code: 'FORBIDDEN' });
    await assert.rejects(call('setMemberRole', { memberId: team.self.memberId, role: 'staff' }, owner), { code: 'FORBIDDEN' });
    await assert.rejects(call('setMemberRole', { ...promote, role: 'admin' }, owner), { code: 'INVALID_ROLE' });
    await assert.rejects(call('setMemberRole', { role: 'owner' }, owner), { code: 'INVALID_MEMBER' });
    await assert.rejects(call('setMemberRole', { memberId: 'f'.repeat(24), role: 'owner' }, owner), { code: 'MEMBER_NOT_FOUND' });

    const promoted = await call('setMemberRole', promote, owner);
    assert.equal(promoted.member.role, 'owner');
    assert.equal(promoted.member.isPrimaryOwner, false);
    assert.equal(promoted.member.name, member.name);
    assert.equal(promoted.member.joinedAt, team.members.find((person) => person.memberId === member.memberId).joinedAt);
    assert.equal('openid' in promoted.member, false);
    assert.deepEqual(await call('setMemberRole', promote, owner), promoted);
    assert.equal((await call('status', {}, worker)).role, 'owner');
    assert.equal((await merchant.requireRole(worker, 'owner')).role, 'owner');
    assert.deepEqual(await call('settings', {}, worker), await merchant.getFees());

    const nextInvite = await call('invite', {}, worker);
    const second = await call('join', { name: '新成员', code: nextInvite.code, role: 'owner' }, 'second-worker');
    assert.equal(second.role, 'staff');
    await assert.rejects(call('setMemberRole', { memberId: second.memberId, role: 'owner' }, worker), { code: 'FORBIDDEN' });
    const secondPromotion = await call('setMemberRole', { memberId: second.memberId, role: 'owner' }, owner);
    assert.equal(secondPromotion.member.role, 'owner');
    const coOwnerTeam = await call('staff', {}, worker);
    assert.equal(coOwnerTeam.self.memberId, member.memberId);
    assert.equal(coOwnerTeam.self.isPrimaryOwner, false);
    assert.equal('openid' in coOwnerTeam.self, false);
    assert.equal(coOwnerTeam.members.filter((person) => person.role === 'owner').length, 3);
    assert.equal(coOwnerTeam.members.filter((person) => person.isPrimaryOwner).length, 1);
    await assert.rejects(call('revoke', { memberId: second.memberId }, worker), { code: 'FORBIDDEN' });
    await assert.rejects(call('revoke', { memberId: member.memberId }, owner), { code: 'FORBIDDEN' });
    await assert.rejects(call('revoke', { memberId: team.self.memberId }, worker), { code: 'FORBIDDEN' });
    await call('setMemberRole', { memberId: second.memberId, role: 'staff' }, owner);
    await call('revoke', { memberId: second.memberId }, worker);
    assert.equal((await call('status', {}, 'second-worker')).role, null);
    await call('setMemberRole', { memberId: member.memberId, role: 'staff' }, owner);
    await assert.rejects(call('invite', {}, worker), { code: 'FORBIDDEN' });
    assert.equal((await call('status', {}, worker)).role, 'staff');
    await call('revoke', { memberId: member.memberId }, owner);
    await assert.rejects(merchant.requireRole(worker, 'staff'), { code: 'FORBIDDEN' });
    assert.equal((await call('status', {}, worker)).hasOwner, true);

    const input = { tables: seed.TABLES, categories: seed.CATEGORIES, dishes: seed.DISHES };
    const imported = await call('initialize', input, owner);
    assert.equal(imported.importedTables, 11);
    assert.equal(imported.importedDishes, seed.DISHES.filter((dish) => !dish.perPerson && dish.categoryId !== 'cat_extra').length);
    assert.deepEqual(await call('initialize', input, owner), { importedCategories: 0, importedDishes: 0, importedTables: 0 });
    const tables = await call('tables', {}, owner);
    assert.ok(tables.every((table) => !table.isTest));
    await call('saveTable', { table: { ...tables[0], displayCode: '雅座' } }, owner);
    const stable = (await call('tables', {}, owner)).find((row) => row._id === tables[0]._id);
    assert.equal(stable.code, tables[0].code);
    assert.equal(stable.displayCode, '雅座');
    const duplicates = await Promise.allSettled([0, 1].map(() =>
        call('saveTable', { table: { displayCode: '新桌', seats: 4 } }, owner)));
    assert.equal(duplicates.filter((result) => result.status === 'fulfilled').length, 1);
    const newTable = duplicates.find((result) => result.status === 'fulfilled').value;
    const qr = await call('qrcode', { id: newTable._id }, owner, {
        openapi: { wxacode: { getUnlimited: async (params) => {
            assert.equal(params.scene, 'table=' + newTable.code);
            return { buffer: Buffer.from('test-png') };
        } } },
        uploadFile: async ({ cloudPath }) => ({ fileID: 'cloud://test/' + cloudPath }),
    });
    assert.equal(qr.code, newTable.code);
    await db.collection('dining_slots').doc(stable.code).set({ data: { billId: 'active' } });
    await assert.rejects(call('disableTable', { id: stable._id }, owner), /请先结算/);
    await assert.rejects(call('saveTable', { table: { ...stable, enabled: false } }, owner), /请先结算/);

    const category = await call('saveCategory', { category: { name: '特色锅底', sort: 0, sortMode: 'priceDesc' } }, owner);
    const imageCloud = {
        uploadFile: async ({ cloudPath, fileContent }) => {
            assert.match(cloudPath, /^menu\/[a-f0-9]{28}\.png$/);
            assert.equal(fileContent.subarray(0, 4).toString('hex'), '89504e47');
            return { fileID: 'cloud://test/' + cloudPath };
        },
        getTempFileURL: async ({ fileList }) => ({ fileList: fileList.map((fileID) => ({ fileID, tempFileURL: 'https://image.example/menu.png' })) }),
    };
    const image = await call('uploadImage', { base64: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') }, owner, imageCloud);
    await assert.rejects(call('uploadImage', { base64: 'bad=' }, owner, imageCloud), /请选择 JPG/);
    const dish = await call('saveDish', { dish: {
        name: '白汤', categoryId: category._id, price: 300, isPot: true, tags: ['清淡', '招牌'], image: image.fileID,
        specs: [{ name: '配料', multi: true, required: false, min: 0, max: 2,
            options: [{ label: '蒜', delta: 50 }, { label: '香菜', delta: 0 }] }],
    } }, owner);
    assert.equal(dish.specs[0].min, 0);
    assert.equal(dish.specs[0].max, 2);
    assert.equal(dish.tags.length, 2);
    assert.ok((await call('publicDishes', { categoryId: category._id }, 'guest'))[0].isPot);
    assert.equal((await call('publicDishes', { categoryId: category._id }, 'guest', imageCloud))[0].image, 'https://image.example/menu.png');
    const editDish = (await call('catalog', {}, owner, imageCloud)).dishes.find((row) => row._id === dish._id);
    assert.equal(editDish.image, image.fileID);
    assert.equal(editDish.imageUrl, 'https://image.example/menu.png');
    await assert.rejects(call('removeCategory', { id: category._id }, owner), /先把分类中/);
    await call('selloutDish', { id: dish._id, soldOut: true }, owner);
    assert.ok((await call('publicDishes', { categoryId: category._id }, 'guest'))[0].soldOut);
    await call('selloutDish', { id: dish._id, soldOut: false }, owner);
    assert.equal((await call('publicDishes', { categoryId: category._id }, 'guest'))[0].soldOut, false);
    await call('removeDish', { id: dish._id }, owner);
    assert.equal((await call('publicDishes', { categoryId: category._id }, 'guest')).length, 0);
    await call('removeCategory', { id: category._id }, owner);
    assert.ok(!(await call('publicCategories', {}, 'guest')).some((row) => row._id === category._id));
    await call('saveSettings', { condiments: 499, tableware: 0 }, owner);
    assert.deepEqual(await merchant.getFees(), { condiments: 499, tableware: 0 });

    const legacy = memoryDb({
        tables: seed.TABLES.slice(0, 10).map((table) => ({ ...table, name: '原有 ' + table.code }))
            .concat([{ _id: 'table_TEST01', code: 'TEST01', isTest: true }]),
    });
    store.bind(legacy);
    await call('claim', { name: owner, pin: process.env.ADMIN_PIN }, owner);
    const migrated = await call('initialize', input, owner);
    assert.equal(migrated.importedTables, 1);
    assert.equal((await call('tables', {}, owner)).find((row) => row.code === '1001').name, '原有 1001');
    assert.equal((await call('activeTables', {}, owner)).length, 11);
    await assert.rejects(call('activeTables', {}, 'guest'), /商家/);
    await checkDefaultInitialization(owner);
}

test().then(() => console.log('商家权限、并发绑定/邀请码、收费、菜品规则、桌码和初始数据验证通过。'))
    .catch((error) => { console.error(error); process.exitCode = 1; });
