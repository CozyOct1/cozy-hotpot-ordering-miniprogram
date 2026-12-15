const assert = require('node:assert/strict');
const test = require('node:test');
const { createMemoryApp } = require('./hotpot-memory-app');
const seed = require('../miniprogram/utils/seed');
const store = require('../miniprogram/utils/store');

const A = 'bill_000000000000000000000001';
const B = 'bill_000000000000000000000002';
const C = 'bill_000000000000000000000003';
const CUSTOMER = require.resolve('../miniprogram/utils/customer-bill');
const STATE = require.resolve('../miniprogram/utils/state');
const SUBMISSION = require.resolve('../miniprogram/utils/submission-recovery');

function wxMock(storage) {
    return {
        getStorageSync: (key) => storage.get(key),
        setStorageSync: (key, value) => storage.set(key, typeof value === 'object' && value ? structuredClone(value) : value),
        removeStorageSync: (key) => storage.delete(key),
        setNavigationBarTitle() {},
        showToast() {},
        vibrateLong() {},
        navigateTo() {},
        switchTab() {},
        reLaunch() {},
    };
}

async function withClient({ storage = new Map(), context, respond }, run) {
    const previous = {
        wx: global.wx,
        getApp: global.getApp,
        setTimeout: global.setTimeout,
        clearTimeout: global.clearTimeout,
        service: store.service,
    };
    const cached = [CUSTOMER, STATE].map((path) => require.cache[path]);
    [CUSTOMER, STATE].forEach((path) => { delete require.cache[path]; });
    const scheduled = new Map();
    let timerId = 0;
    global.setTimeout = (fn, delay) => {
        const id = ++timerId;
        scheduled.set(id, { run: fn, delay });
        return id;
    };
    global.clearTimeout = (id) => scheduled.delete(id);
    global.getApp = () => ({ ready: async () => undefined });
    global.wx = wxMock(storage);
    const calls = [];
    store.service = async (action, payload) => {
        calls.push({ action, payload });
        return respond(action, payload);
    };
    try {
        const customer = require(CUSTOMER);
        const state = require(STATE);
        const page = {
            views: [],
            errors: [],
            errorMeta: [],
            onBillView(data, meta) { this.views.push({ data, meta }); },
            onBillError(message, error, meta) { this.errors.push(message); this.errorMeta.push(meta || {}); },
        };
        const resolved = typeof context === 'function' ? context(customer) : context;
        const connection = customer.connect(page, resolved);
        async function tick(delay) {
            const entry = [...scheduled.entries()].find(([, timer]) => delay === undefined || timer.delay === delay);
            if (!entry) throw new Error('没有等待中的定时器：' + delay);
            const [id, timer] = entry;
            scheduled.delete(id);
            await timer.run();
        }
        try {
            return await run({ customer, state, page, connection, calls, storage, scheduled, tick, context: resolved });
        } finally {
            connection.destroy();
        }
    } finally {
        store.service = previous.service;
        global.setTimeout = previous.setTimeout;
        global.clearTimeout = previous.clearTimeout;
        global.wx = previous.wx;
        global.getApp = previous.getApp;
        [CUSTOMER, STATE].forEach((path, index) => {
            delete require.cache[path];
            if (cached[index]) require.cache[path] = cached[index];
        });
    }
}

const success = (data) => ({ data, error: null });
const failure = (error) => ({ data: null, error });
const table = (code, enabled = true) => ({ code, name: code + ' 桌', enabled });
const openBill = (id, extra = {}) => ({ _id: id, status: 'open', revision: 1, ...extra });
const bound = { tableCode: 'T06', billId: A };

test('legacy and incomplete local caches are ignored and removed while valid bindings restore', async () => {
    const legacy = new Map([
        ['hp_table_code', 'T06'],
        ['hp_persons', 4],
        ['hotpot_active_bill', { tableCode: 'T06', billId: '' }],
    ]);
    await withClient({ storage: legacy, context: (customer) => customer.routeContext({}, false), respond: async () => failure({ message: '不应请求' }) }, async ({ customer, state, calls }) => {
        assert.deepEqual(customer.routeContext({}, false), { tableCode: '', billId: '' });
        assert.equal(legacy.has('hp_table_code'), false);
        assert.equal(legacy.has('hp_persons'), false);
        assert.equal(legacy.has('hotpot_active_bill'), false);
        state.setTableCode('T06');
        assert.equal(legacy.has('hp_table_code'), false);
        assert.equal(calls.length, 0);
    });

    const invalid = new Map([['hotpot_active_bill', { tableCode: 'T08', billId: 'bill_current' }]]);
    await withClient({ storage: invalid, context: (customer) => customer.routeContext({}, false), respond: async () => failure({}) }, async ({ customer }) => {
        assert.deepEqual(customer.routeContext({}, false), { tableCode: '', billId: '' });
        assert.equal(invalid.has('hotpot_active_bill'), false);
    });

    const valid = new Map([['hotpot_active_bill', { tableCode: 'T08', billId: B }]]);
    await withClient({ storage: valid, context: (customer) => customer.routeContext({}, false), respond: async () => failure({}) }, async ({ customer }) => {
        assert.deepEqual(customer.routeContext({}, false), { tableCode: 'T08', billId: B });
        assert.equal(valid.has('hotpot_active_bill'), true);
        assert.deepEqual(customer.routeContext({ table: 'T09' }, false), { tableCode: '', billId: '' });
        assert.deepEqual(customer.routeContext({ table: 'T09', billId: C }, false), { tableCode: 'T09', billId: C });
    });
});

test('a fresh empty scan clears the old binding, sends scan intent and bill.open keeps scan intent', async () => {
    const storage = new Map([['hotpot_active_bill', bound]]);
    let openPayload;
    let viewPayload;
    await withClient({
        storage,
        context: (customer) => customer.routeContext({ table: 'T08' }, true),
        respond: async (action, payload) => {
            if (action === 'bill.view') {
                viewPayload = payload;
                return success({ table: table('T08'), bill: null, openToken: 5 });
            }
            openPayload = payload;
            return success({ table: table('T08'), bill: openBill(B), openToken: 5 });
        },
    }, async ({ customer, connection, tick, calls }) => {
        connection.start();
        await tick(0);
        assert.deepEqual(viewPayload, { tableCode: 'T08', intent: 'scan' });
        assert.equal(storage.has('hotpot_active_bill'), false);
        assert.deepEqual(customer.routeContext({}, false), { tableCode: '', billId: '' });
        assert.equal(calls[0].payload.billId, undefined);

        const opened = await connection.write('bill.open', { persons: 2, pots: [], openToken: 5 });
        assert.equal(opened.error, null);
        assert.equal(openPayload.tableCode, 'T08');
        assert.equal(openPayload.intent, 'scan');
        assert.equal(openPayload.billId, undefined);
        assert.match(openPayload.requestId, /^[A-Za-z0-9_-]{3,96}$/);
        assert.deepEqual(storage.get('hotpot_active_bill'), { tableCode: 'T08', billId: B });
        assert.deepEqual(customer.routeContext({}, false), { tableCode: 'T08', billId: B });
    });
});

test('scanning a table with an open bill joins with scan intent and stores only the returned bill', async () => {
    const storage = new Map();
    let payload;
    await withClient({
        storage,
        context: (customer) => customer.routeContext({ table: 'T08' }, true),
        respond: async (action, request) => {
            payload = request;
            return success({ table: table('T08'), bill: openBill(B), openToken: 2 });
        },
    }, async ({ customer, connection, page, tick }) => {
        connection.start();
        await tick(0);
        assert.deepEqual(payload, { tableCode: 'T08', intent: 'scan' });
        assert.deepEqual(storage.get('hotpot_active_bill'), { tableCode: 'T08', billId: B });
        assert.deepEqual(customer.routeContext({}, false), { tableCode: 'T08', billId: B });
        assert.equal(page.views.at(-1).data.bill._id, B);
    });
});

test('a bound cold start sends billId without scan intent and keeps the binding across transient failures', async () => {
    const storage = new Map([['hotpot_active_bill', bound]]);
    const responses = [
        failure({ code: 'NETWORK', message: '云端连接中断，请检查网络后重试' }),
        failure({ code: 'SERVER', message: '云端处理失败，请稍后重试' }),
        success({ table: table('T06'), bill: openBill(A) }),
    ];
    await withClient({
        storage,
        context: (customer) => customer.routeContext({}, false),
        respond: async () => responses.shift(),
    }, async ({ customer, connection, page, calls, scheduled, tick }) => {
        connection.start();
        await tick(0);
        assert.deepEqual(page.errors, ['云端连接中断，请检查网络后重试']);
        assert.equal(page.errorMeta[0].definitive, false);
        assert.deepEqual(storage.get('hotpot_active_bill'), bound);
        assert.equal([...scheduled.values()][0].delay, 6500);

        await tick(6500);
        assert.deepEqual(page.errors, ['云端连接中断，请检查网络后重试', '云端处理失败，请稍后重试']);
        assert.equal(page.errorMeta[1].definitive, false);
        assert.deepEqual(storage.get('hotpot_active_bill'), bound);

        await tick(6500);
        assert.equal(page.views.length, 1);
        assert.equal(page.views[0].data.bill._id, A);
        assert.deepEqual(calls.map((call) => call.payload), [
            { tableCode: 'T06', billId: A },
            { tableCode: 'T06', billId: A },
            { tableCode: 'T06', billId: A },
        ]);
        assert.deepEqual(customer.routeContext({}, false), bound);
    });
});

test('a settled or void bill is shown once, clears the active binding and stops polling', async () => {
    for (const status of ['settled', 'void']) {
        const storage = new Map([['hotpot_active_bill', bound]]);
        await withClient({
            storage,
            context: (customer) => customer.routeContext({}, false),
            respond: async () => success({ table: table('T06'), bill: { ...openBill(A), status } }),
        }, async ({ customer, connection, page, calls, scheduled, tick }) => {
            connection.start();
            await tick(0);
            assert.equal(page.views.length, 1);
            assert.equal(page.views[0].data.bill.status, status);
            assert.equal(storage.has('hotpot_active_bill'), false);
            assert.deepEqual(customer.routeContext({}, false), { tableCode: '', billId: '' });
            assert.equal(scheduled.size, 0);
            assert.equal(calls.length, 1);
            connection.start();
            await connection.refresh();
            assert.equal(calls.length, 1);
        });
    }
});

test('definitive server errors clear the binding and stop polling while legacy messages are also definitive', async () => {
    const cases = [
        { code: 'TABLE_ENDED', message: '这一桌已结束，请重新扫描桌码' },
        { code: 'TABLE_NOT_FOUND', message: '桌号不存在，请核对桌贴' },
        { code: 'TABLE_DISABLED', message: '这张桌台已停用' },
        { code: 'INVALID_TABLE', message: '桌号无效，请重新扫描桌码' },
        { code: 'INVALID_BILL', message: '桌账编号不正确' },
        { code: 'SCAN_REQUIRED', message: '请重新扫描桌码' },
        { message: '桌号不存在，请核对桌贴' },
    ];
    for (const error of cases) {
        const storage = new Map([['hotpot_active_bill', bound]]);
        await withClient({
            storage,
            context: (customer) => customer.routeContext({}, false),
            respond: async () => failure(error),
        }, async ({ customer, connection, page, calls, scheduled, tick }) => {
            connection.start();
            await tick(0);
            assert.deepEqual(page.errors, [error.message]);
            assert.equal(page.errorMeta[0].definitive, true, error.message);
            assert.equal(storage.has('hotpot_active_bill'), false);
            assert.deepEqual(customer.routeContext({}, false), { tableCode: '', billId: '' });
            assert.equal(scheduled.size, 0);
            assert.equal(calls.length, 1);
            connection.start();
            await connection.refresh();
            assert.equal(calls.length, 1);
        });
    }
});

test('clearing an ended binding leaves a pending send recovery record intact', async () => {
    const storage = new Map([['hotpot_active_bill', bound]]);
    const previousSubmission = require.cache[SUBMISSION];
    await withClient({
        storage,
        context: (customer) => customer.routeContext({}, false),
        respond: async () => failure({ code: 'TABLE_ENDED', message: '这一桌已结束，请重新扫描桌码' }),
    }, async ({ connection, tick }) => {
        delete require.cache[SUBMISSION];
        const submission = require(SUBMISSION);
        const attempt = { billId: A, tableCode: 'T06', requestId: 'pending-send-1', cartRevision: 2 };
        submission.save(attempt);
        connection.start();
        await tick(0);
        assert.equal(storage.has('hotpot_active_bill'), false);
        assert.equal(storage.has('hotpot_pending_send_' + A), true);
        assert.deepEqual(submission.get(A), attempt);
        delete require.cache[SUBMISSION];
        if (previousSubmission) require.cache[SUBMISSION] = previousSubmission;
    });
});

test('a late response from an older scan cannot overwrite or clear the newer validated binding', async () => {
    const storage = new Map();
    let resolveOld;
    let oldContext;
    const oldResult = new Promise((resolve) => { resolveOld = resolve; });
    await withClient({
        storage,
        context: (customer) => {
            oldContext = customer.routeContext({ table: 'T07' }, true);
            return customer.routeContext({ table: 'T08' }, true);
        },
        respond: async (action, payload) => {
            if (payload.tableCode === 'T07') return oldResult;
            return success({ table: table('T08'), bill: openBill(B), openToken: 1 });
        },
    }, async ({ customer, connection, page, scheduled, tick }) => {
        const oldConnection = customer.connect(page, oldContext);
        oldConnection.start();
        const oldRead = oldConnection.refresh();
        scheduled.delete([...scheduled.keys()][0]);
        connection.start();
        await tick(0);
        assert.deepEqual(storage.get('hotpot_active_bill'), { tableCode: 'T08', billId: B });
        resolveOld(success({ table: table('T07'), bill: null, openToken: 0 }));
        await oldRead;
        assert.deepEqual(storage.get('hotpot_active_bill'), { tableCode: 'T08', billId: B });
        assert.deepEqual(customer.routeContext({}, false), { tableCode: 'T08', billId: B });
        oldConnection.destroy();
    });
});

test('server returns explicit binding error codes and JSON-safe scan intent gating off by default', async () => {
    const previous = process.env.HOTPOT_REQUIRE_SCAN_INTENT;
    try {
        delete process.env.HOTPOT_REQUIRE_SCAN_INTENT;
        const app = createMemoryApp({
            tables: [
                { _id: 'table_1001', code: '1001', displayCode: '1001', name: '1001 桌', enabled: true },
                { _id: 'table_1002', code: '1002', displayCode: '1002', name: '1002 桌', enabled: false },
            ],
            merchant_access: [{
                _id: 'team', owner: { openid: 'owner', name: '店主', role: 'owner', memberId: 'test-owner' },
                staff: [],
            }],
        });
        const call = (who, action, payload) => app.call(who, action, payload);
        assert.equal((await call('diner-a', 'bill.view', { tableCode: 'bad code' })).code, 'INVALID_TABLE');
        assert.equal((await call('diner-a', 'bill.view', { tableCode: '9999' })).code, 'TABLE_NOT_FOUND');
        assert.equal((await call('diner-a', 'bill.view', { tableCode: '1002' })).code, 'TABLE_DISABLED');
        assert.equal((await call('diner-a', 'bill.view', { tableCode: '1001', billId: 'bad' })).code, 'INVALID_BILL');
        assert.equal((await call('diner-a', 'bill.view', { tableCode: '1001', billId: C })).code, 'TABLE_ENDED');

        process.env.HOTPOT_REQUIRE_SCAN_INTENT = '1';
        assert.equal((await call('diner-a', 'bill.view', { tableCode: '1001' })).code, 'SCAN_REQUIRED');
        assert.equal((await call('diner-a', 'bill.open', {
            tableCode: '1001', openToken: 0, persons: 2, pots: [{ dishId: 'dish_pot_002', qty: 1 }], requestId: 'open-no-intent',
        })).code, 'SCAN_REQUIRED');
        const view = await call('diner-a', 'bill.view', { tableCode: '1001', intent: 'scan' });
        assert.equal(view.ok, true);
        const open = await call('diner-a', 'bill.open', {
            tableCode: '1001', intent: 'scan', openToken: view.data.openToken, persons: 2,
            pots: [{ dishId: 'dish_pot_002', qty: 1, specOptions: [{ group: '锅型', label: '小锅' }] }],
            requestId: 'open-scan',
        });
        assert.equal(open.ok, true, open.message);
        const bill = open.data.bill;
        const opening = bill.batches.find((batch) => batch.kind === 'opening');
        assert.equal((await call('diner-b', 'bill.view', { tableCode: '1001' })).code, 'SCAN_REQUIRED');
        assert.equal((await call('diner-b', 'bill.view', { tableCode: '1001', billId: bill._id })).code, 'TABLE_ENDED');
        const joined = await call('diner-b', 'bill.view', { tableCode: '1001', intent: 'scan' });
        assert.equal(joined.ok, true);
        assert.equal(joined.data.bill._id, bill._id);

        const firstList = await call('owner', 'bill.list', { status: 'open' });
        const firstRow = firstList.data.rows.find((row) => row._id === bill._id);
        assert.equal(firstRow.pendingCount, 1);
        assert.equal(firstRow.openingPendingCount, 1);
        assert.equal(firstRow.customerPendingCount, 0);
        assert.deepEqual(firstRow.pendingOpeningBatchIds, [opening._id]);
        assert.deepEqual(firstRow.pendingCustomerBatchIds, []);

        const accepted = await call('owner', 'bill.accept', {
            billId: bill._id, revision: bill.revision, batchId: opening._id, requestId: 'accept-opening',
        });
        assert.equal(accepted.ok, true, accepted.message);
        const cart = await call('diner-a', 'bill.cart', {
            tableCode: '1001', billId: bill._id, item: { dishId: seed.DISHES.find((dish) => dish._id === 'dish_3_001')._id },
            delta: 1, requestId: 'cart-1',
        });
        assert.equal(cart.ok, true, cart.message);
        const sent = await call('diner-a', 'bill.send', {
            tableCode: '1001', billId: bill._id, cartRevision: cart.data.bill.cartRevision, requestId: 'send-1',
        });
        assert.equal(sent.ok, true, sent.message);
        const customerBatchId = sent.data.batchId;
        const secondList = await call('owner', 'bill.list', { status: 'open' });
        const secondRow = secondList.data.rows.find((row) => row._id === bill._id);
        assert.equal(secondRow.pendingCount, 1);
        assert.equal(secondRow.customerPendingCount, 1);
        assert.equal(secondRow.openingPendingCount, 0);
        assert.deepEqual(secondRow.pendingCustomerBatchIds, [customerBatchId]);
        assert.deepEqual(secondRow.pendingOpeningBatchIds, []);

        const detail = await call('owner', 'bill.detail', { billId: bill._id });
        const customerBatch = detail.data.bill.batches.find((batch) => batch._id === customerBatchId);
        const acceptedFood = await call('owner', 'bill.accept', {
            billId: bill._id, revision: detail.data.bill.revision, batchId: customerBatch._id, requestId: 'accept-food',
        });
        assert.equal(acceptedFood.ok, true, acceptedFood.message);
        const settled = await call('owner', 'bill.settle', {
            billId: bill._id, revision: acceptedFood.data.bill.revision, requestId: 'settle-1',
            received: acceptedFood.data.bill.total, discardCart: false,
        });
        assert.equal(settled.ok, true, settled.message);
        assert.equal((await call('diner-a', 'bill.cart', {
            tableCode: '1001', billId: bill._id, item: { dishId: 'dish_3_001' }, delta: 1, requestId: 'cart-after-settle',
        })).code, 'TABLE_ENDED');
        assert.equal((await call('diner-c', 'bill.view', { tableCode: '1001', billId: bill._id })).code, 'TABLE_ENDED');
        const next = await call('diner-c', 'bill.view', { tableCode: '1001', intent: 'scan' });
        assert.equal(next.ok, true);
        assert.equal(next.data.bill, null);
    } finally {
        if (previous === undefined) delete process.env.HOTPOT_REQUIRE_SCAN_INTENT;
        else process.env.HOTPOT_REQUIRE_SCAN_INTENT = previous;
    }
});

test('customer pages turn definitive binding errors into a clear scan or unbound state', () => {
    const previousWx = global.wx;
    const previousPage = global.Page;
    const paths = ['index', 'order-entry', 'orders', 'cart'].map((name) => require.resolve('../miniprogram/pages/' + name + '/' + name));
    const cached = paths.map((path) => require.cache[path]);
    global.wx = wxMock(new Map());
    function capture(path) {
        let definition;
        global.Page = (value) => { definition = value; };
        delete require.cache[path];
        require(path);
        return {
            ...definition,
            data: structuredClone(definition.data),
            setData(patch) { Object.assign(this.data, patch); },
        };
    }
    try {
        const index = capture(paths[0]);
        index.setData({ tableCode: 'T06', billId: A, viewState: 'error' });
        index.onBillError('这一桌已结束，请重新扫描桌码', { code: 'TABLE_ENDED' }, { definitive: true });
        assert.equal(index.data.viewState, 'scan');
        assert.equal(index.data.tableCode, '');
        assert.equal(index.data.billId, '');
        assert.equal(index.data.errorText, '这一桌已结束，请重新扫描桌码');

        const entry = capture(paths[1]);
        entry.onBillView({ table: table('T06'), bill: openBill(A, { persons: 3 }) });
        entry.onBillError('这一桌已结束，请重新扫描桌码', { code: 'TABLE_ENDED' }, { definitive: true });
        assert.equal(entry.data.view, 'error');
        assert.equal(entry.data.definitive, true);
        assert.equal(entry.data.tableCode, '');
        assert.equal(entry.data.billId, '');
        assert.equal(entry.data.persons, 0);
        let restarted = 0;
        entry._conn = { start() { restarted += 1; } };
        entry.retry();
        assert.equal(restarted, 0);

        const orders = capture(paths[2]);
        orders._context = { tableCode: 'T06', billId: A };
        orders.onBillError('这一桌已结束，请重新扫描桌码', { code: 'TABLE_ENDED' }, { definitive: true });
        assert.equal(orders.data.connectionError, '这一桌已结束，请重新扫描桌码');
        assert.equal(orders.data.definitiveError, true);
        orders.onBillView({ table: table('T06'), bill: openBill(A) });
        assert.equal(orders.data.definitiveError, false);
        assert.equal(orders.data.connectionError, '');

        const cart = capture(paths[3]);
        cart.onBillError('这张桌台已停用', { code: 'TABLE_DISABLED' }, { definitive: true });
        assert.equal(cart.data.definitiveError, true);
        assert.equal(cart.data.connectionError, '这张桌台已停用');
    } finally {
        global.wx = previousWx;
        global.Page = previousPage;
        paths.forEach((path, index) => {
            delete require.cache[path];
            if (cached[index]) require.cache[path] = cached[index];
        });
    }
});
