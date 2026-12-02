const core = require('./core');
const store = require('./db');

const STATUS_LABELS = {
    pending: '旧版待接单',
    accepted: '旧版已接单',
    completed: '旧版已完成',
    cancelled: '旧版已取消',
};

function snapshot(record) {
    const items = (record.items || []).map((item, index) => ({
        _id: 'legacy-line-' + index,
        name: item.name,
        specLabel: item.specLabel || '',
        price: item.price,
        qty: item.qty,
        subtotal: item.subtotal === undefined ? item.price * item.qty : item.subtotal,
        isPot: item.categoryId === core.POT_CATEGORY,
        perPerson: item.perPerson === true,
    }));
    return {
        _id: record._id,
        tableCode: record.tableCode,
        persons: record.persons || 0,
        status: 'legacy',
        legacyLabel: STATUS_LABELS[record.status] || '旧版订单',
        orderNo: record.orderNo,
        createdAt: record.createdAt,
        total: record.total,
        fees: items.filter((item) => item.perPerson),
        pots: items.filter((item) => item.isPot),
        batches: [{
            _id: record._id,
            kind: 'legacy',
            status: record.status,
            createdAt: record.createdAt,
            items: items.filter((item) => !item.isPot && !item.perPerson),
        }],
        events: record.remark ? [{ _id: 'legacy-remark', text: record.remark, createdAt: record.createdAt }] : [],
    };
}

async function list(payload, ctx) {
    await ctx.requireRole('owner');
    const db = store.db();
    const command = db.command;
    const conditions = {};
    const tableCode = core.cleanText(payload.tableCode, 20);
    if (core.isTableCodeValid(tableCode)) conditions.tableCode = tableCode;
    const start = Number(payload.dateFrom);
    const end = Number(payload.dateTo);
    if (start && end) conditions.createdAt = command.and([command.gte(start), command.lte(end)]);
    else if (start) conditions.createdAt = command.gte(start);
    else if (end) conditions.createdAt = command.lte(end);
    const offset = Number.isSafeInteger(Number(payload.cursor)) ? Math.max(0, Number(payload.cursor)) : 0;
    const size = Math.min(100, Math.max(1, Math.floor(Number(payload.limit) || 25)));
    const result = await db.collection('orders').where(conditions).orderBy('createdAt', 'desc').orderBy('_id', 'desc').skip(offset).limit(size).get();
    const rows = (result.data || []).map(snapshot);
    return core.success({ rows, nextCursor: rows.length === size ? String(offset + size) : '' });
}

async function detail(payload, ctx) {
    await ctx.requireRole('owner');
    const id = core.cleanText(payload.billId, 80);
    const row = id && await store.getOrder(id);
    return row ? core.success({ bill: snapshot(row) }) : core.failure('未找到旧版订单');
}

module.exports = { 'bill.legacyList': list, 'bill.legacyDetail': detail };
