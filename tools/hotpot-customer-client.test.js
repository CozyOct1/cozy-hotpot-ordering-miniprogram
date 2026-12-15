const assert = require('node:assert/strict');
const test = require('node:test');
const config = require('../miniprogram/utils/config');
const store = require('../miniprogram/utils/store');

const table = { name: '六号桌', code: 'T06' };
const billId = 'bill_0123456789abcdef01234567';

function ticket(revision, status = 'open') {
    return { table, bill: { _id: billId, revision, status } };
}

function success(data) {
    return { data, error: null };
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

test('an explicit order link crosses the tab boundary once without replacing the bound table', (t) => {
    const previousWx = global.wx;
    const utilities = require.resolve('../miniprogram/utils/customer-bill');
    delete require.cache[utilities];
    t.after(() => {
        delete require.cache[utilities];
        global.wx = previousWx;
    });
    const bound = { tableCode: table.code, billId };
    const history = { tableCode: 'T08', billId: 'bill_333333333333333333333333' };
    let navigation;
    global.wx = {
        getStorageSync: () => bound,
        switchTab(options) { navigation = options; },
        showToast() {},
    };
    const customer = require('../miniprogram/utils/customer-bill');
    customer.openOrders(history.tableCode, history.billId);
    assert.equal(navigation.url, '/pages/orders/orders');
    assert.deepEqual(customer.ordersContext(), history);
    assert.equal(customer.ordersContext(), null);
    assert.deepEqual(customer.routeContext({}, false), bound);
    customer.openOrders(history.tableCode, history.billId);
    navigation.fail();
    assert.equal(customer.ordersContext(), null);
});

test('scanning keeps the original table-code route for a native button and accepts an in-tab navigator', (t) => {
    const previousWx = global.wx;
    t.after(() => { global.wx = previousWx; });
    const routes = [];
    global.wx = {
        scanCode({ success }) { success({ path: 'pages/index/index?scene=table%3DT06' }); },
        reLaunch({ url }) { routes.push(['relaunch', url]); },
    };
    const customer = require('../miniprogram/utils/customer-bill');
    customer.scanAgain({ type: 'tap' });
    customer.scanAgain(url => routes.push(['navigate', url]));
    assert.deepEqual(routes, [
        ['relaunch', '/pages/index/index?table=T06'],
        ['navigate', '/pages/index/index?table=T06'],
    ]);
});

function customerSession(t, context, respond, binding) {
    const previousApp = global.getApp;
    const previousWx = global.wx;
    const utilities = require.resolve('../miniprogram/utils/customer-bill');
    delete require.cache[utilities];
    t.after(() => {
        delete require.cache[utilities];
        global.getApp = previousApp;
        global.wx = previousWx;
    });
    const scheduled = new Map();
    const views = [];
    const errors = [];
    const errorMeta = [];
    let nextTimerId = 0;
    global.getApp = () => ({ ready: async () => undefined });
    const storage = new Map(binding ? [['hotpot_active_bill', binding]] : []);
    global.wx = {
        getStorageSync: key => storage.get(key),
        setStorageSync: (key, value) => storage.set(key, value),
        removeStorageSync: (key) => storage.delete(key),
    };
    t.mock.method(global, 'setTimeout', (run, delay) => {
        const id = ++nextTimerId;
        scheduled.set(id, { run, delay });
        return id;
    });
    t.mock.method(global, 'clearTimeout', (id) => scheduled.delete(id));
    t.mock.method(store, 'service', respond);
    const customer = require('../miniprogram/utils/customer-bill');
    const page = {
        onBillView: (data, meta) => views.push({ data, ...meta }),
        onBillError: (message, error, meta) => {
            errors.push(message);
            errorMeta.push(meta || {});
        },
    };
    const normalized = context.tableCode && !context.billId && !context.scan
        ? customer.routeContext({ table: context.tableCode }, true)
        : context;
    const connection = customer.connect(page, normalized);
    async function tick(delay) {
        const [id, timer] = scheduled.entries().next().value;
        assert.equal(timer.delay, delay);
        scheduled.delete(id);
        await timer.run();
    }
    return { customer, page, connection, views, errors, errorMeta, scheduled, tick };
}

test('switching tables requires a validated scan and rejects late responses from older scans', async (t) => {
    const bound = { tableCode: table.code, billId };
    const slow = deferred();
    const valid = { code: 'T08', enabled: true };
    const { customer, page, errors } = customerSession(t, bound, (_, payload) => {
        if (payload.tableCode === 'T07') return slow.promise;
        if (payload.tableCode === 'T09') return { error: { message: '桌号不存在' } };
        return success({ table: valid, bill: null, openToken: 1 });
    }, bound);
    assert.deepEqual(customer.routeContext({ scene: 'table%3DT06%2Fwrong' }, true), {
        tableCode: '', billId: '', invalidScan: true,
    });
    const scan = (tableCode) => {
        const connection = customer.connect(page, customer.routeContext({ table: tableCode }, true));
        connection.start();
        t.after(() => connection.destroy());
        return connection.refresh();
    };
    await scan('T09');
    assert.deepEqual(customer.routeContext({}, false), bound);
    assert.deepEqual(errors, ['桌号不存在']);
    const first = scan('T07');
    await scan(valid.code);
    slow.resolve(success({ table: { code: 'T07' }, bill: null }));
    await first;
    assert.deepEqual(customer.routeContext({}, false), { tableCode: '', billId: '' });
});

test('a fresh scan carries its scan intent and a valid bare scan request does not store a table', async (t) => {
    const payloads = [];
    const { connection, tick } = customerSession(t, { tableCode: table.code }, (action, payload) => {
        payloads.push(payload);
        return success({ table: { code: table.code, enabled: true }, bill: null, openToken: 2 });
    });
    connection.start();
    await tick(0);
    assert.deepEqual(payloads, [{ tableCode: table.code, intent: 'scan' }]);
});

test('queued cart edits finish in order when the page is left, including edits from the returning menu', async (t) => {
    const first = deferred();
    const commands = [];
    const bound = { tableCode: table.code, billId };
    const { customer, page, connection, views } = customerSession(t, bound, (action, payload) => {
        commands.push({ action, ...payload });
        return commands.length === 1 ? first.promise : success(ticket(commands.length));
    }, bound);
    const add = connection.write('bill.cart', { delta: 1 });
    const remove = connection.write('bill.cart', { delta: -1 });
    connection.destroy();
    const menu = customer.connect(page, bound);
    const newest = menu.write('bill.cart', { delta: 2 });
    first.resolve(success(ticket(1)));
    await Promise.all([add, remove, newest]);
    assert.deepEqual(commands.map(item => item.delta), [1, -1, 2]);
    assert.ok(commands.every(item => item.billId === billId));
    assert.equal(views.length, 1);
    assert.equal(views[0].action, 'bill.cart');
    assert.equal(views[0].payload.delta, 2);
});

test('a closed cart only allows an explicit replay with its original send request id', async (t) => {
    const sent = [];
    const { customer, connection, tick } = customerSession(t, { tableCode: table.code, billId }, (action, payload) => {
        if (action === 'bill.view') return success(ticket(7, 'settled'));
        sent.push(payload);
        return success({ ...ticket(7, 'settled'), batchId: 'original-batch' });
    });
    connection.start();
    await tick(0);
    const prior = { requestId: customer.requestId(), cartRevision: 3 };
    assert.ok((await connection.write('bill.send', prior)).error);
    assert.ok((await connection.write('bill.send', { cartRevision: 3 }, { replay: true })).error);
    assert.equal((await connection.write('bill.send', prior, { replay: true })).data.batchId, 'original-batch');
    assert.deepEqual(sent, [{ ...prior, tableCode: table.code, billId }]);
});

test('a selected recommendation overrides an old scroll position and menu search matches aliases', (t) => {
    const indexPath = require.resolve('../miniprogram/pages/index/index');
    const previousPage = global.Page;
    const previousWx = global.wx;
    t.after(() => {
        delete require.cache[indexPath];
        global.Page = previousPage;
        global.wx = previousWx;
    });
    global.wx = { getStorageSync: () => '' };
    delete require.cache[indexPath];
    let definition;
    global.Page = value => { definition = value; };
    require(indexPath);
    const callbacks = [];
    const create = (options) => {
        const page = {
            ...definition,
            data: structuredClone(definition.data),
            setData(patch, done) {
                Object.assign(this.data, patch);
                if (done) callbacks.push(done);
            },
        };
        page.onLoad({ table: table.code, billId, ...options });
        page._menuLoaded = 1;
        page._categories = [
            { _id: 'menu-all', name: '全部' },
            { _id: 'veg', name: '蔬菜' },
            { _id: 'beef', name: '牛肉' },
        ];
        page._menu = [
            { _id: 'green', categoryId: 'veg', name: '生菜' },
            { _id: 'meat', categoryId: 'beef', name: '牛肉片', aliases: ['肥牛', 'Beef rolls'] },
        ];
        return page;
    };
    const previous = create();
    previous.onBillView(ticket(1));
    previous.switchCategory({ currentTarget: { dataset: { id: 'veg' } } });
    previous.menuScroll({ detail: { scrollTop: 412 } });
    previous.savePosition();

    const recommended = create({ dish: 'meat' });
    recommended.onBillView(ticket(2));
    for (const done of callbacks) done();
    assert.equal(recommended.data.dishScrollTarget, 'dish-card-meat');
    assert.equal(recommended.data.dishScrollTop, 0);
    assert.equal(recommended.data.currentCat, 'beef');
    recommended.inputSearch({ detail: { value: 'ＢＥＥＦ 肥牛' } });
    assert.equal(recommended.data.currentCat, 'menu-all');
    assert.deepEqual(recommended.data.dishes.map(dish => dish._id), ['meat']);
    recommended.clearSearch();
    assert.equal(recommended.data.currentCat, 'beef');
    assert.equal(recommended.data.dishScrollTop, 0);
    previous.onUnload();
    recommended.onUnload();
});

test('a large menu renders in batches and can find a dish beyond the first page after a category was removed', (t) => {
    const previousPage = global.Page;
    const previousWx = global.wx;
    const indexPath = require.resolve('../miniprogram/pages/index/index');
    t.after(() => {
        delete require.cache[indexPath];
        global.Page = previousPage;
        global.wx = previousWx;
    });
    const menus = [{ _id: 'menu-all', name: '全部' }, { _id: 'food', name: '配菜' }];
    const dishes = Array.from({ length: 65 }, (_, index) => ({
        _id: 'menu-dish-' + index, categoryId: 'food', name: '菜品 ' + index, aliases: ['样例' + index],
    }));
    const route = { table: table.code, billId };
    const navigation = [];
    const storage = new Map();
    global.wx = {
        navigateTo: ({ url }) => navigation.push(url),
        getStorageSync: (key) => storage.get(key),
        setStorageSync: (key, value) => storage.set(key, value),
        removeStorageSync: (key) => storage.delete(key),
    };
    let definition;
    global.Page = (value) => { definition = value; };
    delete require.cache[indexPath];
    require(indexPath);
    const create = () => {
        const page = {
            ...definition,
            data: structuredClone(definition.data),
            setData(patch, done) { Object.assign(this.data, patch); if (done) done(); },
        };
        page.onLoad(route);
        page._menuLoaded = 1;
        page._menu = dishes;
        return page;
    };
    const previous = create();
    previous._categories = [...menus, { _id: 'removed', name: '已删除的分类' }];
    previous.onBillView(ticket(1));
    previous.switchCategory({ currentTarget: { dataset: { id: 'removed' } } });
    previous.onUnload();
    const menu = create();
    menu._categories = menus;
    menu.onBillView(ticket(2));
    assert.equal(menu.data.currentCat, 'menu-all');
    assert.equal(menu.data.dishTotal, 65);
    assert.equal(menu.data.dishes.length, 24);
    menu.showMoreDishes();
    assert.equal(menu.data.dishes.length, 48);
    menu.inputSearch({ detail: { value: '样例64' } });
    assert.deepEqual(menu.data.dishes.map((dish) => dish._id), ['menu-dish-64']);
    menu.clearSearch();
    assert.equal(menu.data.dishes.length, 48);
    menu.viewDish({ currentTarget: { dataset: { id: 'menu-dish-64' } } });
    assert.equal(menu.data.specDish._id, 'menu-dish-64');

    const submission = require('../miniprogram/utils/submission-recovery');
    const attempt = { billId, tableCode: table.code, requestId: 'test-recovery-id', cartRevision: 1 };
    assert.equal(menu.data.cartCount, 0);
    submission.save(attempt);
    assert.equal(menu.data.pendingSubmission, true);
    menu.goSubmit();
    assert.match(navigation[0], /^\/pages\/cart\/cart\?/);
    submission.clear(attempt);
    assert.equal(menu.data.pendingSubmission, false);
    menu.onUnload();
});

test('a customer poll renders changed fees and revisions, and republishes when a failed poll recovers', async (t) => {
    const opening = (price) => ({ table, bill: null, openToken: 3, fees: [{ name: '小料', price }] });
    const events = [
        success(opening(300)), success(opening(300)), success(opening(400)),
        success(ticket(1)), success(ticket(1)),
        { error: { code: 'NETWORK', message: '网络异常' } }, success(ticket(1)),
        success(ticket(2, 'settled')),
    ];
    const { connection, views, errors, scheduled, tick } = customerSession(t, { tableCode: table.code }, (action) => {
        assert.equal(action, 'bill.view');
        return events.shift();
    });
    connection.start();
    await tick(0);
    for (let i = 0; i < 5; i++) await tick(3000);
    await tick(6500);
    await tick(3000);
    assert.deepEqual(views.map(({ data }) => data.bill?.status || data.fees[0].price), [
        300, 400, 'open', 'open', 'settled',
    ]);
    assert.deepEqual(errors, ['网络异常']);
    connection.start();
    assert.equal(scheduled.size, 0);
});

test('a bound cart write completes while its old poll is pending and reuses the same request id after a network failure', async (t) => {
    const poll = deferred();
    const sent = [];
    const { connection, views, errors, scheduled } = customerSession(t, { tableCode: table.code, billId }, (action, payload) => {
        if (action === 'bill.view') return poll.promise;
        sent.push({ action, ...payload });
        return sent.length === 1 ? { error: { code: 'NETWORK' } } : success(ticket(2));
    });
    connection.start();
    const stale = connection.refresh();
    const cart = await connection.write('bill.cart', { delta: 1 });
    assert.equal(cart.data.bill.revision, 2);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].requestId, sent[1].requestId);
    assert.equal(sent[1].billId, billId);
    poll.resolve({ error: { message: '过期查询错误' } });
    await stale;
    assert.equal(views.length, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual([...scheduled.values()].map((value) => value.delay), [3000]);
});

test('a successful second send clears the earlier price review without an intervening poll', async (t) => {
    const events = [success({ ...ticket(1), review: '菜价已变化' }), success(ticket(2))];
    const { connection, views, scheduled } = customerSession(t, { tableCode: table.code, billId }, () => events.shift());
    connection.start();
    await connection.write('bill.send', { cartRevision: 1 });
    await connection.write('bill.send', { cartRevision: 2 });
    assert.equal(views[0].data.review, '菜价已变化');
    assert.equal(views[1].data.review, undefined);
    connection.stop();
    assert.equal(scheduled.size, 0);
});

test('catalog reads share a request, expire, honor a forced reload and invalidate after a menu write', async (t) => {
    const previousWx = global.wx;
    const previousUrl = config.HTTP_API_URL;
    const utilities = require.resolve('../miniprogram/utils/cloud-store');
    config.HTTP_API_URL = 'https://hotpot.example.invalid/hotpot';
    delete require.cache[utilities];
    t.after(() => {
        delete require.cache[utilities];
        config.HTTP_API_URL = previousUrl;
        global.wx = previousWx;
    });
    let now = 1000;
    let requests = 0;
    let failure = false;
    t.mock.method(Date, 'now', () => now);
    global.wx = {
        login({ success: done }) { done({ code: 'test-code' }); },
        request({ data: { action }, success: done }) {
            if (action === 'auth.login') {
                done({ statusCode: 200, data: { ok: true, data: { token: 'test-session', expiresAt: 100000 } } });
            } else if (action === 'merchant.publicDishes') {
                const number = ++requests;
                done(failure ? { statusCode: 502, data: { ok: true, data: number } }
                    : { statusCode: 200, data: { ok: true, data: number } });
            } else {
                done({ statusCode: 200, data: { ok: true, data: null } });
            }
        },
    };
    const api = require('../miniprogram/utils/cloud-store');
    const both = await Promise.all([api.listDishes(), api.listDishes()]);
    assert.deepEqual(both, [success(1), success(1)]);
    assert.deepEqual(await api.listDishes(), success(1));
    assert.deepEqual(await api.listDishes({ force: true }), success(2));
    await api.service('merchant.selloutDish', { id: 'dish-1', soldOut: true });
    assert.deepEqual(await api.listDishes(), success(3));
    now += 15000;
    failure = true;
    assert.equal((await api.listDishes()).error.code, 'NETWORK');
    failure = false;
    assert.deepEqual(await api.listDishes(), success(5));
});
