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
