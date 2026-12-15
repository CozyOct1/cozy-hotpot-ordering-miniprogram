const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

function openPage(name, store, wx = {}) {
    let page;
    const file = path.join(__dirname, '../miniprogram/pages', name, name + '.js');
    runInNewContext(readFileSync(file, 'utf8'), {
        Page: (definition) => { page = definition; },
        getApp: () => ({ ready: async () => {} }),
        require: (specifier) => specifier.endsWith('/store') ? store : require(specifier.replace('../../utils/', '../miniprogram/utils/')),
        wx,
    }, { filename: file });
    page.setData = (patch) => Object.assign(page.data, patch);
    return page;
}

test('a custom item reopens with the original request after a lost response', async (t) => {
    const config = require('../miniprogram/utils/config');
    const originalRuntime = config.HTTP_API_URL;
    const originalWx = global.wx;
    const storage = new Map();
    config.HTTP_API_URL = 'http://127.0.0.1:1/hotpot';
    global.wx = {
        getStorageSync: (key) => storage.get(key),
        setStorageSync: (key, value) => storage.set(key, value),
        removeStorageSync: (key) => storage.delete(key),
    };
    t.after(() => {
        config.HTTP_API_URL = originalRuntime;
        global.wx = originalWx;
    });

    const bill = { _id: 'bill_abcdef0123456789abcdef01', status: 'open', revision: 4, total: 2700 };
    const identity = { role: 'staff', memberId: '0123456789abcdef01234567' };
    const sent = [];
    const store = {
        async service(action, request) {
            assert.equal(action, 'bill.addCustom');
            sent.push({ ...request });
            if (sent.length === 1) {
                assert.ok([...storage.values()].some((entry) => entry.request.requestId === request.requestId));
                return { error: { code: 'NETWORK' } };
            }
            return { data: { bill: { ...bill, total: 3350, revision: 5 } } };
        },
    };
    function openBill() {
        const page = openPage('admin-bill', store, { showToast() {} });
        page.billId = bill._id;
        page.identity = identity;
        page.visible = true;
        page.applyBill(bill);
        page.openCustomItem();
        return page;
    }
    const initial = openBill();
    initial.inputCustomName({ detail: { value: '自取可乐' } });
    initial.inputValue({ detail: { value: '6.50' } });
    await initial.confirmEditor();
    assert.equal(initial.data.customPending, true);
    initial.unloaded = true;

    const reopened = openBill();
    assert.equal(reopened.data.customName, '自取可乐');
    assert.equal(reopened.data.fieldValue, '6.50');
    await reopened.confirmEditor();
    assert.deepEqual(sent[1], sent[0]);
    assert.equal(reopened.data.bill.total, 3350);
    assert.equal(reopened.data.customPending, false);
    assert.equal(storage.size, 0);
});

test('history exports the applied query and cannot silently export a draft filter', async () => {
    const queries = [];
    const backedUp = [];
    const bill = { _id: 'bill-a', status: 'settled', total: 1900 };
    const page = openPage('admin-history', {
        async service(action, payload) {
            if (action === 'bill.detail') return { data: { bill } };
            queries.push(payload);
            return { data: { rows: [bill], nextCursor: '' } };
        },
    }, {
        env: { USER_DATA_PATH: '/fixture' },
        getFileSystemManager: () => ({ writeFileSync: (_path, data) => backedUp.push(JSON.parse(data)) }),
        shareFileMessage() {},
    });

    await page.query();
    page.changeFilter('statusIndex', 1);
    await page.exportBills();
    assert.equal(queries.length, 1);
    assert.equal(backedUp.length, 0);
    assert.match(page.data.error, /先查询/);

    await page.query();
    await page.exportBills();
    assert.equal(queries[2].status, 'settled');
    assert.equal(backedUp[0].filter.status, 'settled');
    assert.deepEqual(backedUp[0].bills, [bill]);
});

test('manual workbench refresh follows an in-flight poll with a fresh table read', async () => {
    let endPoll;
    let tableReads = 0;
    let billReads = 0;
    const emptyBills = { data: { rows: [], nextCursor: '' } };
    const page = openPage('admin', {
        listTables: async () => { tableReads += 1; return { data: [] }; },
        service() {
            billReads += 1;
            return billReads === 1 ? new Promise((resolve) => { endPoll = resolve; }) : Promise.resolve(emptyBills);
        },
    });
    page.visible = true;
    page.visit = 1;
    page.data.role = 'staff';
    const polling = page.refreshBills();
    const manual = page.retryBills();
    assert.equal(page.data.refreshingBills, true);
    assert.equal(billReads, 1);
    endPoll(emptyBills);
    await Promise.all([polling, manual]);
    assert.equal(tableReads, 2);
    assert.equal(billReads, 2);
    assert.equal(page.data.refreshingBills, false);
});

test('workbench orders pending, dining and empty tables while keeping test tables separate', async () => {
    const tables = ['1001', '1002', '1003', '1004', '1005', '1006'].map((code) => ({ _id: code, code }));
    const bills = [
        ['1006', 2], ['1004', 0], ['1002', 0], ['1003', 1], ['TEST02', 1],
    ].map(([tableCode, pendingCount]) => ({ _id: 'bill-' + tableCode, tableCode, pendingCount }));
    const page = openPage('admin', {
        listTables: async () => ({ data: tables }),
        service: async () => ({ data: { rows: bills } }),
    });
    page.visible = true;
    page.visit = 1;
    page.data.role = 'staff';
    await page.refreshBills(true);
    assert.deepEqual(Array.from(page.data.tables, (table) => table.code), ['1003', '1006', '1002', '1004', '1001', '1005']);
    assert.deepEqual(Array.from(page.data.testTables, (table) => table._id), ['TEST02']);
    assert.deepEqual(Array.from(page.data.pendingTables, (table) => table.code), ['1003', '1006']);
    assert.equal(page.data.waitingCount, 3);
    page.togglePendingTables();
    assert.equal(page.data.tableFilter, 'pending');
    page.togglePendingTables();
    assert.equal(page.data.tableFilter, 'all');
});

test('settlement requires a reason for a difference and omits the draft reason when amounts agree', () => {
    const requests = [];
    const page = openPage('admin-bill', {});
    page.data.bill = { status: 'open', revision: 3, total: 1000, pendingCount: 0, cartCount: 0 };
    page.mutate = (action, payload) => requests.push({ action, ...payload });
    const inputAmount = (value) => page.inputValue({ detail: { value } });

    page.openSettlement();
    assert.equal(page.data.showSettlementReason, false);
    inputAmount('9.50');
    assert.equal(page.data.showSettlementReason, true);
    assert.equal(page.data.differenceText, '少收 ¥0.50');
    page.confirmEditor();
    assert.match(page.data.editorError, /请填写原因/);
    assert.equal(requests.length, 0);

    page.inputReason({ detail: { value: '抹零' } });
    page.confirmEditor();
    assert.deepEqual(requests[0], { action: 'bill.settle', received: 950, discardCart: false, reason: '抹零' });

    inputAmount('10.00');
    assert.equal(page.data.showSettlementReason, false);
    page.confirmEditor();
    assert.deepEqual(requests[1], { action: 'bill.settle', received: 1000, discardCart: false });
});

test('removing the only pot is blocked locally even with an older multi-portion row', () => {
    const notices = [];
    const page = openPage('admin-bill', {}, { showToast: ({ title }) => notices.push(title) });
    page.data.bill = { status: 'open', pots: [{ _id: 'only-pot', qty: 2 }] };
    page.confirmMutation = () => assert.fail('The final pot must not be submitted for removal');
    page.removePot({ currentTarget: { dataset: { line: 'only-pot' } } });
    assert.match(notices[0], /至少一份锅底/);
});

test('merchant alerts baseline existing batches and detect new customer or opening pending batches', (t) => {
    const alerts = require('../miniprogram/utils/merchant-alerts');
    const previousWx = global.wx;
    const toasts = [];
    let vibrations = 0;
    global.wx = {
        showToast(options) { toasts.push(options.title); },
        vibrateLong() { vibrations += 1; },
    };
    t.after(() => { global.wx = previousWx; });
    const tracker = alerts.createTracker();
    const bill = (extra) => ({
        _id: 'bill_1', tableCode: '1001', tableLabel: '1001 桌',
        pendingCustomerBatchIds: [], pendingOpeningBatchIds: [], ...extra,
    });
    assert.deepEqual(alerts.trackBills(tracker, [bill({ pendingOpeningBatchIds: ['o1'] })]), []);
    const added = alerts.trackBills(tracker, [bill({ pendingOpeningBatchIds: ['o1'], pendingCustomerBatchIds: ['c1'] })]);
    assert.equal(added.length, 1);
    assert.equal(added[0].customerAdded, 1);
    assert.equal(added[0].openingAdded, 0);
    assert.equal(alerts.describeAlerts(added), '1001 桌 有新点餐或加菜');

    assert.deepEqual(alerts.trackBills(tracker, [bill({})]), []);
    const both = alerts.trackBills(tracker, [bill({ pendingCustomerBatchIds: ['c1'], pendingOpeningBatchIds: ['o1'] })]);
    assert.equal(both[0].customerAdded, 1);
    assert.equal(both[0].openingAdded, 1);
    assert.equal(alerts.describeAlerts(both), '1001 桌 已开桌并点了菜');

    const openingOnly = alerts.trackBills(tracker, [
        bill({ pendingCustomerBatchIds: ['c1'], pendingOpeningBatchIds: ['o1'] }),
        { _id: 'bill_2', tableCode: '1002', tableLabel: '1002 桌', pendingCustomerBatchIds: [], pendingOpeningBatchIds: ['o2'] },
    ]);
    assert.equal(alerts.describeAlerts(openingOnly), '1002 桌 已开桌，等待接单');
    const multiple = alerts.trackBills(tracker, [
        bill({ pendingCustomerBatchIds: ['c1', 'c2'], pendingOpeningBatchIds: ['o1'] }),
        { _id: 'bill_2', tableCode: '1002', tableLabel: '1002 桌', pendingCustomerBatchIds: ['c3'], pendingOpeningBatchIds: ['o2'] },
    ]);
    assert.equal(alerts.describeAlerts(multiple), '2 张桌有新点餐或加菜（1001 桌、1002 桌）');

    const fallback = alerts.createTracker();
    assert.deepEqual(alerts.trackBills(fallback, [{ _id: 'old', tableCode: '1003', pendingCount: 0 }]), []);
    const increased = alerts.trackBills(fallback, [{ _id: 'old', tableCode: '1003', pendingCount: 2 }]);
    assert.equal(increased[0].countAdded, 2);
    assert.equal(alerts.describeAlerts(increased), '1003 有新点餐或加菜');

    alerts.announce('1001 桌 有新点餐或加菜');
    assert.equal(toasts.at(-1), '1001 桌 有新点餐或加菜');
    assert.equal(vibrations, 1);
});

test('workbench alerts on new customer and opening batches while ignoring acceptance and test tables', async (t) => {
    const previousWx = global.wx;
    const toasts = [];
    let vibrations = 0;
    global.wx = {
        showToast(options) { toasts.push(options.title); },
        vibrateLong() { vibrations += 1; },
    };
    t.after(() => { global.wx = previousWx; });
    const tables = [
        { _id: 'table_1001', code: '1001', name: '1001 桌' },
        { _id: 'table_1002', code: '1002', name: '1002 桌' },
        { _id: 'table_TEST02', code: 'TEST02', name: '测试桌' },
    ];
    let bills = [{
        _id: 'bill_1', tableCode: '1001', status: 'open', revision: 1,
        pendingCount: 0, pendingCustomerBatchIds: [], pendingOpeningBatchIds: [],
    }];
    const page = openPage('admin', {
        listTables: async () => ({ data: tables }),
        service: async () => ({ data: { rows: bills, nextCursor: '' } }),
    });
    page.visible = true;
    page.visit = 1;
    page.data.role = 'staff';
    await page.refreshBills(true);
    assert.equal(page.data.liveAlert, '');

    bills = [{
        _id: 'bill_1', tableCode: '1001', status: 'open', revision: 2,
        pendingCount: 1, pendingCustomerBatchIds: ['c1'], pendingOpeningBatchIds: [],
    }];
    await page.refreshBills(true);
    assert.equal(page.data.liveAlert, '1001 桌 有新点餐或加菜');
    assert.equal(page.data.liveAlertBillId, 'bill_1');
    assert.equal(toasts.at(-1), '1001 桌 有新点餐或加菜');
    assert.equal(vibrations, 1);

    page.dismissAlert();
    assert.equal(page.data.liveAlert, '');
    bills = [{
        _id: 'bill_1', tableCode: '1001', status: 'open', revision: 3,
        pendingCount: 0, pendingCustomerBatchIds: [], pendingOpeningBatchIds: [],
        _ignore: true,
    }].map(({ _ignore, ...rest }) => rest);
    await page.refreshBills(true);
    assert.equal(page.data.liveAlert, '');

    bills = [
        ...bills,
        { _id: 'bill_test', tableCode: 'TEST02', status: 'open', revision: 1, pendingCount: 1, pendingCustomerBatchIds: ['tc1'], pendingOpeningBatchIds: [] },
    ];
    await page.refreshBills(true);
    assert.equal(page.data.liveAlert, '');

    bills = [
        ...bills,
        { _id: 'bill_2', tableCode: '1002', status: 'open', revision: 1, pendingCount: 1, pendingCustomerBatchIds: [], pendingOpeningBatchIds: ['o2'] },
    ];
    await page.refreshBills(true);
    assert.equal(page.data.liveAlert, '1002 桌 已开桌，等待接单');
    assert.equal(page.data.liveAlertBillId, 'bill_2');
    assert.equal(vibrations, 2);
});

test('bill detail alerts once for a new pending customer batch but ignores baseline and staff batches', (t) => {
    const previousWx = global.wx;
    const toasts = [];
    let vibrations = 0;
    global.wx = {
        showToast(options) { toasts.push(options.title); },
        vibrateLong() { vibrations += 1; },
    };
    t.after(() => { global.wx = previousWx; });
    const page = openPage('admin-bill', {});
    page.billId = 'bill_1';
    const base = {
        _id: 'bill_1', tableCode: '1001', table: { name: '1001 桌' }, status: 'open', revision: 1,
        total: 1000, pots: [], fees: [], events: [], cart: [],
        batches: [{ _id: 'b0', kind: 'customer', status: 'pending', items: [] }],
    };
    page.applyBill(base);
    assert.equal(page.data.liveAlert, '');
    assert.equal(toasts.length, 0);

    page.applyBill({ ...base, revision: 2, batches: [...base.batches, { _id: 'b1', kind: 'staff', status: 'pending', items: [] }] });
    assert.equal(page.data.liveAlert, '');
    assert.equal(toasts.length, 0);

    page.applyBill({
        ...base, revision: 3,
        batches: [
            ...base.batches,
            { _id: 'b1', kind: 'staff', status: 'pending', items: [] },
            { _id: 'b2', kind: 'customer', status: 'pending', items: [] },
        ],
    });
    assert.equal(page.data.liveAlert, '1001 桌 有新点餐或加菜');
    assert.equal(toasts.at(-1), '1001 桌 有新点餐或加菜');
    assert.equal(vibrations, 1);

    page.dismissAlert();
    assert.equal(page.data.liveAlert, '');
    page.applyBill({
        ...base, revision: 4,
        batches: [
            ...base.batches,
            { _id: 'b1', kind: 'staff', status: 'accepted', items: [] },
            { _id: 'b2', kind: 'customer', status: 'accepted', items: [] },
        ],
    });
    assert.equal(page.data.liveAlert, '');
    assert.equal(vibrations, 1);
});
