const fmt = require('./format');

const BILL_NAMES = { open: '用餐中', settled: '已结算', void: '已作废' };
const BATCH_NAMES = { pending: '待接单', accepted: '已接单', completed: '已完成', cancelled: '已取消' };
const BATCH_KIND_NAMES = { opening: '开桌锅底', customer: '顾客点菜', staff: '店员代点', legacy: '旧版订单' };

function lines(items) {
    return (items || []).map((line) => ({
        ...line,
        priceText: fmt.yuan(line.price),
        subtotalText: fmt.yuan(line.subtotal),
    }));
}

function decorate(bill) {
    if (!bill) return null;
    const activePots = new Set((bill.pots || []).map((line) => line._id));
    const batches = (bill.batches || []).map((batch) => {
        const isCustom = batch.kind === 'staff' && batch.purpose === 'custom';
        const staffPot = batch.kind === 'staff' && batch.purpose === 'pot';
        return {
            ...batch, isCustom,
            kindText: isCustom ? '商家添加' : (staffPot ? '店员加锅' : (BATCH_KIND_NAMES[batch.kind] || '点菜')),
            statusText: isCustom && batch.status === 'accepted' ? '已入账' : (BATCH_NAMES[batch.status] || '待接单'),
            timeText: fmt.shortTime(batch.createdAt),
            canCancel: batch.status === 'pending' && [...activePots].some((id) => !(batch.items || []).some((line) => line._id === id)),
            items: lines(batch.items),
        };
    });
    const received = bill.received !== undefined ? bill.received : bill.settlement && bill.settlement.received;
    const reason = bill.reason || (bill.settlement && bill.settlement.reason) || '';
    const events = (bill.events || []).slice().reverse().map((event) => ({
        ...event,
        timeText: fmt.shortTime(event.createdAt),
        actorText: typeof event.actor === 'string' ? event.actor : ((event.actor && event.actor.name) || ''),
    }));
    return {
        ...bill,
        tableLabel: bill.tableName || (bill.table && (bill.table.name || bill.table.displayCode)) || bill.tableDisplayCode || bill.tableCode,
        statusText: bill.legacyLabel || BILL_NAMES[bill.status] || bill.status,
        totalText: fmt.yuan(bill.total),
        receivedText: bill.status === 'settled' ? fmt.yuan(received) : '',
        timeText: fmt.timeText(bill.closedAt || bill.settledAt || bill.createdAt || bill.openedAt),
        reason,
        pendingCount: batches.length ? batches.filter((batch) => batch.status === 'pending').length : (bill.pendingCount || 0),
        cartCount: (bill.cart || []).reduce((sum, item) => sum + item.qty, 0),
        fees: lines(bill.fees),
        pots: lines(bill.pots),
        batches,
        events,
        kitchenChanges: events.filter((event) => event.kind === 'amendment' && event.detail && event.detail.showInKitchen).slice(0, 10),
    };
}

function toFen(value) {
    const content = String(value).trim();
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(content)) return null;
    const [yuan, cents = ''] = content.split('.');
    return Number(yuan) * 100 + Number((cents + '00').slice(0, 2));
}

function requestId() {
    return 'shop-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

module.exports = { decorate, toFen, requestId };
