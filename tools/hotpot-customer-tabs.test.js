const assert = require('node:assert/strict');
const test = require('node:test');
const store = require('../miniprogram/utils/store');
const submission = require('../miniprogram/utils/submission-recovery');

const shop = { code: 'T06', name: '六号桌' };
const bound = { tableCode: shop.code, billId: 'bill_111111111111111111111111' };
const older = { tableCode: 'T04', billId: 'bill_222222222222222222222222' };

function capture(t, name, wx) {
    const utilities = require.resolve('../miniprogram/utils/customer-bill');
    const pagePath = require.resolve('../miniprogram/pages/' + name + '/' + name);
    const original = { wx: global.wx, Page: global.Page, getApp: global.getApp };
    delete require.cache[utilities];
    delete require.cache[pagePath];
    global.wx = wx;
    global.getApp = () => ({ ready: async () => {} });
    let page;
    global.Page = definition => {
        page = {
            ...definition,
            data: structuredClone(definition.data),
            setData(data) { Object.assign(this.data, data); },
        };
    };
    require(pagePath);
    const customer = require(utilities);
    t.after(() => {
        if (page.onUnload) page.onUnload();
        delete require.cache[pagePath];
        delete require.cache[utilities];
        Object.assign(global, original);
    });
    return { customer, page };
}

test('home opens the camera without a table and preserves the validated scan route', (t) => {
    const opened = [];
    const { page, customer } = capture(t, 'home', {
        navigateTo({ url }) { opened.push(url); },
        scanCode({ onlyFromCamera, success }) {
            assert.equal(onlyFromCamera, true);
            success({ path: 'pages/index/index?scene=table%3DT06' });
        },
    });
    const reads = t.mock.method(customer, 'routeContext', () => ({ tableCode: '', billId: '' }));
    const goMenu = t.mock.method(customer, 'openMenu', () => {});
    page.goOrder();
    assert.deepEqual(opened, ['/pages/index/index?table=T06']);
    assert.equal(goMenu.mock.callCount(), 0);
    reads.mock.mockImplementation(() => bound);
    page.goOrder();
    assert.equal(opened.length, 1);
    assert.equal(goMenu.mock.callCount(), 1);
});

test('order entry retains its table snapshot on return and forwards the recommended dish', (t) => {
    const urls = [];
    const { page, customer } = capture(t, 'order-entry', {
        getStorageSync: () => bound,
        navigateTo({ url, success }) { urls.push(url); success(); },
        switchTab() {},
    });
    const start = t.mock.fn();
    const connect = t.mock.method(customer, 'connect', () => ({ start, stop() {}, destroy() {} }));
    customer.openMenu({ id: 'dish_tripe', name: '鲜毛肚' });
    page.onShow();
    assert.equal(page.data.recommendedDish, '鲜毛肚');
    page.onBillView({ table: shop, bill: { _id: bound.billId, persons: 4, status: 'open' } });
    page.startOrder();
    assert.equal(urls[0], '/pages/index/index?table=T06&billId=' + bound.billId + '&dish=dish_tripe');
    page.onHide();
    page.onShow();
    assert.equal(page.data.recommendedDish, '');
    assert.equal(page.data.view, 'open');
    assert.equal(page.data.persons, 4);
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 2);
});

test('orders refresh preserves a closed snapshot and returns to the current table when revisiting the tab', async (t) => {
    const scroll = [];
    const { page, customer } = capture(t, 'orders', {
        getStorageSync: () => bound,
        pageScrollTo({ scrollTop }) { scroll.push(scrollTop); },
        switchTab() {},
    });
    let release;
    const response = {
        table: { code: older.tableCode, name: '四号桌' },
        bill: { _id: older.billId, status: 'settled', total: 5000, received: 5000, revision: 1 },
    };
    let hold = null;
    t.mock.method(store, 'service', (action, payload) => {
        assert.equal(action, 'bill.view');
        if (payload.billId === older.billId) return hold || { data: response };
        assert.equal(payload.billId, bound.billId);
        return { data: { table: shop, bill: { _id: bound.billId, status: 'open', revision: 2, total: 1200 } } };
    });
    customer.openOrders(older.tableCode, older.billId);
    page.onShow();
    await page.refreshOrders();
    assert.equal(page.data.billId, older.billId);
    assert.equal(page.data.receivedText, '¥50.00');
    assert.ok(page.data.showCurrentOrder);
    assert.equal(customer.routeContext({}, false).billId, bound.billId);
    assert.deepEqual(scroll, [0]);

    hold = new Promise(resolve => { release = resolve; });
    const reload = page.refreshOrders();
    assert.equal(page.refreshOrders(), reload);
    assert.equal(page.data.receivedText, '¥50.00');
    assert.ok(page.data.refreshing);
    release({ data: response });
    await reload;
    assert.equal(page.data.refreshing, false);

    page.goCurrentOrder();
    await page.refreshOrders();
    assert.equal(page.data.billId, bound.billId);
    assert.equal(page.data.showCurrentOrder, false);

    customer.openOrders(older.tableCode, older.billId);
    page.onShow();
    await page.refreshOrders();
    assert.equal(page.data.billId, older.billId);
    page.onHide();
    page.onShow();
    await page.refreshOrders();
    assert.equal(page.data.billId, bound.billId);
    assert.equal(page.data.showCurrentOrder, false);
});

test('orders can reopen the original submission recovery after that bill settles', async (t) => {
    const navigation = [];
    const { page, customer } = capture(t, 'orders', {
        getStorageSync: key => key === 'hotpot_active_bill' ? bound : undefined,
        navigateTo({ url }) { navigation.push(url); },
        switchTab() {},
        pageScrollTo() {},
    });
    const attempt = { ...older, requestId: 'request_before_settlement', cartRevision: 7 };
    submission.save(attempt);
    t.after(() => submission.clear(attempt));
    t.mock.method(store, 'service', async (action, payload) => {
        assert.equal(action, 'bill.view');
        const isOld = payload.billId === older.billId;
        return { data: {
            table: { ...shop, code: payload.tableCode },
            bill: { _id: payload.billId, status: isOld ? 'settled' : 'open', revision: 8 },
        } };
    });
    customer.openOrders(older.tableCode, older.billId);
    page.onShow();
    await page.refreshOrders();
    assert.equal(page.data.open, false);
    assert.equal(page.data.pendingSubmission, true);
    page.recoverSubmission();
    assert.deepEqual(navigation, ['/pages/cart/cart?table=T04&billId=' + older.billId]);
    assert.deepEqual(submission.get(older.billId), attempt);
    page.onHide();
    page.onShow();
    assert.equal(page.data.billId, older.billId);
    assert.equal(page.data.pendingSubmission, true);
    submission.clear(attempt);
    assert.equal(page.data.pendingSubmission, false);
    page.onTabItemTap();
    await page.refreshOrders();
    assert.equal(page.data.billId, bound.billId);
    assert.equal(page.data.pendingSubmission, false);
});

test('orders shows and updates the confirmed batch receipt for that visit only', async (t) => {
    const { page, customer } = capture(t, 'orders', {
        getStorageSync: () => bound,
        switchTab() {},
        pageScrollTo() {},
    });
    const batchId = 'sent-batch';
    let status = 'pending';
    let revision = 0;
    t.mock.method(store, 'service', (action, payload) => {
        assert.equal(action, 'bill.view');
        return { data: { table: shop, bill: {
            _id: payload.billId, status: 'open', revision: ++revision,
            batches: [{ _id: batchId, kind: 'customer', status }],
        } } };
    });

    customer.openOrders(bound.tableCode, bound.billId, undefined, batchId);
    page.onShow();
    await page.refreshOrders();
    assert.equal(page.data.submissionNotice, '已提交，等待店员接单');

    status = 'accepted';
    await page.refreshOrders();
    assert.equal(page.data.submissionNotice, '本次菜品已接单');

    page.onHide();
    page.onShow();
    await page.refreshOrders();
    assert.equal(page.data.submissionNotice, '');
});
