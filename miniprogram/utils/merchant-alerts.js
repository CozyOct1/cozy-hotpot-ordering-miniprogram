function createTracker() {
    return { ready: false, entries: new Map() };
}

function resetTracker(tracker) {
    if (!tracker) return;
    tracker.ready = false;
    tracker.entries.clear();
}

function list(value) {
    return Array.isArray(value) ? value.filter(Boolean).map(String) : null;
}

function count(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
}

function tableLabelOf(bill) {
    const table = bill && bill.table;
    return (bill && (bill.tableLabel || (table && (table.name || table.displayCode)))) || (bill && bill.tableCode) || '桌台';
}

function trackBills(tracker, bills) {
    if (!tracker) return [];
    const next = new Map();
    const alerts = [];
    for (const bill of bills || []) {
        if (!bill || !bill._id) continue;
        const customerIds = list(bill.pendingCustomerBatchIds);
        const openingIds = list(bill.pendingOpeningBatchIds);
        const previous = tracker.entries.get(bill._id);
        let customerAdded = 0;
        let openingAdded = 0;
        let countAdded = 0;
        if (customerIds && openingIds) {
            const knownCustomer = previous && previous.customerIds ? previous.customerIds : new Set();
            const knownOpening = previous && previous.openingIds ? previous.openingIds : new Set();
            customerAdded = customerIds.filter((id) => !knownCustomer.has(id)).length;
            openingAdded = openingIds.filter((id) => !knownOpening.has(id)).length;
            next.set(bill._id, { customerIds: new Set(customerIds), openingIds: new Set(openingIds) });
        } else {
            const total = count(bill.pendingCount);
            const known = previous && typeof previous.total === 'number' ? previous.total : 0;
            countAdded = Math.max(0, total - known);
            next.set(bill._id, { total });
        }
        if (tracker.ready && (customerAdded || openingAdded || countAdded)) {
            alerts.push({
                billId: bill._id,
                tableCode: bill.tableCode || '',
                tableLabel: tableLabelOf(bill),
                customerAdded,
                openingAdded,
                countAdded,
            });
        }
    }
    tracker.entries = next;
    tracker.ready = true;
    return alerts;
}

function describeAlerts(alerts) {
    if (!Array.isArray(alerts) || !alerts.length) return '';
    if (alerts.length > 1) {
        const labels = alerts.map((alert) => alert.tableLabel || alert.tableCode || '桌台');
        const shown = labels.slice(0, 3).join('、') + (labels.length > 3 ? ' 等' : '');
        return alerts.length + ' 张桌有新点餐或加菜（' + shown + '）';
    }
    const alert = alerts[0];
    const label = alert.tableLabel || alert.tableCode || '桌台';
    if (alert.customerAdded && alert.openingAdded) return label + ' 已开桌并点了菜';
    if (alert.openingAdded) return label + ' 已开桌，等待接单';
    return label + ' 有新点餐或加菜';
}

function announce(message) {
    if (!message) return;
    try {
        if (typeof wx !== 'undefined' && typeof wx.vibrateLong === 'function') wx.vibrateLong({});
    } catch (error) { /* 设备不支持震动时仍显示提示 */ }
    try {
        if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
            wx.showToast({ title: message, icon: 'none', duration: 2500 });
        }
    } catch (error) { /* 忽略提示失败 */ }
}

module.exports = { createTracker, resetTracker, trackBills, describeAlerts, announce };
