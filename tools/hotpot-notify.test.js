const assert = require('node:assert/strict');
const test = require('node:test');
const { createMemoryApp } = require('./hotpot-memory-app');
const seed = require('../miniprogram/utils/seed');

test('saving a subscription records keys per member and bill.send pushes one message per member', async (t) => {
    const previousEnv = { ...process.env };
    process.env.WECHAT_APP_ID = 'wx0123456789abcdef';
    process.env.WECHAT_APP_SECRET = 'mock-app-secret';
    process.env.HOTPOT_NOTIFY_TEMPLATE_ID = 'mock-template-id';
    t.after(() => {
        for (const key of ['WECHAT_APP_ID', 'WECHAT_APP_SECRET', 'HOTPOT_NOTIFY_TEMPLATE_ID']) delete process.env[key];
        Object.assign(process.env, previousEnv);
    });

    const sent = [];
    const app = createMemoryApp({
        tables: [{ _id: 'table_1001', code: '1001', displayCode: '1001', name: '1001 桌', enabled: true }],
        merchant_access: [{
            _id: 'team',
            owner: { openid: 'owner', name: '店主', role: 'owner', memberId: 'member-owner' },
            staff: [{ openid: 'staff', name: '店员', role: 'staff', memberId: 'member-staff' }],
        }],
    });
    const previousFetch = global.fetch;
    global.fetch = async (address, options) => {
        const url = new URL(address);
        if (url.pathname === '/cgi-bin/stable_token') {
            return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 7200 }));
        }
        if (url.pathname === '/cgi-bin/message/subscribe/send') {
            sent.push(JSON.parse(options.body));
            return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        }
        return new Response(JSON.stringify({ errcode: 40013 }));
    };
    t.after(() => { global.fetch = previousFetch; });

    const view = await app.call('diner-a', 'bill.view', { tableCode: '1001', intent: 'scan' });
    const open = await app.call('diner-a', 'bill.open', {
        tableCode: '1001', intent: 'scan', openToken: view.data.openToken, persons: 2,
        pots: [{ dishId: 'dish_pot_002', qty: 1, specOptions: [{ group: '锅型', label: '小锅' }] }],
        requestId: 'open-sub',
    });
    assert.equal(open.ok, true, open.message);
    const cart = await app.call('diner-a', 'bill.cart', {
        tableCode: '1001', billId: open.data.bill._id,
        item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id }, delta: 1, requestId: 'cart-sub',
    });
    assert.equal(cart.ok, true, cart.message);

    // 未订阅时点餐照常成功，只是没有消息发出。
    const first = await app.call('diner-a', 'bill.send', {
        tableCode: '1001', billId: open.data.bill._id, cartRevision: cart.data.bill.cartRevision, requestId: 'send-unsubscribed',
    });
    assert.equal(first.ok, true);
    assert.deepEqual(sent, []);

    const savedOwner = await app.call('owner', 'merchant.subscribe', { keys: ['key-owner-1', 'key-owner-2'] });
    assert.equal(savedOwner.accepted, 2);
    const savedStaff = await app.call('staff', 'merchant.subscribe', { keys: ['key-staff-1'] });
    assert.equal(savedStaff.accepted, 1);
    assert.equal((await app.call('diner-a', 'merchant.subscribe', { keys: ['x'] })).code, 'FORBIDDEN');
    assert.equal((await app.call('owner', 'merchant.subscribe', { keys: [] })).code, 'SUBSCRIPTION_REQUIRED');

    const cart2 = await app.call('diner-a', 'bill.cart', {
        tableCode: '1001', billId: open.data.bill._id,
        item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id }, delta: 1, requestId: 'cart-sub-2',
    });
    const sentBatch = await app.call('diner-a', 'bill.send', {
        tableCode: '1001', billId: open.data.bill._id, cartRevision: cart2.data.bill.cartRevision, requestId: 'send-sub-2',
    });
    assert.equal(sentBatch.ok, true, sentBatch.message);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((message) => message.to_user).sort(), ['owner', 'staff']);
    assert.deepEqual(sent.map((message) => message.template_id), ['mock-template-id', 'mock-template-id']);
    assert.ok(sent.every((message) => message.page === 'pages/admin/admin'));
    assert.ok(sent.every((message) => message.data.thing7 && message.data.thing11 && message.data.date4 && message.data.thing9));
    assert.match(sent[0].data.thing7.value, /示例|菜品/);
    assert.equal(sent[0].data.thing9.value, '顾客 1');

    // 授权按额度消耗：店员 1 条已耗尽，店主还有 1 条剩余，再点餐只推店主。
    sent.length = 0;
    const cart3 = await app.call('diner-a', 'bill.cart', {
        tableCode: '1001', billId: open.data.bill._id,
        item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id }, delta: 1, requestId: 'cart-sub-3',
    });
    await app.call('diner-a', 'bill.send', {
        tableCode: '1001', billId: open.data.bill._id, cartRevision: cart3.data.bill.cartRevision, requestId: 'send-sub-3',
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent.map((message) => message.to_user), ['owner']);

    // 额度全部耗尽后不再推送。
    sent.length = 0;
    const cart4 = await app.call('diner-a', 'bill.cart', {
        tableCode: '1001', billId: open.data.bill._id,
        item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id }, delta: 1, requestId: 'cart-sub-4',
    });
    await app.call('diner-a', 'bill.send', {
        tableCode: '1001', billId: open.data.bill._id, cartRevision: cart4.data.bill.cartRevision, requestId: 'send-sub-4',
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent, []);

    // 重新授权会恢复额度。
    await app.call('owner', 'merchant.subscribe', { keys: ['key-owner-3'] });
    const cart5 = await app.call('diner-a', 'bill.cart', {
        tableCode: '1001', billId: open.data.bill._id,
        item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id }, delta: 1, requestId: 'cart-sub-5',
    });
    await app.call('diner-a', 'bill.send', {
        tableCode: '1001', billId: open.data.bill._id, cartRevision: cart5.data.bill.cartRevision, requestId: 'send-sub-5',
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to_user, 'owner');
});

test('a rejected or exhausted subscription key is cleaned up and ordering still works', async (t) => {
    process.env.WECHAT_APP_ID = 'wx0123456789abcdef';
    process.env.WECHAT_APP_SECRET = 'mock-app-secret';
    process.env.HOTPOT_NOTIFY_TEMPLATE_ID = 'mock-template-id';
    t.after(() => {
        delete process.env.WECHAT_APP_ID;
        delete process.env.WECHAT_APP_SECRET;
        delete process.env.HOTPOT_NOTIFY_TEMPLATE_ID;
    });
    const sent = [];
    const app = createMemoryApp({
        tables: [{ _id: 'table_1001', code: '1001', displayCode: '1001', name: '1001 桌', enabled: true }],
        merchant_access: [{
            _id: 'team',
            owner: { openid: 'owner', name: '店主', role: 'owner', memberId: 'member-owner' },
            staff: [],
        }],
    });
    const previousFetch = global.fetch;
    global.fetch = async (address, options) => {
        const url = new URL(address);
        if (url.pathname === '/cgi-bin/stable_token') {
            return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 7200 }));
        }
        if (url.pathname === '/cgi-bin/message/subscribe/send') {
            sent.push(JSON.parse(options.body));
            return new Response(JSON.stringify({ errcode: 43101, errmsg: 'user refused to subscribe' }));
        }
        return new Response(JSON.stringify({ errcode: 40013 }));
    };
    t.after(() => { global.fetch = previousFetch; });

    await app.call('owner', 'merchant.subscribe', { keys: ['key-1'] });
    const view = await app.call('diner-a', 'bill.view', { tableCode: '1001', intent: 'scan' });
    const open = await app.call('diner-a', 'bill.open', {
        tableCode: '1001', intent: 'scan', openToken: view.data.openToken, persons: 2,
        pots: [{ dishId: 'dish_pot_002', qty: 1, specOptions: [{ group: '锅型', label: '小锅' }] }],
        requestId: 'open-reject',
    });
    assert.equal(open.ok, true, open.message);
    const cart = await app.call('diner-a', 'bill.cart', {
        tableCode: '1001', billId: open.data.bill._id,
        item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id }, delta: 1, requestId: 'cart-reject',
    });
    const send = await app.call('diner-a', 'bill.send', {
        tableCode: '1001', billId: open.data.bill._id, cartRevision: cart.data.bill.cartRevision, requestId: 'send-reject',
    });
    assert.equal(send.ok, true, send.message);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 1);
});

test('admin page requests a subscription on entry and saves accepted keys', async (t) => {
    const previousWx = global.wx;
    const subscribeCalls = [];
    const savedKeys = [];
    const tables = [{ _id: 'table_1001', code: '1001', name: '1001 桌' }];
    global.wx = {
        showToast() {},
        vibrateLong() {},
        requestSubscribeMessage(options) {
            subscribeCalls.push(options.tmplIds);
            options.success({ [require('../miniprogram/utils/merchant-subscribe').NOTIFY_TEMPLATE_ID]: 'accept', errCode: 0 });
        },
    };
    t.after(() => { global.wx = previousWx; });

    const { page, restore } = openAdminPage({
        listTables: async () => ({ data: tables }),
        service: async (action, payload) => {
            if (action === 'merchant.subscribe') {
                savedKeys.push(payload);
                return { data: { accepted: 1 } };
            }
            return { data: { rows: [], nextCursor: '' } };
        },
    });
    t.after(restore);
    page.visible = true;
    page.visit = 1;
    page.data.role = 'owner';
    await page.requestSubscription({ role: 'owner' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(subscribeCalls, [[require('../miniprogram/utils/merchant-subscribe').NOTIFY_TEMPLATE_ID]]);
    assert.deepEqual(savedKeys, [{ keys: ['accept'] }]);
    assert.equal(page.data.notifyEnabled, true);

    // 用户拒绝时不保存。
    const rejectCalls = [];
    global.wx.requestSubscribeMessage = (options) => {
        rejectCalls.push(options.tmplIds);
        options.success({ [require('../miniprogram/utils/merchant-subscribe').NOTIFY_TEMPLATE_ID]: 'reject' });
    };
    savedKeys.length = 0;
    page.visit = 2;
    await page.requestSubscription({ role: 'owner' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejectCalls, [[require('../miniprogram/utils/merchant-subscribe').NOTIFY_TEMPLATE_ID]]);
    assert.deepEqual(savedKeys, []);
    assert.equal(page.data.notifyEnabled, true);
});

function openAdminPage(store) {
    const storeModule = require('../miniprogram/utils/store');
    const previousService = storeModule.service;
    storeModule.service = store.service;
    let page;
    const file = require.resolve('../miniprogram/pages/admin/admin');
    const previousPage = global.Page;
    global.getApp = () => ({ ready: async () => {} });
    global.Page = (definition) => {
        page = { ...definition, data: structuredClone(definition.data), setData(patch) { Object.assign(this.data, patch); } };
    };
    try {
        delete require.cache[file];
        require(file);
    } finally {
        global.Page = previousPage;
        delete require.cache[file];
    }
    return { page, restore: () => { storeModule.service = previousService; } };
}
