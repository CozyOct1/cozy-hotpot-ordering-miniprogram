const BusinessError = require('./business-error');
const core = require('./core');
const store = require('./db');
const model = require('./ledger-model');
const merchant = require('./merchant');
const notify = require('./merchant-notify');
const { transaction: cloudTransaction } = require('./merchant-db');

const SLOTS = 'dining_slots';
const BILLS = 'dining_bills';
const REQUESTS = 'dining_requests';
const OPEN = 'open';
const TABLE_ENDED = '这一桌已结束，请重新扫描桌码';

function requireScanIntent() {
    return process.env.HOTPOT_REQUIRE_SCAN_INTENT === '1';
}

let setup;

class MenuError extends BusinessError {}

function getDb() {
    const db = store.db();
    if (!setup || setup.db !== db) {
        setup = { db, ready: Promise.all([SLOTS, BILLS, REQUESTS].map(store.ensureCollection)) };
    }
    return setup.ready.then(() => db);
}

async function transaction(work) {
    // CloudBase accepts one operation at a time per transaction. Its SDK can wrap write conflicts.
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await cloudTransaction(work);
        } catch (error) {
            const conflict = error && (error.code === 'DATABASE_TRANSACTION_CONFLICT'
                || error.errCode === 'DATABASE_TRANSACTION_CONFLICT'
                || /\btransaction\s*conflict\b/i.test([error.message, error.errMsg].join(' ')));
            if (!conflict || attempt >= 3) throw error;
        }
    }
}

async function read(reader, collection, id) {
    try {
        const result = await reader.collection(collection).doc(id).get();
        const row = result && (Array.isArray(result.data) ? result.data[0] : result.data);
        return row ? { _id: id, ...row } : null;
    } catch (error) {
        const code = error && (error.code || error.errCode);
        const message = error && (error.message || error.errMsg) || String(error);
        if (['DOCUMENT_NOT_FOUND', 'DATABASE_DOCUMENT_NOT_EXIST', 'DATABASE_RECORD_NOT_EXIST'].includes(code)
            || /document with _id .+ does not exist/i.test(message)) return null;
        throw error;
    }
}

function write(reader, collection, id, data) {
    return reader.collection(collection).doc(id).set({ data });
}

function saveBill(reader, bill) {
    const { _id, ...data } = bill;
    return write(reader, BILLS, _id, data);
}

function tableCodeOf(p) {
    const code = core.cleanText(p.tableCode, 20);
    if (!core.isTableCodeValid(code) || code !== p.tableCode) throw new BusinessError('桌号无效，请重新扫描桌码', 'INVALID_TABLE');
    return code;
}

function billIdOf(p) {
    const id = String(p.billId || '');
    if (!/^bill_[0-9a-f]{24}$/.test(id)) throw new BusinessError('桌账编号不正确', 'INVALID_BILL');
    return id;
}

function customerKey(ctx) {
    if (!ctx.openid) throw new BusinessError('无法识别当前微信用户，请重新打开小程序');
    return model.keyOf([ctx.openid]);
}

function requestKey(p, scope, action, actor, optional = false) {
    const requestId = String(p.requestId || '');
    if (!requestId && optional) return '';
    if (!/^[A-Za-z0-9_-]{3,96}$/.test(requestId)) throw new BusinessError('操作编号无效，请刷新后重试');
    return model.keyOf([scope, action, actor, requestId]);
}

function remember(tx, key, bill, now, receipt = {}) {
    if (!key) return Promise.resolve();
    return write(tx, REQUESTS, key, { billId: bill._id, createdAt: now, ...receipt });
}

function findMember(bill, key) {
    return bill && bill.members.find((member) => member.key === key);
}

function ensureMember(bill, key) {
    const existing = findMember(bill, key);
    if (existing) return existing;
    const member = { key, label: '顾客 ' + (bill.members.length + 1) };
    bill.members.push(member);
    return member;
}

async function loadTable(code) {
    const table = await store.getTable(code);
    if (!table) throw new BusinessError('桌号不存在，请核对桌贴', 'TABLE_NOT_FOUND');
    return table;
}

function requireEnabled(table) {
    if (!table || table.enabled === false || table.archived === true) throw new BusinessError('这张桌台已停用', 'TABLE_DISABLED');
}

function customerData(table, bill, key, other = {}) {
    const member = findMember(bill, key);
    return { table: model.tablePreview(table), bill: model.publicBill(bill), participantLabel: member ? member.label : '', ...other };
}

async function rates(reader) {
    return model.coreFeeRows(await merchant.getFees(reader), 1);
}

async function customerView(p, ctx) {
    const db = await getDb();
    const code = tableCodeOf(p);
    const key = customerKey(ctx);
    const table = await loadTable(code);
    const boundId = p.billId ? billIdOf(p) : '';
    const slot = boundId ? null : await read(db, SLOTS, code);
    const billId = boundId || (slot && slot.billId);
    if (!billId) {
        requireEnabled(table);
        if (requireScanIntent() && p.intent !== 'scan') throw new BusinessError('请重新扫描桌码', 'SCAN_REQUIRED');
        return core.success(customerData(table, null, key, { fees: await rates(db), openToken: slot && slot.generation || 0 }));
    }
    if (!boundId && requireScanIntent() && p.intent !== 'scan') throw new BusinessError('请重新扫描桌码', 'SCAN_REQUIRED');
    const bill = await read(db, BILLS, billId);
    if (!bill || bill.tableCode !== code) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
    if (findMember(bill, key)) return core.success(customerData(table, bill, key));
    if (boundId || bill.status !== OPEN) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
    return transaction(async (tx) => {
        const current = await read(tx, BILLS, billId);
        if (!current || current.status !== OPEN) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
        if (!findMember(current, key)) {
            ensureMember(current, key);
            await saveBill(tx, current);
        }
        return core.success(customerData(table, current, key));
    });
}

function menuReader(reader) {
    const pending = new Map();
    return (collection, id) => {
        const key = collection + '/' + id;
        if (!pending.has(key)) pending.set(key, read(reader, collection, id));
        return pending.get(key);
    };
}

async function priceLine(get, raw, expectedPot, qty) {
    const dishId = core.cleanText(raw && raw.dishId, 128);
    if (!dishId) throw new MenuError('请选择菜品');
    const dish = await get('dishes', dishId);
    if (!dish || dish.enabled === false || dish.soldOut === true || dish.archived === true) {
        throw new MenuError('「' + (dish && dish.name || raw.name || '菜品') + '」已售罄或下架');
    }
    if (dish.perPerson || dish.categoryId === 'cat_extra' || model.isPot(dish) !== expectedPot) {
        throw new MenuError(expectedPot ? '开桌请选择锅底' : '锅底由店员在桌账中调整');
    }
    const category = dish.categoryId && await get('categories', dish.categoryId);
    if (!category || category.enabled === false || category.archived === true) {
        throw new MenuError('「' + dish.name + '」所在分类已下架');
    }
    try {
        return model.priceDish(dish, raw.specOptions, qty);
    } catch (error) {
        if (!(error instanceof BusinessError)) throw error;
        throw new MenuError(error.message);
    }
}

function rawItems(value) {
    if (!Array.isArray(value) || !value.length || value.length > core.MAX_ITEMS_PER_ORDER) {
        throw new BusinessError('请选择菜品，单次最多可提交 ' + core.MAX_ITEMS_PER_ORDER + ' 个条目');
    }
    return value;
}

function individualPots(lines) {
    if (lines.reduce((sum, item) => sum + item.qty, 0) > core.MAX_ITEMS_PER_ORDER) throw new BusinessError('单次锅底数量过多');
    return lines.flatMap((item) => Array.from({ length: item.qty }, (_, index) => ({
        ...model.withQty(item, 1), _id: index === 0 ? item._id : model.id('line'),
    })));
}

async function customerOpen(p, ctx) {
    await getDb();
    const code = tableCodeOf(p);
    const key = customerKey(ctx);
    const request = requestKey(p, code, 'open', key);
    const tableRef = await loadTable(code);
    if (requireScanIntent() && p.intent !== 'scan') throw new BusinessError('请重新扫描桌码', 'SCAN_REQUIRED');
    return transaction(async (tx) => {
        const now = Date.now();
        const table = await read(tx, 'tables', tableRef._id);
        const saved = await read(tx, REQUESTS, request);
        if (saved) return core.success(customerData(table || tableRef, await read(tx, BILLS, saved.billId), key));
        requireEnabled(table);
        const slot = await read(tx, SLOTS, code);
        const generation = slot && slot.generation || 0;
        if (!Number.isSafeInteger(p.openToken) || p.openToken !== generation) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
        if (slot && slot.billId) {
            const bill = await read(tx, BILLS, slot.billId);
            if (!bill || bill.status !== OPEN) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
            if (!findMember(bill, key)) {
                ensureMember(bill, key);
                await saveBill(tx, bill);
            }
            await remember(tx, request, bill, now);
            return core.success(customerData(table, bill, key, { reused: true }));
        }
        const persons = model.persons(p.persons);
        const get = menuReader(tx);
        const draft = rawItems(p.pots);
        const feeRates = await rates(tx);
        const priced = [];
        for (const item of draft) {
            priced.push(await priceLine(get, item, true, model.quantity(item && item.qty)));
        }
        const pots = individualPots(priced);
        const fees = feeRates.map((fee) => model.withQty(fee, persons));
        const openingTotal = model.cents(core.menuTotalOf(pots) + core.menuTotalOf(fees));
        if (p.openingTotal != null && model.cents(p.openingTotal) !== openingTotal) {
            return core.success(customerData(table, null, key, {
                fees: feeRates, openToken: generation, openingPots: priced, openingTotal,
                review: '开桌金额已更新，请核对后重新确认',
            }));
        }
        const billId = model.id('bill');
        const bill = {
            _id: billId, table: model.tablePreview(table), tableCode: code, status: OPEN,
            persons, fees, pots, cart: [], cartRevision: 0, revision: 1, batches: [], events: [], members: [],
            total: openingTotal, received: null, openedAt: now, updatedAt: now, closedAt: 0,
            openedKey: model.orderKey(now, billId), closedKey: '',
        };
        const { label } = ensureMember(bill, key);
        bill.batches.push(model.batch('opening', 'pot', pots.slice(), label, now));
        model.event(bill, 'open', label, label + '确认开桌', { persons, openingTotal }, now);
        await saveBill(tx, bill);
        await write(tx, SLOTS, code, { billId, generation });
        await remember(tx, request, bill, now);
        return core.success(customerData(table, bill, key));
    });
}

function mutateCustomer(action, run) {
    return async (p, ctx) => {
        await getDb();
        const code = tableCodeOf(p);
        const billId = billIdOf(p);
        const key = customerKey(ctx);
        const request = requestKey(p, billId, action, key);
        return transaction(async (tx) => {
            const bill = await read(tx, BILLS, billId);
            if (!bill || bill.tableCode !== code || !findMember(bill, key)) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
            const saved = await read(tx, REQUESTS, request);
            if (saved) {
                const receipt = saved.batchId ? { batchId: saved.batchId } : {};
                return core.success(customerData(bill.table, bill, key, receipt));
            }
            if (bill.status !== OPEN) throw new BusinessError(TABLE_ENDED, 'TABLE_ENDED');
            const now = Date.now();
            const actor = findMember(bill, key).label;
            const reply = await run({ p, bill, actor, now, tx });
            if (reply.changed) {
                model.touch(bill, now);
                await saveBill(tx, bill);
            }
            const receipt = reply.batchId ? { batchId: reply.batchId } : {};
            if (!reply.review) await remember(tx, request, bill, now, receipt);
            return core.success(customerData(bill.table, bill, key, reply.review ? { review: reply.review } : receipt));
        });
    };
}

async function changeCart({ p, bill, actor, now, tx }) {
    const raw = p.item || {};
    const key = p.key || raw.key || model.itemKey(raw.dishId, model.specOptions(raw.specOptions));
    const index = bill.cart.findIndex((item) => item.key === key);
    const previousItem = bill.cart[index];
    const previous = previousItem ? previousItem.qty : 0;
    const delta = p.remove === true ? -previous : model.integer(p.delta, -core.MAX_QTY_PER_ITEM, core.MAX_QTY_PER_ITEM, '菜品数量不正确');
    const qty = Math.max(previous + delta, 0);
    if (qty === previous) return { changed: false };
    if (qty === 0) {
        bill.cart.splice(index, 1);
        model.cartEvent(bill, actor, previous, 0, previousItem, now);
    } else {
        model.quantity(qty);
        const item = delta > 0 ? await priceLine(menuReader(tx), previousItem || raw, false, qty) : model.withQty(previousItem, qty);
        if (index >= 0) bill.cart[index] = { ...item, _id: previousItem._id };
        else {
            if (bill.cart.length >= core.MAX_ITEMS_PER_ORDER) throw new BusinessError('购物车菜品过多，请先发送一批');
            bill.cart.push(item);
        }
        model.cartEvent(bill, actor, previous, qty, item, now);
    }
    bill.cartRevision += 1;
    return { changed: true };
}

async function sendCart({ p, bill, actor, now, tx }) {
    if (p.cartRevision !== bill.cartRevision) return { review: '同桌顾客已更新购物车，请核对后重新发送' };
    if (!bill.cart.length) throw new BusinessError('购物车还没有待发送的菜');
    const get = menuReader(tx);
    const priced = [];
    for (const item of bill.cart) {
        try {
            priced.push(await priceLine(get, item, false, item.qty));
        } catch (error) {
            if (!(error instanceof MenuError)) throw error;
            priced.push(null);
        }
    }
    const gone = bill.cart.filter((_, index) => !priced[index]);
    const revised = bill.cart.filter((item, index) => priced[index] && priced[index].price !== item.price);
    if (gone.length || revised.length) {
        bill.cart = priced.flatMap((item, index) => item ? [{ ...item, _id: bill.cart[index]._id }] : []);
        bill.cartRevision += 1;
        const reason = [];
        if (gone.length) reason.push('已移除不可供应的菜品 ' + gone.map((item) => item.name).join('、'));
        if (revised.length) reason.push('已更新菜价 ' + revised.map((item) => item.name).join('、'));
        return { changed: true, review: reason.join('。') + '。请核对后重新发送' };
    }
    const entry = model.batch('customer', 'food', priced, actor, now);
    bill.batches.push(entry);
    bill.cart = [];
    bill.cartRevision += 1;
    model.event(bill, 'send', actor, actor + '发送了一批菜品', { batchId: entry._id }, now);
    // 订阅消息推送在事务外尽力而为，不阻塞点餐回执。
    notify.notifyNewOrder(bill, entry, now).catch(() => {});
    return { changed: true, batchId: entry._id };
}

async function merchantActor(ctx, role, reader) {
    const member = await ctx.requireRole(role, reader);
    const name = core.cleanText(member.name, 40) || (member.role === 'owner' ? '店主' : '店员');
    return { key: member.memberId || model.keyOf([member.openid || ctx.openid]), name };
}

function merchantReply(bill) {
    return core.success({ bill: model.publicBill(bill, true) });
}

function mutateMerchant(action, run, { requireRequestContext = false } = {}) {
    return async (p, ctx) => {
        await getDb();
        const billId = billIdOf(p);
        return transaction(async (tx) => {
            const actor = await merchantActor(ctx, 'staff', tx);
            if (action === 'settle' && p.actorId !== undefined && p.actorId !== actor.key) {
                throw new BusinessError('当前微信无法确认这笔结算', 'FORBIDDEN');
            }
            if (requireRequestContext) {
                if (typeof p.requestId !== 'string') throw new BusinessError('操作编号无效，请刷新后重试');
                if (!Number.isSafeInteger(p.revision) || p.revision < 1) throw new BusinessError('桌账版本无效，请刷新后重试');
            }
            const request = requestKey(p, billId, action, actor.key, !requireRequestContext);
            const bill = await read(tx, BILLS, billId);
            if (!bill) throw new BusinessError('桌账不存在');
            const saved = request ? await read(tx, REQUESTS, request) : null;
            if (saved) {
                if (action === 'staff_add_custom' && bill.status !== OPEN) {
                    return core.success({ bill: { _id: bill._id, status: bill.status } });
                }
                return merchantReply(bill);
            }
            if (bill.status !== OPEN) throw new BusinessError('这张桌账已结束');
            if (p.revision != null && p.revision !== bill.revision) throw new BusinessError('桌账已更新，请刷新后重试');
            const now = Date.now();
            const changed = await run({ p, bill, actor, now, tx });
            if (changed !== false) {
                model.touch(bill, now);
                await saveBill(tx, bill);
            }
            await remember(tx, request, bill, now);
            return merchantReply(bill);
        });
    };
}

function findBatch(bill, id) {
    const batch = bill.batches.find((entry) => entry._id === id);
    if (!batch) throw new BusinessError('这批菜品不存在');
    return batch;
}

function merchantEvent(bill, kind, actor, text, detail, now) {
    return model.event(bill, kind, actor.name, text, { ...detail, operatorId: actor.key }, now);
}

function recordAmendment(bill, batch, actor, text, detail, now) {
    return merchantEvent(bill, 'amendment', actor, text, {
        ...detail, batchId: batch._id, showInKitchen: batch.status === 'accepted' && batch.purpose !== 'custom',
    }, now);
}

async function merchantDetail(p, ctx) {
    await merchantActor(ctx, 'staff');
    const db = await getDb();
    const bill = await read(db, BILLS, billIdOf(p));
    if (!bill) throw new BusinessError('桌账不存在');
    if (bill.status !== OPEN) await merchantActor(ctx, 'owner');
    return merchantReply(bill);
}

function brief(bill) {
    const pending = bill.batches.filter((entry) => entry.status === 'pending');
    return {
        _id: bill._id, table: bill.table, tableCode: bill.tableCode, persons: bill.persons, status: bill.status,
        openedAt: bill.openedAt, updatedAt: bill.updatedAt, closedAt: bill.closedAt, total: bill.total,
        received: bill.received, reason: bill.reason || '', revision: bill.revision,
        pendingCount: pending.length,
        customerPendingCount: pending.filter((entry) => entry.kind === 'customer').length,
        openingPendingCount: pending.filter((entry) => entry.kind === 'opening').length,
        pendingCustomerBatchIds: pending.filter((entry) => entry.kind === 'customer').map((entry) => entry._id || ''),
        pendingOpeningBatchIds: pending.filter((entry) => entry.kind === 'opening').map((entry) => entry._id || ''),
    };
}

async function merchantList(p, ctx) {
    const status = p.status || OPEN;
    if (![OPEN, 'closed', 'settled', 'void', 'all'].includes(status)) throw new BusinessError('桌账状态不正确');
    await merchantActor(ctx, status === OPEN ? 'staff' : 'owner');
    const db = await getDb();
    const command = db.command;
    const dateFrom = p.dateFrom == null ? 0 : model.integer(p.dateFrom, 0, 9999999999999, '起始日期不正确');
    const dateTo = p.dateTo == null ? 9999999999999 : model.integer(p.dateTo, dateFrom, 9999999999999, '结束日期不正确');
    const sortField = status === OPEN || status === 'all' ? 'openedKey' : 'closedKey';
    const conditions = [command.gte(model.orderKey(dateFrom, '')), command.lte(model.orderKey(dateTo, '~'))];
    if (p.cursor) {
        if (!/^\d{13}:bill_[0-9a-f]{24}$/.test(p.cursor)) throw new BusinessError('分页位置不正确');
        conditions.push(command.lt(p.cursor));
    }
    const filter = { [sortField]: command.and(conditions) };
    if (status !== 'all' && status !== 'closed') filter.status = status;
    if (p.tableCode) filter.tableCode = tableCodeOf(p);
    const limit = p.limit == null ? 30 : model.integer(p.limit, 1, 99, '分页数量不正确');
    const response = await db.collection(BILLS).where(filter).orderBy(sortField, 'desc').limit(limit + 1).get();
    const rows = (response.data || []).slice(0, limit);
    const nextCursor = response.data && response.data.length > limit ? rows[rows.length - 1][sortField] : '';
    return core.success({ rows: rows.map(brief), nextCursor });
}

function acceptBatch({ p, bill, actor, now }) {
    const batch = findBatch(bill, p.batchId);
    if (batch.status === 'accepted') return false;
    if (batch.status !== 'pending') throw new BusinessError('取消的批次已结束');
    batch.status = 'accepted';
    batch.acceptedAt = now;
    batch.acceptedBy = actor.name;
    batch.updatedAt = now;
    merchantEvent(bill, 'accept', actor, actor.name + '已接单', { batchId: batch._id }, now);
    return true;
}

function cancelBatch({ p, bill, actor, now }) {
    const batch = findBatch(bill, p.batchId);
    if (batch.status === 'cancelled') return false;
    const ids = new Set(batch.items.filter((item) => item.isPot).map((item) => item._id));
    const pots = bill.pots.filter((item) => !ids.has(item._id));
    if (!pots.length) throw new BusinessError('桌账必须保留一份锅底，整桌取消请使用作废');
    bill.pots = pots;
    recordAmendment(bill, batch, actor, actor.name + '取消了整批菜品', {
        operation: 'cancel_batch', previous: batch.items.map(({ _id, name, qty }) => ({ _id, name, qty })),
        reason: core.cleanText(p.reason, 160),
    }, now);
    batch.status = 'cancelled';
    batch.cancelledAt = now;
    batch.cancelledBy = actor.name;
    batch.updatedAt = now;
    return true;
}

function changePersons({ p, bill, actor, now }) {
    const persons = model.persons(p.persons);
    const previous = bill.persons;
    if (persons === previous) return false;
    bill.persons = persons;
    bill.fees = bill.fees.map((item) => model.withQty(item, persons));
    merchantEvent(bill, 'persons', actor, actor.name + '将人数从 ' + previous + ' 位改为 ' + persons + ' 位', { previous, persons }, now);
    return true;
}

function cancelEmptyBatch(batch, actor, now) {
    if (batch.items.some((item) => item.qty > 0)) return;
    batch.status = 'cancelled';
    batch.cancelledAt = now;
    batch.cancelledBy = actor.name;
}

async function changePot({ p, bill, actor, now, tx }) {
    const mode = p.mode;
    if (!['add', 'replace', 'remove'].includes(mode)) throw new BusinessError('锅底操作不正确');
    const index = mode === 'add' ? -1 : bill.pots.findIndex((item) => item._id === p.lineId);
    if (mode !== 'add' && index < 0) throw new BusinessError('这份锅底已变更，请刷新');
    if (mode === 'remove' && bill.pots.length <= 1) throw new BusinessError('正常用餐需保留至少一份锅底');
    const previous = bill.pots[index];
    const qty = mode === 'add' ? model.quantity(p.item && p.item.qty || 1) : 1;
    const line = mode === 'remove' ? null : await priceLine(menuReader(tx), p.item || {}, true, qty);
    const replacement = line ? individualPots([line]) : [];
    let affected;
    if (previous) {
        affected = bill.batches.find((batch) => batch.status !== 'cancelled' && batch.items.some((item) => item._id === previous._id));
        if (!affected) throw new BusinessError('锅底批次已变更，请刷新');
        bill.pots.splice(index, 1, ...replacement);
        affected.items = affected.items.map((item) => item._id === previous._id ? model.withQty(item, 0) : item);
        affected.updatedAt = now;
    } else {
        bill.pots.push(...replacement);
    }
    const nextBatch = replacement.length ? model.batch('staff', 'pot', replacement, actor.name, now) : null;
    if (nextBatch) bill.batches.push(nextBatch);
    const text = mode === 'add' ? actor.name + '加了锅底「' + line.name + '」' : mode === 'replace'
        ? actor.name + '将锅底「' + previous.name + '」换为「' + line.name + '」' : actor.name + '撤掉了锅底「' + previous.name + '」';
    const change = { operation: mode + '_pot', previous: previous || null, next: replacement, nextBatchId: nextBatch && nextBatch._id || '' };
    if (affected) {
        recordAmendment(bill, affected, actor, text, change, now);
        cancelEmptyBatch(affected, actor, now);
    } else {
        merchantEvent(bill, 'pot', actor, text, change, now);
    }
    return true;
}

function changeQuantity({ p, bill, actor, now }) {
    const batch = findBatch(bill, p.batchId);
    if (batch.status === 'cancelled') throw new BusinessError('这批菜品已经取消');
    const index = batch.items.findIndex((item) => item._id === p.lineId);
    const item = batch.items[index];
    if (!item) throw new BusinessError('未找到该菜品');
    if (item.isPot) throw new BusinessError('请在锅底区域修改这一口锅');
    const qty = model.quantity(p.qty, 0);
    if (item.qty === qty) return false;
    const next = model.withQty(item, qty);
    batch.items[index] = next;
    batch.updatedAt = now;
    recordAmendment(bill, batch, actor, actor.name + '将「' + item.name + '」从 ' + item.qty + ' 份改为 ' + qty + ' 份', {
        operation: 'quantity', lineId: item._id, dishId: item.dishId, name: item.name,
        price: item.price, previous: item.qty, qty,
    }, now);
    cancelEmptyBatch(batch, actor, now);
    return true;
}

async function merchantAdd({ p, bill, actor, now, tx }) {
    const get = menuReader(tx);
    const items = [];
    for (const item of rawItems(p.items)) {
        items.push(await priceLine(get, item, false, model.quantity(item && item.qty)));
    }
    const batch = model.batch('staff', 'food', items, actor.name, now);
    bill.batches.push(batch);
    merchantEvent(bill, 'staff_send', actor, actor.name + '代点了一批菜品', { batchId: batch._id }, now);
    return true;
}

async function merchantAddCustom({ p, bill, actor, now, tx }) {
    const name = typeof p.name === 'string' ? core.cleanText(p.name, 61) : '';
    if (!name || name.length > 60) throw new BusinessError('请输入不超过 60 字的加项名称');
    const { amount } = p;
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 999999999) {
        throw new BusinessError('加项金额需为 1 至 999999999 分的整数');
    }
    const slot = await read(tx, SLOTS, bill.tableCode);
    if (!slot || slot.billId !== bill._id) throw new BusinessError('当前桌账已变化，请刷新');

    const lineId = model.id('line');
    const line = model.withQty({
        _id: lineId, key: lineId, name, dishId: '', categoryId: '', image: '',
        specLabel: '', specOptions: [], price: amount, isPot: false,
    }, 1);
    const batch = model.batch('staff', 'custom', [line], actor.name, now);
    Object.assign(batch, { status: 'accepted', acceptedAt: now, acceptedBy: actor.name });
    bill.batches.push(batch);
    merchantEvent(bill, 'staff_add_custom', actor, actor.name + '添加了「' + name + '」', {
        batchId: batch._id, lineId, name, amount,
    }, now);
    return true;
}

const mutateCustomItem = mutateMerchant('staff_add_custom', merchantAddCustom, { requireRequestContext: true });

async function addCustomItem(p, ctx) {
    try {
        return await mutateCustomItem(p, ctx);
    } catch (error) {
        if (error instanceof BusinessError && !error.code) throw new BusinessError(error.message, 'CUSTOM_ITEM_REJECTED');
        throw error;
    }
}

async function closeBill({ p, bill, actor, now, tx }, status) {
    if (p.revision !== bill.revision) throw new BusinessError('桌账已更新，请重新核对金额');
    const slot = await read(tx, SLOTS, bill.tableCode);
    if (!slot || slot.billId !== bill._id) throw new BusinessError('当前桌账已变化，请刷新');
    const reason = core.cleanText(p.reason, 160);
    const pending = bill.batches.filter((batch) => batch.status === 'pending');
    if (status === 'settled') {
        if (pending.length) throw new BusinessError('还有待接单的批次，请处理后结算');
        if (bill.cart.length && p.discardCart !== true) throw new BusinessError('购物车还有未发送的菜，请确认处理方式');
        const received = p.received == null ? bill.total : model.cents(p.received);
        if (received !== bill.total && !reason) throw new BusinessError('应收与实收不同时请填写原因');
        Object.assign(bill, { received, settledAt: now, settledBy: actor.name });
    } else {
        if (!reason) throw new BusinessError('请填写作废原因');
        Object.assign(bill, { voidedAt: now, voidedBy: actor.name });
    }
    merchantEvent(bill, status, actor, actor.name + (status === 'settled' ? '已结算' : '已作废桌账'), {
        reason, discardedCart: bill.cart,
    }, now);
    bill.cart = [];
    bill.cartRevision += 1;
    bill.status = status;
    bill.reason = reason;
    bill.closedAt = now;
    bill.closedKey = model.orderKey(now, bill._id);
    await write(tx, SLOTS, bill.tableCode, { billId: '', generation: slot.generation + 1 });
    return true;
}

module.exports = {
    'bill.view': customerView,
    'bill.open': customerOpen,
    'bill.cart': mutateCustomer('cart', changeCart),
    'bill.send': mutateCustomer('send', sendCart),
    'bill.list': merchantList,
    'bill.detail': merchantDetail,
    'bill.accept': mutateMerchant('accept', acceptBatch),
    'bill.cancelBatch': mutateMerchant('cancel_batch', cancelBatch),
    'bill.persons': mutateMerchant('persons', changePersons),
    'bill.pot': mutateMerchant('pot', changePot),
    'bill.quantity': mutateMerchant('quantity', changeQuantity),
    'bill.add': mutateMerchant('staff_add', merchantAdd),
    'bill.addCustom': addCustomItem,
    'bill.settle': mutateMerchant('settle', (args) => closeBill(args, 'settled')),
    'bill.void': mutateMerchant('void', (args) => closeBill(args, 'void')),
};
