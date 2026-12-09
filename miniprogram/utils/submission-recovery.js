const PREFIX = 'hotpot_pending_send_';
const attempts = new Map();
const listeners = new Set();

function get(billId) {
    if (!billId) return null;
    if (!attempts.has(billId)) {
        let saved;
        try { saved = wx.getStorageSync(PREFIX + billId); } catch (error) { /* Storage is optional. */ }
        const valid = saved && saved.billId === billId && typeof saved.requestId === 'string'
            && saved.requestId && Number.isSafeInteger(saved.cartRevision);
        attempts.set(billId, valid ? saved : null);
    }
    return attempts.get(billId);
}

function save(attempt) {
    attempts.set(attempt.billId, attempt);
    try { wx.setStorageSync(PREFIX + attempt.billId, attempt); } catch (error) { /* Keep the in-memory attempt. */ }
    listeners.forEach((notify) => notify(attempt.billId, true));
}

function clear(attempt) {
    const current = get(attempt.billId);
    if (!current || current.requestId !== attempt.requestId) return;
    attempts.set(attempt.billId, null);
    try { wx.removeStorageSync(PREFIX + attempt.billId); } catch (error) { /* A saved request can be replayed. */ }
    listeners.forEach((notify) => notify(attempt.billId, false));
}

function subscribe(notify) {
    listeners.add(notify);
    return () => listeners.delete(notify);
}

module.exports = { get, save, clear, subscribe };
