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
    const openedOrders = [];
    const navigationFailures = [];
    const modalRequests = [];
    const storage = new Map();
    const runPage = global.Page;
    const previousWx = global.wx;
    const pagePath = require.resolve('../miniprogram/pages/cart/cart');
    const recoveryPath = require.resolve('../miniprogram/utils/submission-recovery');
    delete require.cache[pagePath];
    delete require.cache[recoveryPath];
    t.after(() => {
        global.wx = previousWx;
        delete require.cache[pagePath];
        delete require.cache[recoveryPath];
    });
    global.wx = {
        showToast: (toast) => toasts.push(toast.title),
        showModal: (modal) => modalRequests.push(modal),
        getStorageSync: (key) => storage.get(key),
        setStorageSync: (key, value) => storage.set(key, value),
        removeStorageSync: (key) => storage.delete(key),
    };
    t.mock.method(customer, 'routeContext', () => ({ tableCode: table.code, billId }));
    t.mock.method(customer, 'openOrders', (tableCode, id, onFailure) => {
        openedOrders.push([tableCode, id]);
        navigationFailures.push(onFailure);
    });
    t.mock.method(store, 'listDishes', () => ({ data: [{ _id: tofu.dishId }, { _id: greens.dishId }], error: null }));
    let definition;
    global.Page = (spec) => { definition = spec; };
    try { require(pagePath); } finally { global.Page = runPage; }
    function reopen() {
        const page = { ...definition, data: structuredClone(definition.data), setData(patch) { Object.assign(this.data, patch); } };
        page.onLoad({});
        return page;
    }
    return { page: reopen(), toasts, openedOrders, navigationFailures, modalRequests, storage, reopen };
}

function setup(t) {
    const requests = [];
    const refresh = deferred();
    const connection = {
        start() {},
        refresh: t.mock.fn(() => refresh.promise),
        write(action, payload, options) {
            const response = deferred();
            requests.push({ action, payload, options, ...response });
            return response.promise;
        },
        destroy() {},
    };
    t.mock.method(customer, 'connect', () => connection);
    const mounted = mountCart(t);
    const { page } = mounted;
    function view(cart = [tofu, greens], revision = 1, review, edit) {
        const bill = {
            _id: billId, status: 'open', cartRevision: revision, cart, persons: 2,
            total: 5300, fees: [{ name: '餐具', price: 100, qty: 2 }], pots: [{ name: '锅底', price: 2500, qty: 1 }],
        };
        const data = { table, bill, review };
        page.onBillView(data, edit ? { isMutation: true, action: edit.action, payload: edit.payload } : { isMutation: review !== undefined });
        return data;
    }
    view();
    return { ...mounted, requests, connection, refresh, view };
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
    requests[0].resolve({ data: view([{ ...tofu, qty: 3 }, greens], 2, undefined, requests[0]), error: null });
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
    requests[2].resolve({ data: view([{ ...tofu, qty: 3 }], 3, undefined, requests[2]), error: null });
    await third;
    assert.deepEqual(page.data.pendingLines, { [tofu.key]: 1 });
    requests[3].resolve({ data: view([{ ...tofu, qty: 4 }], 4, undefined, requests[3]), error: null });
    await fourth;
    assert.deepEqual(page.data.pendingLines, {});
    assert.equal(page.data.updating, 0);
    assert.equal(page.data.reviewRequired, false);
});

test('lost submit receipts can be recovered after reopening without inferring success from an empty cart', async (t) => {
    const previousApp = global.getApp;
    global.getApp = () => ({ ready: async () => undefined });
    t.after(() => { global.getApp = previousApp; });
    // Inspect the automatic and manual read path without waiting for the real poll timer.
    t.mock.method(global, 'setTimeout', () => 1);
    t.mock.method(global, 'clearTimeout', () => {});
    const requests = [];
    const bill = { _id: billId, status: 'open', cartRevision: 1, revision: 1, cart: [tofu] };
    const sentBill = { ...bill, status: 'settled', cartRevision: 2, revision: 2, cart: [] };
    let currentBill = bill;
    let sendCalls = 0;
    t.mock.method(store, 'service', (action, payload) => {
        requests.push({ action, payload });
        if (action === 'bill.send') {
            sendCalls += 1;
            currentBill = sentBill;
            if (sendCalls <= 2) return { error: { code: 'NETWORK', message: '连接超时' } };
            return { data: { table, bill: currentBill, batchId: 'confirmed-batch' }, error: null };
        }
        return { data: { table, bill: currentBill }, error: null };
    });
    const { page, toasts, openedOrders, reopen, storage } = mountCart(t);
    page.onShow();
    await page._conn.refresh();
    await page.send();
    assert.equal(page.data.connectionError, '连接超时');
    assert.deepEqual(toasts, []);
    assert.equal(requests[1].payload.requestId, requests[2].payload.requestId);
    assert.equal(page.data.sendUncertain, true);
    assert.equal(storage.get('hotpot_pending_send_' + billId).requestId, requests[1].payload.requestId);
    page.onUnload();
    const reopened = reopen();
    reopened.onShow();
    await reopened._conn.refresh();
    assert.equal(reopened.data.cartCount, 0);
    assert.equal(reopened.data.open, false);
    assert.equal(reopened.data.sendUncertain, true);
    assert.deepEqual(openedOrders, []);
    await reopened.send();
    assert.deepEqual(requests.map(({ action }) => action), ['bill.view', 'bill.send', 'bill.send', 'bill.view', 'bill.send']);
    assert.deepEqual(requests[4].payload, requests[1].payload);
    assert.equal(reopened.data.sendUncertain, false);
    assert.equal(reopened.data.sendConfirmed, false);
    assert.equal(storage.has('hotpot_pending_send_' + billId), false);
    assert.deepEqual(openedOrders, [[table.code, billId]]);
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

test('send requires the reviewed revision before opening the Orders tab', async (t) => {
    const { page, requests, toasts, openedOrders, modalRequests, view } = setup(t);
    const failed = page.send();
    assert.equal(page.data.sending, true);
    await page.send();
    assert.equal(requests.length, 1);
    requests[0].resolve({ error: { code: 'BUSINESS_ERROR', message: '发菜暂时中断' } });
    await failed;
    assert.equal(page.data.actionError, '发菜暂时中断');
    assert.equal(page.data.connectionError, '');
    assert.equal(page.data.sending, false);
    assert.deepEqual(toasts, []);
    assert.deepEqual(openedOrders, []);
    const review = page.send();
    requests[1].resolve({ data: view([{ ...tofu, price: 600 }], 2, '菜品金额已更新'), error: null });
    await review;
    assert.equal(page.data.review, '菜品金额已更新');
    assert.equal(page.data.cart[0].previousPriceText, '¥5.00');
    assert.deepEqual(openedOrders, []);
    assert.deepEqual(toasts, []);
    const sent = page.send();
    assert.equal(requests.length, 2);
    modalRequests[0].success({ confirm: true });
    await Promise.resolve();
    assert.equal(requests[2].payload.cartRevision, 2);
    assert.notEqual(requests[2].payload.requestId, requests[1].payload.requestId);
    requests[2].resolve({ data: { ...view([], 3, undefined, requests[2]), batchId: 'sent-test' }, error: null });
    await sent;
    assert.equal(page.data.review, '');
    assert.equal(page.data.actionError, '');
    assert.equal(page.data.sending, false);
    assert.deepEqual(toasts, []);
    assert.deepEqual(openedOrders, [[table.code, billId]]);
});

test('confirmation subtotal and amount detail only include this submission', (t) => {
    const { page, view } = setup(t);
    assert.equal(page.data.cartTotalText, '¥16.00');
    page.openAmounts();
    assert.equal(page.data.showAmounts, true);
    assert.deepEqual(page.data.cart.map((item) => item.subtotalText), ['¥10.00', '¥6.00']);
    page.closeAmounts();
    assert.equal(page.data.showAmounts, false);
    view([]);
    page.openAmounts();
    assert.equal(page.data.showAmounts, false);
});

test('known sold-out items are excluded from the total and block send until removed', async (t) => {
    const previousApp = global.getApp;
    global.getApp = () => ({ ready: async () => undefined });
    t.after(() => { global.getApp = previousApp; });
    const { page, view, requests, openedOrders } = setup(t);
    store.listDishes.mock.mockImplementation(() => ({ data: [{ _id: tofu.dishId }, { _id: greens.dishId, soldOut: true }], error: null }));
    await page.loadAvailability();
    assert.equal(page.data.cartTotalText, '¥10.00');
    assert.equal(page.data.hasUnavailable, true);
    assert.equal(page.data.availableQuantity, tofu.qty);
    await page.send();
    await page.changeCart(step(greens.key, -1));
    assert.equal(requests.length, 0);
    const remove = page.changeCart({ currentTarget: { dataset: { key: greens.key, remove: true } } });
    assert.equal(requests[0].payload.remove, true);
    requests[0].resolve({ data: view([tofu], 2, undefined, requests[0]) });
    await remove;
    assert.equal(page.data.hasUnavailable, false);
    const send = page.send();
    requests[1].resolve({ data: { ...view([], 3, undefined, requests[1]), batchId: 'sent-test' } });
    await send;
    assert.deepEqual(openedOrders, [[table.code, billId]]);
});

test('shared edits require explicit confirmation and a newer cart invalidates an open prompt', async (t) => {
    const { page, requests, view, modalRequests } = setup(t);
    page.openAmounts();
    view([{ ...tofu, qty: 3 }, greens], 2);
    assert.equal(page.data.showAmounts, false);
    assert.equal(page.data.reviewRequired, true);
    assert.deepEqual(page.data.reviewChanges, [{ key: tofu.key, name: tofu.name, detail: '2 → 3 份' }]);
    const first = page.send();
    assert.equal(requests.length, 0);
    view([{ ...tofu, qty: 3 }, { ...greens, qty: 2 }], 3);
    modalRequests[0].success({ confirm: true });
    await first;
    assert.equal(requests.length, 0);
    const cancelled = page.send();
    modalRequests[1].success({ confirm: false });
    await cancelled;
    assert.equal(requests.length, 0);
    const approved = page.send();
    modalRequests[2].success({ confirm: true });
    await Promise.resolve();
    assert.equal(requests[0].payload.cartRevision, 3);
    requests[0].resolve({ data: { ...view([], 4, undefined, requests[0]), batchId: 'sent-test' } });
    await approved;
});

test('a local edit response still highlights a different line concurrently edited by a table mate', async (t) => {
    const { page, requests, view } = setup(t);
    const edit = page.changeCart(step(tofu.key, 1));
    requests[0].resolve({ data: view([{ ...tofu, qty: 3 }, { ...greens, qty: 2 }], 3, undefined, requests[0]) });
    await edit;
    assert.equal(page.data.reviewRequired, true);
    assert.deepEqual(page.data.reviewChanges, [{ key: greens.key, name: greens.name, detail: '1 → 2 份' }]);
});

test('refreshing availability clears the stale sold-out block and restores available quantity', async (t) => {
    const previousApp = global.getApp;
    global.getApp = () => ({ ready: async () => undefined });
    t.after(() => { global.getApp = previousApp; });
    const { page } = setup(t);
    let soldOut = true;
    store.listDishes.mock.mockImplementation(() => ({ data: [{ _id: tofu.dishId }, { _id: greens.dishId, soldOut }], error: null }));
    await page.loadAvailability();
    assert.equal(page.data.availableQuantity, 2);
    soldOut = false;
    await page.refreshAvailability();
    assert.deepEqual(store.listDishes.mock.calls.at(-1).arguments, [{ force: true }]);
    assert.equal(page.data.hasUnavailable, false);
    assert.equal(page.data.availableQuantity, 3);
    assert.equal(page.data.cartTotalText, '¥16.00');
});

test('a success response without a receipt leaves submission unresolved', async (t) => {
    const { page, requests, view, openedOrders } = setup(t);
    const sending = page.send();
    requests[0].resolve({ data: view([], 2, undefined, requests[0]) });
    await sending;
    assert.equal(page.data.sendUncertain, true);
    assert.equal(page.data.sendConfirmed, false);
    assert.deepEqual(openedOrders, []);
});

test('a server error after send keeps the original request and menu photos refresh to resolved URLs', async (t) => {
    const previousApp = global.getApp;
    global.getApp = () => ({ ready: async () => undefined });
    t.after(() => { global.getApp = previousApp; });
    const { page, requests, view, storage } = setup(t);
    const imageUrl = 'https://images.example.test/dish-tofu.png';
    store.listDishes.mock.mockImplementation(() => ({ data: [{ _id: tofu.dishId, imageUrl }, { _id: greens.dishId }], error: null }));
    await page.loadAvailability();
    assert.equal(page.data.cart[0].displayImage, imageUrl);
    const first = page.send();
    requests[0].resolve({ error: { code: 'SERVER', message: '云端处理失败，请稍后重试' } });
    await first;
    assert.equal(page.data.sendUncertain, true);
    assert.equal(storage.get('hotpot_pending_send_' + billId).requestId, requests[0].payload.requestId);
    const retry = page.send();
    assert.deepEqual(requests[1].payload, requests[0].payload);
    requests[1].resolve({ data: { ...view([], 2, undefined, requests[1]), batchId: 'sent-after-server-error' } });
    await retry;
    assert.equal(page.data.sendUncertain, false);
});

test('a dish removed from the public menu becomes unavailable before sending', async (t) => {
    const previousApp = global.getApp;
    global.getApp = () => ({ ready: async () => undefined });
    t.after(() => { global.getApp = previousApp; });
    const { page, requests } = setup(t);
    store.listDishes.mock.mockImplementation(() => ({ data: [{ _id: tofu.dishId }], error: null }));
    await page.loadAvailability();
    assert.equal(page.data.cart.find((line) => line.key === greens.key).availabilityText, '停售');
    assert.equal(page.data.cartTotalText, '¥10.00');
    await page.send();
    assert.equal(requests.length, 0);
});

test('failed navigation after a confirmed receipt offers Orders and does not resend', async (t) => {
    const { page, requests, view, openedOrders, navigationFailures } = setup(t);
    const sending = page.send();
    requests[0].resolve({ data: { ...view([], 2, undefined, requests[0]), batchId: 'sent-test' } });
    await sending;
    assert.equal(page.data.sendConfirmed, false);
    navigationFailures[0]();
    assert.equal(page.data.sendConfirmed, true);
    page.goOrders();
    await page.send();
    assert.equal(requests.length, 1);
    assert.deepEqual(openedOrders, [[table.code, billId], [table.code, billId]]);
});
