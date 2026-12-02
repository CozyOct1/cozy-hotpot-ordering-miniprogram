const store = require('./store');
const fmt = require('./format');
const state = require('./state');

const PIN_KEY = 'hotpot_active_bill';
const POLL_MS = 3000;
const BACKOFF_MS = 6500;
const EMPTY_CONTEXT = { tableCode: '', billId: '' };
const STATUS_TEXT = { open: '用餐中', settled: '已结算', void: '已作废' };
const BATCH_STATUS = { pending: '待接单', accepted: '已接单', cancelled: '已取消' };
const BATCH_NAMES = { opening: '开桌锅底', staff: '店员代点', customer: '顾客发菜' };
const REPLAYABLE_WRITES = new Set(['bill.open', 'bill.cart', 'bill.send']);

let savedContext;
let requestSequence = 0;

function readContext() {
    if (savedContext) return savedContext;
    try { savedContext = wx.getStorageSync(PIN_KEY) || EMPTY_CONTEXT; } catch (error) { savedContext = EMPTY_CONTEXT; }
    return savedContext;
}

function remember(tableCode, billId) {
    const current = readContext();
    if (current.tableCode === tableCode && current.billId === billId) return;
    savedContext = { tableCode, billId };
    state.setTableCode(tableCode);
    try { wx.setStorageSync(PIN_KEY, savedContext); } catch (error) { /* 仍保留当前应用中的绑定。 */ }
}

function routeContext(options, allowFreshScan) {
    const explicitTable = fmt.parseTableFromOptions(options);
    const explicitBill = typeof (options || {}).billId === 'string' ? options.billId : '';
    const current = readContext();
    if (allowFreshScan && explicitTable && !explicitBill) {
        remember(explicitTable, '');
        return { tableCode: explicitTable, billId: '' };
    }
    if (explicitTable && explicitBill) return { tableCode: explicitTable, billId: explicitBill };
    const tableCode = explicitTable || current.tableCode || state.get().tableCode;
    return { tableCode, billId: current.tableCode === tableCode ? current.billId : '' };
}

function requestId() {
    requestSequence += 1;
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}_${requestSequence.toString(36)}`;
}

function route(page, tableCode, billId) {
    return `/pages/${page}/${page}?table=${encodeURIComponent(tableCode)}&billId=${encodeURIComponent(billId)}`;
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
        batches: (current.batches || []).slice().reverse().map((batch) => ({
            ...batch,
            name: batch.purpose === 'pot' && batch.kind === 'staff' ? '锅底调整' : (BATCH_NAMES[batch.kind] || '发菜'),
            statusText: BATCH_STATUS[batch.status] || batch.status,
            timeText: batch.createdAt ? fmt.timeText(batch.createdAt).slice(11) : '',
            items: (batch.items || []).map(lineView),
        })),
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

    function publish(data, isMutation) {
        if (destroyed || !data) return false;
        const bill = data.bill;
        if (billId && (!bill || bill._id !== billId)) return false;
        if (bill && Number(bill.revision) < revision) return false;
        if (bill) {
            billId = bill._id;
            revision = Number(bill.revision) || 0;
            const active = readContext();
            if (!active.tableCode || (active.tableCode === tableCode && (!active.billId || active.billId === billId))) {
                remember(tableCode, billId);
            }
            if (bill.status !== 'open') {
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
        if (isMutation || recovering || !sameSnapshot(previous, response)) {
            page.onBillView(response, { isMutation });
        }
        return true;
    }

    async function refresh() {
        if (destroyed || !foreground || !tableCode || pending) return;
        const epoch = readEpoch;
        if (inFlight && inFlight.epoch === epoch) return inFlight.promise;
        const read = { epoch };
        read.promise = (async () => {
            const args = billId ? { tableCode, billId } : { tableCode };
            const result = await call('bill.view', args);
            if (destroyed || !foreground || epoch !== readEpoch) return;
            if (result.error) {
                failures += 1;
                page.onBillError(failureText(result.error), result.error);
                return;
            }
            publish(result.data, false);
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

    function write(action, payload = {}) {
        if (destroyed) return Promise.resolve({ error: { message: '当前页面已关闭' } });
        if (closed) return Promise.resolve({ error: { message: '当前桌账已结束，请重新扫码' } });
        const oldBillId = billId;
        const args = { ...payload, tableCode, requestId: payload.requestId || requestId() };
        if (oldBillId) args.billId = oldBillId;
        // 无桌账编号的首次读取可能会加入同桌，完成后再确认开桌。
        const joining = !oldBillId && inFlight && inFlight.promise;
        readEpoch += 1;
        cancelPoll();
        pending += 1;
        let hasSnapshot = false;
        const next = writes.then(async () => {
            if (destroyed) return { error: { message: '当前页面已关闭' } };
            if (joining) await joining;
            if (destroyed) return { error: { message: '当前页面已关闭' } };
            if (closed) return { error: { message: '当前桌账已结束，请重新扫码' } };
            let result = await call(action, args);
            if (isNetworkError(result) && !destroyed && REPLAYABLE_WRITES.has(action)) {
                result = await call(action, args);
            }
            if (isNetworkError(result)) failures = Math.max(failures, 1);
            if (!result.error) hasSnapshot = publish(result.data, true);
            return result;
        });
        writes = next.catch(() => null).finally(() => {
            pending -= 1;
            if (!pending) schedule(hasSnapshot ? POLL_MS : 0);
        });
        return next;
    }

    function stop() {
        foreground = false;
        readEpoch += 1;
        cancelPoll();
    }

    return {
        write,
        refresh,
        start() { if (!closed && !destroyed) { foreground = true; schedule(0); } },
        stop,
        destroy() { destroyed = true; stop(); },
    };
}

function toast(message) {
    wx.showToast({ title: message, icon: 'none', duration: 2500 });
}

function scanAgain() {
    wx.scanCode({
        onlyFromCamera: true,
        success(result) {
            const code = fmt.parseTableFromScanResult(result);
            if (!code) { toast('请扫描桌上的点餐码'); return; }
            wx.reLaunch({ url: `/pages/index/index?table=${encodeURIComponent(code)}` });
        },
        fail(error) { if (!fmt.isScanCancelled(error)) toast('扫码失败，请重试'); },
    });
}

module.exports = { routeContext, route, connect, billView, billName, lineView, amounts, toast, scanAgain, failureText };
