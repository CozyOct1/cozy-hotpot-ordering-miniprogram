const assert = require('node:assert/strict');
const test = require('node:test');
const customer = require('../miniprogram/utils/customer-bill');
const store = require('../miniprogram/utils/store');

const table = { code: 'TEST02', name: '测试桌' };
const billId = 'bill_0123456789abcdef01234567';
const tofu = { _id: 'line-tofu', key: 'dish-tofu', dishId: 'dish-tofu', name: '冻豆腐', qty: 2, price: 500 };
const greens = { _id: 'line-greens', key: 'dish-greens', dishId: 'dish-greens', name: '青菜', qty: 1, price: 600 };

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

function mountCart(t) {
    const toasts = [];
    const runPage = global.Page;
    const previousWx = global.wx;
    const pagePath = require.resolve('../miniprogram/pages/cart/cart');
    delete require.cache[pagePath];
    t.after(() => {
        global.wx = previousWx;
        delete require.cache[pagePath];
    });
    global.wx = { showToast: (toast) => toasts.push(toast.title) };
    t.mock.method(customer, 'routeContext', () => ({ tableCode: table.code, billId }));
    let page;
    global.Page = (spec) => {
        page = { ...spec, data: structuredClone(spec.data), setData(patch) { Object.assign(this.data, patch); } };
    };
    try { require(pagePath); } finally { global.Page = runPage; }
    page.onLoad({});
    return { page, toasts };
}

function setup(t) {
    const requests = [];
    const refresh = deferred();
    const connection = {
        start() {},
        refresh: t.mock.fn(() => refresh.promise),
        write(action, payload) {
            const response = deferred();
            requests.push({ action, payload, ...response });
            return response.promise;
        },
        destroy() {},
    };
    t.mock.method(customer, 'connect', () => connection);
    const { page, toasts } = mountCart(t);
    function view(cart = [tofu, greens], revision = 1, review) {
        const bill = { _id: billId, status: 'open', cartRevision: revision, cart, persons: 2 };
        const data = { table, bill, review };
        page.onBillView(data, { isMutation: review !== undefined });
        return data;
    }
    view();
    return { page, requests, toasts, connection, refresh, view };
}

function step(key, delta) {
    return { currentTarget: { dataset: { key, delta } } };
}

test('cart retains each row’s pending updates and holds send until every edit completes', async (t) => {
    const { page, requests, view } = setup(t);
    const first = page.changeCart(step(tofu.key, 1));
    const second = page.changeCart(step(tofu.key, 1));
    const third = page.changeCart(step(greens.key, -1));
    const fourth = page.changeCart(step(tofu.key, 1));
    const excess = page.changeCart(step(tofu.key, 1));
    assert.equal(requests.length, 4);
    await excess;
    assert.deepEqual(page.data.pendingLines, { [tofu.key]: 3, [greens.key]: 1 });
    assert.equal(page.data.updating, 4);
    assert.equal(page.data.queueFull, true);
    await page.send();
    assert.deepEqual(requests.map(({ action, payload }) => [action, payload.item.key, payload.delta]), [
        ['bill.cart', tofu.key, 1], ['bill.cart', tofu.key, 1], ['bill.cart', greens.key, -1], ['bill.cart', tofu.key, 1],
    ]);
    requests[0].resolve({ data: view([{ ...tofu, qty: 3 }, greens], 2), error: null });
    await first;
    assert.deepEqual(page.data.pendingLines, { [tofu.key]: 2, [greens.key]: 1 });
    assert.equal(page.data.updating, 3);
    assert.equal(page.data.queueFull, false);
    assert.equal(page.data.cart[0].qty, 3);
    requests[1].resolve({ error: { message: '操作暂时未成功' } });
    await second;
    assert.deepEqual(page.data.pendingLines, { [tofu.key]: 1, [greens.key]: 1 });
    assert.equal(page.data.actionError, '操作暂时未成功');
    assert.equal(page.data.connectionError, '');
    requests[2].resolve({ data: view([{ ...tofu, qty: 3 }], 3), error: null });
    await third;
    assert.deepEqual(page.data.pendingLines, { [tofu.key]: 1 });
    requests[3].resolve({ data: view([{ ...tofu, qty: 4 }], 4), error: null });
    await fourth;
    assert.deepEqual(page.data.pendingLines, {});
    assert.equal(page.data.updating, 0);
});

test('network failure while sending unlocks the paused cart when an unchanged bill sync succeeds', async (t) => {
    const previousApp = global.getApp;
    global.getApp = () => ({ ready: async () => undefined });
    t.after(() => { global.getApp = previousApp; });
    // Inspect the automatic and manual read path without waiting for the real poll timer.
    t.mock.method(global, 'setTimeout', () => 1);
    t.mock.method(global, 'clearTimeout', () => {});
    const requests = [];
    const bill = { _id: billId, status: 'open', cartRevision: 1, revision: 1, cart: [tofu] };
    t.mock.method(store, 'service', (action, payload) => {
        requests.push({ action, payload });
        if (action === 'bill.send') return { error: { code: 'NETWORK', message: '连接超时' } };
        return { data: { table, bill }, error: null };
    });
    const { page, toasts } = mountCart(t);
    page.onShow();
    await page._conn.refresh();
    await page.send();
    assert.equal(page.data.connectionError, '连接超时');
    assert.deepEqual(toasts, []);
    assert.equal(requests[1].payload.requestId, requests[2].payload.requestId);
    await page.retry();
    assert.equal(page.data.connectionError, '');
    assert.equal(page.data.actionError, '连接超时');
    assert.equal(page.data.cartCount, 2);
    assert.equal(page.data.sent, false);
    assert.deepEqual(requests.map(({ action }) => action), ['bill.view', 'bill.send', 'bill.send', 'bill.view']);
});

test('a paused cart blocks writes, retains the last quantities and coalesces retries', async (t) => {
    const { page, requests, connection, refresh, view } = setup(t);
    page.onBillError('桌账同步暂停', { code: 'NETWORK' });
    assert.equal(page.data.cart[0].qty, 2);
    assert.equal(page.data.actionError, '');
    const sending = page.send();
    const changing = page.changeCart(step(tofu.key, 1));
    assert.equal(requests.length, 0);
    await Promise.all([sending, changing]);
    const retry = page.retry();
    await page.retry();
    assert.equal(connection.refresh.mock.callCount(), 1);
    assert.equal(page.data.retrying, true);
    view([{ ...tofu, qty: 3 }], 2);
    refresh.resolve();
    await retry;
    assert.equal(page.data.retrying, false);
    assert.equal(page.data.connectionError, '');
    assert.equal(page.data.cart[0].qty, 3);
});

test('send requires the latest reviewed cart before showing a successful delivery', async (t) => {
    const { page, requests, toasts, view } = setup(t);
    const failed = page.send();
    assert.equal(page.data.sending, true);
    await page.send();
    assert.equal(requests.length, 1);
    requests[0].resolve({ error: { message: '发菜暂时中断' } });
    await failed;
    assert.equal(page.data.actionError, '发菜暂时中断');
    assert.equal(page.data.connectionError, '');
    assert.equal(page.data.sending, false);
    assert.deepEqual(toasts, []);
    const review = page.send();
    requests[1].resolve({ data: view([{ ...tofu, price: 600 }], 2, '菜品金额已更新'), error: null });
    await review;
    assert.equal(page.data.review, '菜品金额已更新');
    assert.equal(page.data.sent, false);
    assert.deepEqual(toasts, []);
    const sent = page.send();
    assert.deepEqual(requests[2].payload, { cartRevision: 2 });
    requests[2].resolve({ data: view([], 3), error: null });
    await sent;
    assert.equal(page.data.review, '');
    assert.equal(page.data.actionError, '');
    assert.equal(page.data.sending, false);
    assert.equal(page.data.sent, true);
    assert.deepEqual(toasts, ['菜品已发送']);
});
