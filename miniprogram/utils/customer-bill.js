const store = require('./store');
const fmt = require('./format');
const state = require('./state');

const PIN_KEY = 'hotpot_active_bill';
const BILL_ID_PATTERN = /^bill_[0-9a-f]{24}$/;
const POLL_MS = 3000;
const BACKOFF_MS = 6500;
const EMPTY_CONTEXT = Object.freeze({ tableCode: '', billId: '' });
const DEFINITIVE_CODES = new Set([
    'TABLE_ENDED', 'BILL_ENDED', 'TABLE_NOT_FOUND', 'TABLE_DISABLED',
    'INVALID_TABLE', 'INVALID_BILL', 'SCAN_REQUIRED',
]);
const DEFINITIVE_MESSAGES = new Set([
    '这一桌已结束，请重新扫描桌码', '桌号不存在，请核对桌贴', '这张桌台已停用',
    '桌号无效，请重新扫描桌码', '桌账编号不正确', '请重新扫描桌码',
]);
const STATUS_TEXT = { open: '用餐中', settled: '已结算', void: '已作废' };
const BATCH_STATUS = { pending: '待接单', accepted: '已接单', completed: '已完成', cancelled: '已取消' };
const BATCH_NAMES = { opening: '开桌锅底', staff: '店员代点', customer: '顾客发菜' };
const REPLAYABLE_WRITES = new Set(['bill.open', 'bill.cart', 'bill.send']);
const billWrites = new Map();

let savedContext;
let pendingOrdersContext;
let pendingMenuDish;
let scanSequence = 0;
let requestSequence = 0;

function removeStorage(key) {
    try { wx.removeStorageSync(key); } catch (error) { /* ignore */ }
}

function isValidBinding(value) {
    return Boolean(value && typeof value === 'object'
        && fmt.isValidTableCode(value.tableCode)
        && typeof value.billId === 'string' && BILL_ID_PATTERN.test(value.billId));
}

function readContext() {
    if (savedContext !== undefined) return savedContext;
    let stored;
    try { stored = wx.getStorageSync(PIN_KEY); } catch (error) { stored = null; }
    if (isValidBinding(stored)) {
        savedContext = { tableCode: stored.tableCode, billId: stored.billId };
    } else {
        savedContext = EMPTY_CONTEXT;
        if (stored) removeStorage(PIN_KEY);
    }
    return savedContext;
}

function remember(tableCode, billId) {
    if (!fmt.isValidTableCode(tableCode) || !BILL_ID_PATTERN.test(String(billId || ''))) return false;
    const current = readContext();
    if (current.tableCode === tableCode && current.billId === billId) return true;
    savedContext = { tableCode, billId };
    state.setTableCode(tableCode);
    try { wx.setStorageSync(PIN_KEY, savedContext); } catch (error) { /* 仍保留当前应用中的绑定。 */ }
    return true;
}

function clearBinding(match) {
    const current = readContext();
    if (match && (current.tableCode !== match.tableCode || current.billId !== match.billId)) return false;
    if (!current.tableCode && !current.billId) {
        removeStorage(PIN_KEY);
        return false;
    }
    savedContext = EMPTY_CONTEXT;
    state.setTableCode('');
    removeStorage(PIN_KEY);
    return true;
}

function isDefinitiveError(error) {
    if (!error) return false;
    if (DEFINITIVE_CODES.has(error.code)) return true;
    return error.code !== 'NETWORK' && DEFINITIVE_MESSAGES.has(error.message);
}

function routeContext(options, allowFreshScan) {
    const explicitTable = fmt.parseTableFromOptions(options);
    const explicitBill = typeof (options || {}).billId === 'string' ? options.billId : '';
    if (allowFreshScan && !explicitTable && fmt.hasTableOptions(options)) {
        return { ...EMPTY_CONTEXT, invalidScan: true };
    }
    if (allowFreshScan && explicitTable && !explicitBill) {
        return { tableCode: explicitTable, billId: '', scan: ++scanSequence };
    }
    if (explicitTable && explicitBill) return { tableCode: explicitTable, billId: explicitBill };
    if (explicitTable) return { ...EMPTY_CONTEXT };
    const current = readContext();
    return { tableCode: current.tableCode, billId: current.billId };
}

function requestId() {
    requestSequence += 1;
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}_${requestSequence.toString(36)}`;
}

function route(page, tableCode, billId, dishId) {
    const url = `/pages/${page}/${page}?table=${encodeURIComponent(tableCode)}&billId=${encodeURIComponent(billId)}`;
    return dishId ? `${url}&dish=${encodeURIComponent(dishId)}` : url;
}

function openMenu(dish) {
    const intent = { dish: dish || null };
    pendingMenuDish = intent;
    wx.switchTab({
        url: '/pages/order-entry/order-entry',
        fail() {
            if (pendingMenuDish === intent) pendingMenuDish = null;
            toast('暂时无法打开点餐，请重试');
        },
    });
}

function takeMenuIntent() {
    const intent = pendingMenuDish;
    pendingMenuDish = null;
    return intent;
}

function openOrders(tableCode, billId, onFailure, batchId) {
    const context = tableCode && billId ? { tableCode, billId, ...(batchId ? { batchId } : {}) } : null;
    pendingOrdersContext = context;
    wx.switchTab({
        url: '/pages/orders/orders',
        fail() {
            if (pendingOrdersContext === context) pendingOrdersContext = null;
            if (onFailure) onFailure();
            else toast('暂时无法打开订单，请重试');
        },
    });
}

function ordersContext() {
    const context = pendingOrdersContext;
    pendingOrdersContext = null;
    return context;
}

function lineView(line) {
    return {
        ...line,
        displayImage: fmt.dishPhoto(line),
        key: line.key || line._id || line.dishId,
        priceText: fmt.yuan(line.price),
        subtotalText: fmt.yuan(line.subtotal == null ? line.price * line.qty : line.subtotal),
    };
}

function amounts(lines) {
    return lines.reduce((result, line) => ({
        count: result.count + (Number(line.qty) || 0),
        total: result.total + (line.subtotal == null ? line.price * line.qty : line.subtotal),
    }), { count: 0, total: 0 });
}

function billName(table, tableCode) {
    return table && (table.name || table.displayCode) || (tableCode ? `${tableCode} 桌` : '当前桌台');
}

function billView(table, bill, tableCode) {
    const current = bill || {};
    const cart = (current.cart || []).map(lineView);
    const { count, total } = amounts(cart);
    const events = (current.events || []).slice().reverse().map((event) => ({
        ...event,
        timeText: event.createdAt ? fmt.timeText(event.createdAt).slice(11) : '',
    }));
    return {
        billId: current._id || '',
        tableName: billName(table, tableCode),
        persons: current.persons || 0,
        status: current.status || '',
        statusText: STATUS_TEXT[current.status] || '',
        open: current.status === 'open',
        cart,
        cartCount: count,
        cartRevision: current.cartRevision,
        cartTotalText: fmt.yuan(total),
        totalText: fmt.yuan(current.total),
        receivedText: current.received == null ? '' : fmt.yuan(current.received),
        fees: (current.fees || []).map(lineView),
        pots: (current.pots || []).map(lineView),
        events,
        batches: (current.batches || []).slice().reverse().map((batch) => {
            const isCustom = batch.kind === 'staff' && batch.purpose === 'custom';
            const staffPot = batch.kind === 'staff' && batch.purpose === 'pot';
            return {
                ...batch, isCustom,
                name: isCustom ? '商家添加' : (staffPot ? '锅底调整' : (BATCH_NAMES[batch.kind] || '发菜')),
                statusText: isCustom && batch.status === 'accepted' ? '已入账' : (BATCH_STATUS[batch.status] || batch.status),
                timeText: batch.createdAt ? fmt.timeText(batch.createdAt).slice(11) : '',
                items: (batch.items || []).map(lineView),
            };
        }),
    };
}

function failureText(error) {
    return error && error.message || '连接桌台失败，请稍后再试';
}

function isNetworkError(result) {
    return result.error && result.error.code === 'NETWORK';
}

async function call(action, payload) {
    try {
        await getApp().ready();
        return await store.service(action, payload);
    } catch (error) {
        return { data: null, error };
    }
}

function sameSnapshot(previous, current) {
    if (!previous || previous.participantLabel !== current.participantLabel
        || JSON.stringify(previous.table) !== JSON.stringify(current.table)) return false;
    if (previous.bill || current.bill) {
        const { bill } = current;
        return Boolean(previous.bill && bill && Number.isInteger(bill.revision)
            && previous.bill.revision === bill.revision && previous.bill.status === bill.status);
    }
    return previous.openToken === current.openToken && JSON.stringify(previous.fees) === JSON.stringify(current.fees);
}

function connect(page, context) {
    const tableCode = context.tableCode || '';
    let scan = context.scan;
    const scanOrigin = Boolean(context.scan);
    let scanIntent = Boolean(context.scan);
    let scanExpired = false;
    let billId = context.billId || '';
    let revision = -1;
    let foreground = false;
    let destroyed = false;
    let closed = false;
    let readEpoch = 0;
    let timer;
    let inFlight;
    let pending = 0;
    let writes = Promise.resolve();
    let failures = 0;
    let response;

    function publish(data, action, payload) {
        if (destroyed || !data) return false;
        const bill = data.bill;
        if (billId && (!bill || bill._id !== billId)) return false;
        if (bill && Number(bill.revision) < revision) return false;
        if (scan) {
            if (scan !== scanSequence) return false;
            if (!data.table || data.table.code !== tableCode || data.table.enabled === false) {
                failures += 1;
                page.onBillError('这张桌台不可用，请核对桌贴', null, { definitive: false });
                return false;
            }
            scan = undefined;
            if (bill) {
                if (bill.status === 'open') remember(tableCode, bill._id);
                else clearBinding({ tableCode, billId: bill._id });
            } else {
                // 主动扫码到空桌不持久化桌号；同时清掉上一张桌的旧绑定。
                clearBinding();
            }
        }
        if (bill) {
            billId = bill._id;
            revision = Number(bill.revision) || 0;
            if (bill.status === 'open') {
                if (scanIntent) {
                    remember(tableCode, billId);
                    scanIntent = false;
                }
            } else {
                // 已结算/作废的旧账只在本次连接内查看，下次普通启动回到扫码入口。
                clearBinding({ tableCode, billId });
                closed = true;
                foreground = false;
                cancelPoll();
            }
        }
        const previous = response;
        const recovering = failures > 0;
        failures = 0;
        response = { ...previous, ...data };
        if (data.review === undefined) delete response.review;
        if (data.openingPots === undefined) delete response.openingPots;
        if (action || recovering || !sameSnapshot(previous, response)) {
            page.onBillView(response, action ? { isMutation: true, action, payload } : { isMutation: false });
        }
        return true;
    }

    async function refresh() {
        if (destroyed || !foreground || !tableCode || pending) return;
        if (!billId && (!scanIntent || scanExpired)) return;
        const epoch = readEpoch;
        if (inFlight && inFlight.epoch === epoch) return inFlight.promise;
        const read = { epoch };
        read.promise = (async () => {
            const args = billId ? { tableCode, billId } : { tableCode, intent: 'scan' };
            const result = await call('bill.view', args);
            if (destroyed || !foreground || epoch !== readEpoch) return;
            if (result.error) {
                failures += 1;
                const scanContext = scanOrigin && !billId;
                if (!scanContext && isDefinitiveError(result.error)) {
                    clearBinding({ tableCode, billId });
                    closed = true;
                    foreground = false;
                    cancelPoll();
                    page.onBillError(failureText(result.error), result.error, { definitive: true });
                    return;
                }
                page.onBillError(failureText(result.error), result.error, { definitive: false });
                return;
            }
            publish(result.data);
        })();
        inFlight = read;
        try { await read.promise; } finally {
            if (inFlight === read) inFlight = null;
        }
    }

    function cancelPoll() {
        clearTimeout(timer);
        timer = null;
    }

    function schedule(delay) {
        cancelPoll();
        if (!foreground || destroyed || !tableCode) return;
        const scheduled = setTimeout(async () => {
            await refresh();
            if (timer === scheduled) schedule(failures ? BACKOFF_MS : POLL_MS);
        }, delay);
        timer = scheduled;
    }

    function write(action, payload = {}, { replay = false } = {}) {
        const replaySend = replay && action === 'bill.send' && Boolean(payload.requestId && billId);
        if (destroyed) return Promise.resolve({ error: { message: '当前页面已关闭' } });
        if (closed && !replaySend) return Promise.resolve({ error: { message: '当前桌账已结束，请重新扫码' } });
        const oldBillId = billId;
        const args = { ...payload, tableCode, requestId: payload.requestId || requestId() };
        if (oldBillId) args.billId = oldBillId;
        else if (scanIntent) args.intent = 'scan';
        const keepQueued = action === 'bill.cart' && Boolean(oldBillId);
        const queueKey = oldBillId && (action === 'bill.cart' || action === 'bill.send') ? oldBillId : '';
        // 无桌账编号的首次读取可能会加入同桌，完成后再确认开桌。
        const joining = !oldBillId && inFlight && inFlight.promise;
        readEpoch += 1;
        cancelPoll();
        pending += 1;
        let hasSnapshot = false;
        const previous = (queueKey && billWrites.get(queueKey)) || writes;
        const next = previous.then(async () => {
            if (destroyed && !keepQueued) return { error: { message: '当前页面已关闭' } };
            if (joining) await joining;
            if (destroyed && !keepQueued) return { error: { message: '当前页面已关闭' } };
            if (closed && !replaySend) return { error: { message: '当前桌账已结束，请重新扫码' } };
            let result = await call(action, args);
            if (isNetworkError(result) && (!destroyed || keepQueued) && REPLAYABLE_WRITES.has(action)) {
                result = await call(action, args);
            }
            if (isNetworkError(result)) failures = Math.max(failures, 1);
            if (result.error && !(scanOrigin && !billId) && isDefinitiveError(result.error)) {
                clearBinding({ tableCode, billId: oldBillId || billId });
            }
            if (!result.error) hasSnapshot = publish(result.data, action, payload);
            return result;
        });
        const queued = next.catch(() => null).finally(() => {
            if (queueKey && billWrites.get(queueKey) === queued) billWrites.delete(queueKey);
            pending -= 1;
            if (!pending) schedule(hasSnapshot ? POLL_MS : 0);
        });
        writes = queued;
        if (queueKey) billWrites.set(queueKey, queued);
        return next;
    }

    function stop() {
        foreground = false;
        readEpoch += 1;
        cancelPoll();
        if (scanOrigin && !billId) scanExpired = true;
    }

    return {
        write,
        refresh,
        start() {
            if (closed || destroyed) return;
            if (tableCode && !billId && (scanExpired || !scanIntent)) {
                page.onBillError('请重新扫描桌码', { code: 'SCAN_REQUIRED', message: '请重新扫描桌码' }, {
                    scanExpired: true, definitive: false,
                });
                return;
            }
            foreground = true;
            schedule(0);
        },
        stop,
        destroy() { destroyed = true; stop(); },
    };
}

function toast(message) {
    wx.showToast({ title: message, icon: 'none', duration: 2500 });
}

function scanAgain(openTable, dishId) {
    const navigate = typeof openTable === 'function' ? openTable : url => wx.reLaunch({ url });
    wx.scanCode({
        onlyFromCamera: true,
        success(result) {
            const code = fmt.parseTableFromScanResult(result);
            if (!code) { toast('请扫描桌上的点餐码'); return; }
            const url = dishId ? route('index', code, '', dishId) : `/pages/index/index?table=${encodeURIComponent(code)}`;
            navigate(url);
        },
        fail(error) { if (!fmt.isScanCancelled(error)) toast('扫码失败，请重试'); },
    });
}

module.exports = {
    routeContext, route, requestId, openMenu, takeMenuIntent, openOrders, ordersContext,
    connect, billView, billName, lineView, amounts, toast, scanAgain, failureText,
};
