const assert = require('node:assert/strict');
const test = require('node:test');
const { createMemoryApp } = require('./hotpot-memory-app');
const seed = require('../miniprogram/utils/seed');
const { billView } = require('../miniprogram/utils/customer-bill');

const PIN = 'test-only-not-a-shop-secret';
const owner = 'openid-owner';
const staff = 'openid-staff';
const dinerA = 'openid-diner-a';
const dinerB = 'openid-diner-b';
const code = '1001';

function dish(id, qty = 1, specOptions = []) { return { dishId: id, qty, specOptions }; }
const POT = dish('dish_pot_002', 1, [{ group: '锅型', label: '小锅' }]);
const POT2 = dish('dish_pot_004', 1, [{ group: '锅型', label: '小锅' }]);
const FOOD = dish(seed.DISHES.find((item) => item.categoryId === 'cat_3')._id);
const SECOND_FOOD = dish(seed.DISHES.find((item) => item.categoryId === 'cat_6')._id);
let counter = 0;
function requestId() { return 'case-' + ++counter; }

async function exerciseOrderingWorkflow(testContext, useHttps) {
    const previousPin = process.env.ADMIN_PIN;
    process.env.ADMIN_PIN = PIN;
    const app = createMemoryApp({
        tables: seed.TABLES.filter((item) => item.code !== '1011'),
        orders: [{
            _id: 'legacy-a', orderNo: 'old-01', tableCode: code, total: 300, status: 'completed', persons: 1,
            createdAt: 1732546800000, items: [{ name: '旧毛肚', qty: 1, price: 300 }], _openid: dinerA,
        }],
    }, {
        httpTest: useHttps ? testContext : undefined,
        rejectParallelTransactionOperations: true,
    });
    const call = app.call;
    async function pass(who, action, fields = {}) {
        const result = await call(who, action, fields);
        assert.equal(result.ok, true, action + ' → ' + result.message);
        return result.data;
    }
    async function reject(who, action, fields, message) {
        const result = await call(who, action, fields);
        assert.equal(result.ok, false, action + ' should have failed');
        assert.match(result.message, message, action);
    }
    async function mutate(who, action, bill, fields = {}) {
        return (await pass(who, 'bill.' + action, { billId: bill._id, requestId: requestId(), revision: bill.revision, ...fields })).bill;
    }
    async function cart(who, bill, item, delta, id = requestId()) {
        return (await pass(who, 'bill.cart', { tableCode: code, billId: bill._id, item, delta, requestId: id })).bill;
    }
    try {
        assert.deepEqual(await pass(owner, 'merchant.status'), { role: null, name: '', memberId: '', hasOwner: false });
        await reject(dinerA, 'merchant.claim', { pin: 'wrong', name: '顾客' }, /口令/);
        const anonymous = await call(undefined, 'bill.view', { tableCode: code });
        assert.equal(anonymous.ok, false);
        assert.equal(anonymous.code, useHttps ? 'AUTH_REQUIRED' : 'UNAUTHORIZED');
        const identity = await pass(owner, 'merchant.claim', { pin: PIN, name: '店主甲' });
        assert.equal(identity.role, 'owner');
        await reject(dinerA, 'merchant.claim', { pin: PIN, name: '另一个账号' }, /店主已绑定/);
        const { code: invite } = await pass(owner, 'merchant.invite');
        const employee = await pass(staff, 'merchant.join', { code: invite, name: '店员乙' });
        assert.equal(employee.role, 'staff');
        await reject(dinerB, 'merchant.join', { code: invite, name: '外人' }, /邀请码/);
        await reject(staff, 'merchant.saveSettings', { condiments: 300, tableware: 100 }, /店主/);
        await reject(staff, 'merchant.tables', {}, /店主/);
        await reject(dinerA, 'bill.list', {}, /商家/);
        await reject(dinerA, 'admin.export', {}, /新版/);

        const initialDishes = await pass(dinerA, 'merchant.publicDishes');
        assert.equal(initialDishes.length, seed.DISHES.filter((item) => !item.perPerson && item.categoryId !== 'cat_extra').length);
        const foodRecord = initialDishes.find((item) => item._id === FOOD.dishId);
        await pass(owner, 'merchant.initialize', { categories: seed.CATEGORIES, dishes: seed.DISHES, tables: seed.TABLES });
        await reject(dinerA, 'merchant.activeTables', {}, /商家/);
        await reject(dinerA, 'merchant.publicTables', {}, /新版/);
        assert.equal((await pass(staff, 'merchant.activeTables')).length, 11);

        const table = (await pass(owner, 'merchant.tables')).find((row) => row.code === code);
        const rename = await pass(owner, 'merchant.saveTable', { table: { ...table, displayCode: '窗1', name: '窗边一桌' } });
        assert.equal(rename.code, code);
        assert.equal(rename.displayCode, '窗1');
        const qr = await pass(owner, 'merchant.qrcode', { id: table._id });
        assert.equal(qr.code, code);
        assert.equal(app.qrCalls.at(-1).scene, 'table=' + code);
        assert.ok(app.upload.has(qr.fileID));

        const opening = await pass(dinerA, 'bill.view', { tableCode: code });
        assert.equal(opening.table.name, '窗边一桌');
        assert.equal(opening.fees.reduce((sum, item) => sum + item.price, 0), 400);
        const winnerPayload = { tableCode: code, persons: 2, pots: [POT, POT2], openToken: opening.openToken };
        const stalePrice = await pass(dinerA, 'bill.open', { ...winnerPayload, requestId: requestId(), openingTotal: 1 });
        assert.equal(stalePrice.bill, null);
        assert.match(stalePrice.review, /金额/);
        const [first, second] = await Promise.all([
            pass(dinerA, 'bill.open', { ...winnerPayload, requestId: requestId() }),
            pass(dinerB, 'bill.open', { ...winnerPayload, persons: 3, pots: [POT2], requestId: requestId() }),
        ]);
        assert.equal(first.bill._id, second.bill._id);
        assert.equal(first.bill.persons, second.bill.persons);
        assert.equal(first.bill.batches.length, 1);
        assert.equal(first.bill.batches[0].status, 'pending');
        assert.notEqual(first.participantLabel, second.participantLabel);
        assert.equal(first.bill.members, undefined);
        let bill = (await pass(owner, 'bill.detail', { billId: first.bill._id })).bill;
        assert.ok(bill.total > 0);
        await reject(owner, 'merchant.disableTable', { id: table._id }, /用餐|结算|作废/);
        await reject(owner, 'bill.settle', { billId: bill._id, received: bill.total, revision: bill.revision }, /待接单/);
        bill = await mutate(owner, 'accept', bill, { batchId: bill.batches[0]._id });
        await pass(owner, 'merchant.saveSettings', { condiments: 500, tableware: 200 });
        bill = await mutate(staff, 'persons', bill, { persons: 4 });
        assert.equal(bill.fees.reduce((sum, item) => sum + item.subtotal, 0), 1600);

        const duplicateCart = requestId();
        await Promise.all([cart(dinerA, bill, FOOD, 1, duplicateCart), cart(dinerB, bill, FOOD, 2), cart(dinerA, bill, FOOD, 1, duplicateCart)]);
        bill = (await pass(dinerA, 'bill.view', { tableCode: code, billId: bill._id })).bill;
        assert.equal(bill.cart[0].qty, 3);
        bill = await cart(dinerB, bill, FOOD, -1);
        assert.equal(bill.cart[0].qty, 2);
        assert.ok(bill.events.some((event) => /顾客/.test(event.text) && event.text.includes(foodRecord.name)));
        bill = await cart(dinerA, bill, FOOD, -2);
        assert.equal(bill.cart.length, 0);
        const sharedCart = await pass(dinerB, 'bill.view', { tableCode: code, billId: bill._id });
        assert.equal(sharedCart.bill.cart.length, 0);
        assert.ok(sharedCart.bill.events.some((event) => /移除了/.test(event.text)));
        bill = await cart(dinerB, bill, FOOD, 2);

        const base64 = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
        await reject(staff, 'merchant.uploadImage', { base64 }, /店主/);
        const photo = await pass(owner, 'merchant.uploadImage', { base64 });
        assert.ok(app.upload.has(photo.fileID));
        await pass(owner, 'merchant.saveDish', {
            dish: { ...foodRecord, image: photo.fileID, price: 450, desc: '门店可改描述', tags: ['推荐'] },
        });
        const publicDish = (await pass(dinerB, 'merchant.publicDishes')).find((item) => item._id === foodRecord._id);
        assert.equal(publicDish.image, 'https://example.test/' + encodeURIComponent(photo.fileID));
        bill = await cart(dinerA, bill, SECOND_FOOD, 1);
        const reviewed = await pass(dinerA, 'bill.send', { tableCode: code, billId: bill._id, cartRevision: bill.cartRevision, requestId: requestId() });
        assert.match(reviewed.review, /更新菜价/);
        assert.equal(reviewed.bill.cart[0].price, 450);
        const send = { tableCode: code, billId: bill._id, cartRevision: reviewed.bill.cartRevision };
        const id = requestId();
        const [sent, simultaneous] = await Promise.all([
            pass(dinerA, 'bill.send', { ...send, requestId: id }),
            pass(dinerB, 'bill.send', { ...send, requestId: requestId() }),
        ]);
        assert.equal(sent.bill.batches.filter((batch) => batch.kind === 'customer').length, 1);
        assert.equal(simultaneous.bill.batches.filter((batch) => batch.kind === 'customer').length, 1);
        bill = (await pass(owner, 'bill.detail', { billId: bill._id })).bill;
        const foodBatch = bill.batches.find((batch) => batch.kind === 'customer');
        assert.deepEqual(foodBatch.items.map((item) => item.dishId), [FOOD.dishId, SECOND_FOOD.dishId]);
        bill = await mutate(staff, 'accept', bill, { batchId: foodBatch._id });
        await pass(owner, 'merchant.saveDish', { dish: { ...foodRecord, price: 520 } });
        bill = await mutate(owner, 'quantity', bill, { batchId: foodBatch._id, lineId: foodBatch.items[0]._id, qty: 4 });
        assert.equal(bill.batches.find((batch) => batch._id === foodBatch._id).items[0].subtotal, 1800);
        assert.ok(bill.events.some((event) => event.kind === 'amendment' && event.detail.showInKitchen));
        bill = await mutate(owner, 'pot', bill, { lineId: bill.pots[0]._id, item: POT2, mode: 'replace' });
        assert.equal(bill.pots[0].dishId, POT2.dishId);

        // Possession of the fixed table code joins a new participant, while a bare bill ID does not.
        await reject('openid-visitor', 'bill.view', { tableCode: code, billId: bill._id }, /重新扫描/);
        assert.equal((await pass('openid-visitor', 'bill.view', { tableCode: code })).bill._id, bill._id);
        bill = await mutate(staff, 'add', bill, { items: [FOOD, SECOND_FOOD] });
        assert.equal(bill.batches.at(-1).kind, 'staff');
        assert.equal(bill.batches.at(-1).items[0].price, 520);
        assert.equal(bill.batches.at(-1).items[1].dishId, SECOND_FOOD.dishId);
        for (const batch of bill.batches.filter((row) => row.status === 'pending')) {
            bill = await mutate(owner, 'accept', bill, { batchId: batch._id });
        }
        const custom = { billId: bill._id, revision: bill.revision, requestId: requestId(), name: '  自取饮料  ', amount: 650 };
        const previousTotal = bill.total;
        const previousCartRevision = bill.cartRevision;
        await reject(dinerA, 'bill.addCustom', custom, /商家/);
        await reject(staff, 'bill.addCustom', { ...custom, name: ' ' }, /名称/);
        await reject(staff, 'bill.addCustom', { ...custom, amount: 6.5 }, /金额/);
        await reject(staff, 'bill.addCustom', { ...custom, amount: 0 }, /金额/);
        await reject(staff, 'bill.addCustom', { ...custom, requestId: undefined }, /操作编号/);
        await reject(staff, 'bill.addCustom', { ...custom, revision: undefined }, /桌账|版本/);
        const added = await Promise.all([pass(staff, 'bill.addCustom', custom), pass(staff, 'bill.addCustom', custom)]);
        for (const result of added) {
            const entries = result.bill.batches.filter((batch) => batch.purpose === 'custom');
            assert.equal(entries.length, 1);
            assert.equal(entries[0].kind, 'staff');
            assert.equal(entries[0].status, 'accepted');
            assert.deepEqual(entries[0].items.map(({ name, qty, price, subtotal }) => ({ name, qty, price, subtotal })), [
                { name: '自取饮料', qty: 1, price: 650, subtotal: 650 },
            ]);
        }
        bill = added[0].bill;
        assert.equal(bill.total, previousTotal + 650);
        assert.equal(bill.pendingCount, 0);
        assert.equal(bill.cartRevision, previousCartRevision);
        assert.ok(!(await pass(dinerA, 'merchant.publicDishes')).some((item) => item.name === '自取饮料'));
        const customerBill = await pass(dinerA, 'bill.view', { tableCode: code, billId: bill._id });
        const customerBatch = billView(customerBill.table, customerBill.bill, code).batches.find((batch) => batch.purpose === 'custom');
        assert.equal(customerBatch.name, '商家添加');
        assert.equal(customerBatch.items[0].subtotalText, '¥6.50');
        assert.equal(customerBill.bill.total, bill.total);
        const staleCustom = await call(staff, 'bill.addCustom', { ...custom, requestId: requestId() });
        assert.equal(staleCustom.code, 'CUSTOM_ITEM_REJECTED');
        assert.match(staleCustom.message, /桌账已更新/);

        bill = await cart(dinerB, bill, FOOD, 1);
        await reject(staff, 'bill.settle', { billId: bill._id, received: bill.total, revision: bill.revision }, /购物车/);
        await reject(staff, 'bill.settle', { billId: bill._id, received: bill.total - 10, discardCart: true, revision: bill.revision }, /原因/);
        const closedPayload = { billId: bill._id, revision: bill.revision, discardCart: true, received: bill.total - 10, reason: '抹零', requestId: requestId() };
        bill = (await pass(staff, 'bill.settle', closedPayload)).bill;
        assert.equal(bill.status, 'settled');
        assert.equal(bill.received, bill.total - 10);
        assert.equal((await pass(staff, 'bill.settle', closedPayload)).bill._id, bill._id);
        assert.deepEqual((await pass(staff, 'bill.addCustom', custom)).bill, { _id: bill._id, status: 'settled' });
        await reject(staff, 'bill.addCustom', { ...custom, requestId: requestId(), revision: bill.revision }, /结束/);
        await reject(staff, 'bill.detail', { billId: bill._id }, /店主/);
        await reject(owner, 'bill.persons', { billId: bill._id, persons: 5 }, /结束/);
        await reject(dinerA, 'bill.cart', { tableCode: code, billId: bill._id, item: FOOD, delta: 1, requestId: requestId() }, /结束|扫描/);
        await reject(dinerB, 'bill.open', { ...winnerPayload, requestId: requestId() }, /结束|扫描/);

        const reopened = await pass(dinerB, 'bill.view', { tableCode: code });
        assert.equal(reopened.bill, null);
        const newBill = (await pass(dinerB, 'bill.open', { ...winnerPayload, openToken: reopened.openToken, requestId: requestId() })).bill;
        assert.notEqual(newBill._id, bill._id);
        assert.equal(newBill.fees.reduce((sum, item) => sum + item.subtotal, 0), 1400);
        const voided = await mutate(owner, 'void', newBill, { reason: '误开桌' });
        assert.equal(voided.status, 'void');
        assert.equal(voided.reason, '误开桌');

        const page = await pass(owner, 'bill.list', { status: 'closed', tableCode: code, limit: 1 });
        assert.equal(page.rows.length, 1);
        assert.ok(page.nextCursor);
        const nextPage = await pass(owner, 'bill.list', { status: 'closed', tableCode: code, cursor: page.nextCursor });
        assert.equal(nextPage.rows.length, 1);
        assert.notEqual(page.rows[0]._id, nextPage.rows[0]._id);
        await reject(staff, 'bill.list', { status: 'closed' }, /店主/);
        const legacy = await pass(owner, 'bill.legacyList', { tableCode: code, dateFrom: 1700000000000, dateTo: 1760000000000 });
        assert.equal(legacy.rows[0].legacyLabel, '旧版已完成');
        assert.equal(legacy.rows[0]._openid, undefined);
        await reject(staff, 'bill.legacyDetail', { billId: 'legacy-a' }, /店主/);

        await pass(owner, 'merchant.revoke', { memberId: employee.memberId });
        assert.equal((await pass(staff, 'merchant.status')).role, null);
        await reject(staff, 'bill.list', { status: 'open' }, /商家/);
        assert.equal((await pass(owner, 'merchant.status')).role, 'owner');
    } finally {
        if (previousPin === undefined) delete process.env.ADMIN_PIN;
        else process.env.ADMIN_PIN = previousPin;
    }
}

async function exerciseTableConflict(testContext, useHttps) {
    const priorPin = process.env.ADMIN_PIN;
    process.env.ADMIN_PIN = PIN;
    let enabled = false;
    const commitGate = [];
    const app = createMemoryApp({}, {
        httpTest: useHttps ? testContext : undefined,
        writeConflictsOnly: true,
        async beforeCommit(tx, attempt) {
            if (!enabled || attempt !== 0) return;
            await new Promise((resolve) => {
                commitGate.push(resolve);
                if (commitGate.length === 2) commitGate.forEach((continueCommit) => continueCommit());
            });
        },
    });
    try {
        const claimed = await app.call(owner, 'merchant.claim', { pin: PIN, name: '店主甲' });
        assert.equal(claimed.ok, true, claimed.message);
        const table = await app.call(dinerA, 'bill.view', { tableCode: code });
        const args = { tableCode: code, openToken: table.data.openToken, persons: 2, pots: [POT] };
        enabled = true;
        const results = await Promise.all([
            app.call(dinerA, 'bill.open', { ...args, requestId: 'racing-open' }),
            app.call(owner, 'merchant.disableTable', { id: 'table_' + code }),
        ]);
        enabled = false;
        assert.equal(results.filter((result) => result.ok).length, 1);
        const [opened, paused] = results;
        const persisted = (await app.database.collection('tables').doc('table_' + code).get()).data;
        if (opened.ok) {
            assert.equal(persisted.enabled, true);
            const pointer = (await app.database.collection('dining_slots').doc(code).get()).data;
            assert.equal(pointer.billId, opened.data.bill._id);
            assert.match(paused.message, /结算或作废/);
        } else {
            assert.equal(persisted.enabled, false);
            const enabledAgain = await app.call(owner, 'merchant.saveTable', {
                table: { ...persisted, displayCode: code, enabled: true },
            });
            assert.equal(enabledAgain.ok, true, enabledAgain.message);
            const stale = await app.call(dinerA, 'bill.open', { ...args, requestId: 'after-reenable' });
            assert.equal(stale.ok, false);
            assert.match(stale.message, /重新扫描/);
        }
    } finally {
        if (priorPin === undefined) delete process.env.ADMIN_PIN;
        else process.env.ADMIN_PIN = priorPin;
    }
}

for (const transport of ['native', 'HTTPS']) {
    const useHttps = transport === 'HTTPS';
    test(transport + ' ordering workflow avoids overlapping operations within each transaction',
        (testContext) => exerciseOrderingWorkflow(testContext, useHttps));
    test(transport + ' open and disable conflict under write-only conflict detection', { timeout: 2000 },
        (testContext) => exerciseTableConflict(testContext, useHttps));
}
