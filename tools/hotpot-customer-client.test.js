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

function customerSession(t, context, respond) {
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
    let nextTimerId = 0;
    global.getApp = () => ({ ready: async () => undefined });
    global.wx = { getStorageSync: () => undefined, setStorageSync() {} };
    t.mock.method(global, 'setTimeout', (run, delay) => {
        const id = ++nextTimerId;
        scheduled.set(id, { run, delay });
        return id;
    });
    t.mock.method(global, 'clearTimeout', (id) => scheduled.delete(id));
    t.mock.method(store, 'service', respond);
    const connection = require('../miniprogram/utils/customer-bill').connect({
        onBillView: (data, meta) => views.push({ data, ...meta }),
        onBillError: (message) => errors.push(message),
    }, context);
    async function tick(delay) {
        const [id, timer] = scheduled.entries().next().value;
        assert.equal(timer.delay, delay);
        scheduled.delete(id);
        await timer.run();
    }
    return { connection, views, errors, scheduled, tick };
}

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
