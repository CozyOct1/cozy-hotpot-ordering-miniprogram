const assert = require('node:assert/strict');
const { test } = require('node:test');
const routes = require('../cloudfunctions/hotpot/lib/ledger');
const store = require('../cloudfunctions/hotpot/lib/db');
const merchant = require('../cloudfunctions/hotpot/lib/merchant');
const { memoryDb } = require('./ledger-memory-db');

const tableCode = '1001';
const potId = 'pot';
const foodId = 'food';
const guestA = { openid: 'guest-a' };
const guestB = { openid: 'guest-b' };

function roleContext(openid) {
    return { openid, requireRole: (role, reader) => merchant.requireRole(openid, role, reader) };
}

function fixture(options = {}) {
    const db = memoryDb({
        tables: [{ _id: 'table', code: tableCode, displayCode: '一号', enabled: true }],
        categories: [{ _id: 'cat_pot', enabled: true }, { _id: 'cat_food', enabled: true }],
        dishes: [
            { _id: potId, categoryId: 'cat_pot', name: '锅底', price: 1000, enabled: true },
            { _id: 'moved-pot', categoryId: 'cat_food', isPot: true, name: '换锅', price: 1700, enabled: true },
            { _id: foodId, categoryId: 'cat_food', name: '豆皮', price: 300, enabled: true },
            { _id: 'optional', categoryId: 'cat_food', name: '可选规格菜', price: 400, enabled: true,
                specs: [{ name: '口味', required: false, multi: false, options: [{ label: '辣', delta: 100 }] }] },
        ],
        merchant_access: [{ _id: 'team', owner: { openid: 'owner', name: '老板', role: 'owner' },
            staff: [{ openid: 'staff', name: '同事', role: 'staff' }] }],
    }, { throwOnNotFound: true, ...options });
    store.bind(db);
    return {
        db, owner: roleContext('owner'), staff: roleContext('staff'),
        guest: roleContext('guest-a'), call(action, payload, ctx = guestA) {
            return routes['bill.' + action](payload, ctx).then((result) => {
                assert.equal(result.ok, true);
                return result.data;
            });
        },
    };
}

const openPayload = (fields = {}) => ({ tableCode, openToken: 0, persons: 2,
    pots: [{ dishId: potId, qty: 1 }], requestId: 'open-request', ...fields });

test('simultaneous opening locks one headcount, one set of charges and one kitchen batch', async () => {
    const { call } = fixture({ wrapTransaction: true });
    const free = await call('view', { tableCode });
    assert.equal(free.openToken, 0);
    assert.deepEqual(free.fees.map((fee) => fee.price), [300, 100]);
    const review = await call('open', openPayload({ openingTotal: 1200 }));
    assert.match(review.review, /开桌金额已更新/);
    assert.equal(review.bill, null);
    assert.equal(review.openingTotal, 1800);
    const [a, b] = await Promise.all([
        call('open', openPayload({ openingTotal: 1800 })),
        call('open', openPayload({ persons: 3 }), guestB),
    ]);
    assert.equal(a.bill._id, b.bill._id);
    assert.equal(a.bill.persons, b.bill.persons);
    assert.equal(a.bill.total, 1000 + a.bill.persons * 400);
    assert.equal(a.bill.batches.length, 1);
    assert.equal(a.bill.batches[0].status, 'pending');
    assert.equal(a.bill.batches[0].kind, 'opening');
    assert.equal((await call('open', openPayload())).bill._id, a.bill._id);
    assert.notEqual(a.participantLabel, b.participantLabel);
    assert.equal(a.bill.members, undefined);
    assert.equal(a.table.displayCode, '一号');
});

test('cart edits compose and emit attribution, review prevents stale and repriced sends', async () => {
    const { call, db } = fixture();
    const { bill } = await call('open', openPayload());
    await call('view', { tableCode }, guestB);
    const scope = { tableCode, billId: bill._id };
    function add(id, actor) {
        return call('cart', { ...scope, requestId: id, delta: 1, item: { dishId: foodId } }, actor);
    }
    await Promise.all([add('add-a', guestA), add('add-b', guestB), add('add-a', guestA)]);
    const shared = (await call('view', scope, guestB)).bill;
    assert.equal(shared.cart[0].qty, 2);
    assert.equal(shared.events.filter((entry) => entry.kind === 'cart').length, 2);
    assert.equal(new Set(shared.events.filter((entry) => entry.kind === 'cart').map((entry) => entry.actor)).size, 2);
    const stale = await call('send', { ...scope, requestId: 'old-send', cartRevision: 0 });
    assert.match(stale.review, /购物车/);
    await db.collection('dishes').doc(foodId).update({ data: { price: 500 } });
    const reprice = await call('send', { ...scope, requestId: 'price-review', cartRevision: shared.cartRevision });
    assert.match(reprice.review, /已更新菜价/);
    assert.equal(reprice.bill.cartTotal, 1000);
    assert.equal(reprice.bill.batches.length, 1);
    const payload = { ...scope, requestId: 'final-send', cartRevision: reprice.bill.cartRevision };
    const [sent, duplicate] = await Promise.all([call('send', payload), call('send', payload)]);
    assert.equal(sent.batchId, duplicate.batchId);
    assert.equal(sent.bill.batches.length, 2);
    assert.equal(sent.bill.total, 2800);
    assert.equal(sent.bill.cart.length, 0);
    const again = await call('send', { ...payload, requestId: 'another-phone' }, guestB);
    assert.match(again.review, /购物车/);

    await add('after-send', guestA);
    const replay = await call('send', payload);
    assert.equal(replay.batchId, sent.batchId);
    assert.equal(replay.bill.cart[0].qty, 1);
    await db.collection('dishes').doc(foodId).update({ data: { soldOut: true } });
    const removed = await call('send', { ...scope, requestId: 'now-unavailable', cartRevision: replay.bill.cartRevision });
    assert.match(removed.review, /已移除不可供应/);
    assert.equal(removed.bill.cart.length, 0);
});

test('owner operates alone, staff edits prices from snapshots, kitchen changes remain auditable', async () => {
    const { call, db, owner, staff, guest } = fixture();
    const { bill } = await call('open', openPayload());
    const billId = bill._id;
    await assert.rejects(call('detail', { billId }, guest), /绑定商家/);
    await assert.rejects(call('list', { status: 'closed' }, staff), /只有店主/);
    const opening = bill.batches[0];
    await call('accept', { billId, batchId: opening._id, requestId: 'owner-accept' }, owner);
    await db.collection('shop_settings').doc('default').set({ data: { condiments: 800, tableware: 500 } });
    const persons = await call('persons', { billId, persons: 3 }, staff);
    assert.equal(persons.bill.total, 2200);
    await assert.rejects(call('pot', { billId, mode: 'remove', lineId: bill.pots[0]._id }, staff), /至少一份锅底/);
    const pot = await call('pot', { billId, mode: 'replace', lineId: bill.pots[0]._id, item: { dishId: 'moved-pot' } }, owner);
    assert.equal(pot.bill.pots[0].price, 1700);
    assert.equal(pot.bill.total, 2900);
    assert.equal(pot.bill.events.find((event) => event.kind === 'amendment').detail.showInKitchen, true);
    const auxiliary = { billId, requestId: 'staff-added', items: [{ dishId: 'optional', qty: 1, specOptions: [] }] };
    let added = (await call('add', auxiliary, staff)).bill;
    assert.equal((await call('add', auxiliary, staff)).bill.batches.length, added.batches.length);
    const batch = added.batches.at(-1);
    await call('accept', { billId, batchId: batch._id }, staff);
    await db.collection('dishes').doc('optional').update({ data: { price: 800 } });
    added = (await call('quantity', { billId, batchId: batch._id, lineId: batch.items[0]._id, qty: 2 }, staff)).bill;
    assert.equal(added.total, 3700);
    assert.equal(added.events.at(-1).detail.price, 400);
    assert.equal(added.events.at(-1).detail.showInKitchen, true);
    assert.notEqual(added.events.at(-1).detail.operatorId, 'staff');
    await assert.rejects(call('add', { billId, items: [{ dishId: 'optional', qty: 1, specOptions: [
        { group: '口味', label: '辣' }, { group: '口味', label: '辣' },
    ] }] }, staff), /同一规格/);
});

test('settlement gates pending batches and draft cart, preserves receipts and rejects old work', async () => {
    const { call, owner } = fixture({ wrapTransaction: true });
    let { bill } = await call('open', openPayload());
    const scope = { tableCode, billId: bill._id };
    const settle = (attributes) => call('settle', { billId: bill._id, requestId: 'settle-attempt', received: 1800,
        revision: bill.revision, ...attributes }, owner);
    await assert.rejects(settle(), /待接单/);
    await call('accept', { billId: bill._id, batchId: bill.batches[0]._id }, owner);
    const draft = { ...scope, item: { dishId: foodId }, delta: 1, requestId: 'draft-load' };
    bill = (await call('cart', draft)).bill;
    await assert.rejects(settle(), /未发送/);
    await assert.rejects(settle({ discardCart: true, received: 1700 }), /填写原因/);
    const settled = await settle({ discardCart: true, received: 1700, reason: '抹零' });
    assert.equal(settled.bill.received, 1700);
    assert.equal(settled.bill.total, 1800);
    assert.equal(settled.bill.status, 'settled');
    assert.deepEqual((await settle({ discardCart: true })).bill, settled.bill);
    assert.equal((await call('view', scope)).bill.status, 'settled');
    await assert.rejects(call('cart', { ...draft, requestId: 'stale-late-cart' }), /已结束/);
    await assert.rejects(call('open', openPayload({ requestId: 'stale-late-open' })), /已结束/);
    assert.equal((await call('open', openPayload())).bill._id, bill._id);
    const vacant = await call('view', { tableCode }, guestB);
    assert.equal(vacant.openToken, 1);
    const next = await call('open', openPayload({ openToken: 1 }), guestB);
    assert.notEqual(next.bill._id, bill._id);
    const voided = await call('void', { billId: next.bill._id, revision: next.bill.revision, reason: '扫错桌', requestId: 'void-next' }, owner);
    assert.equal(voided.bill.status, 'void');
    const list = await call('list', { status: 'closed', tableCode, limit: 1 }, owner);
    assert.equal(list.rows.length, 1);
    assert.ok(list.nextCursor);
    const second = await call('list', { status: 'closed', tableCode, limit: 1, cursor: list.nextCursor }, owner);
    assert.notEqual(list.rows[0]._id, second.rows[0]._id);
});
