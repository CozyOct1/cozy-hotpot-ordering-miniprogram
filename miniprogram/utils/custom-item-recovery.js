const config = require('./config');
const { actorId } = require('./settlement-recovery');

const PREFIX = 'hotpot_custom_item_v1:';
const fallback = new Map();

function storageKey(identity, billId) {
    const actor = actorId(identity);
    const runtime = config.HTTP_API_URL || config.ENV_ID;
    return actor && runtime && /^bill_[a-f0-9]{24}$/.test(billId)
        ? PREFIX + encodeURIComponent(runtime) + ':' + actor + ':' + billId : '';
}

function validRequest(request, billId) {
    return request && request.billId === billId
        && typeof request.requestId === 'string' && /^[A-Za-z0-9_-]{3,96}$/.test(request.requestId)
        && Number.isSafeInteger(request.revision) && request.revision >= 1
        && typeof request.name === 'string' && request.name.trim() && request.name.length <= 60
        && Number.isSafeInteger(request.amount) && request.amount >= 1 && request.amount <= 999999999;
}

function get(identity, billId) {
    const key = storageKey(identity, billId);
    if (!key) return null;
    let entry;
    try { entry = fallback.has(key) ? fallback.get(key) : wx.getStorageSync(key); } catch (error) { return null; }
    return entry && entry.actorId === actorId(identity) && validRequest(entry.request, billId) ? entry.request : null;
}

function remember(identity, request) {
    const key = storageKey(identity, request.billId);
    if (!key || !validRequest(request, request.billId)) return null;
    const current = get(identity, request.billId);
    if (current) return current;
    const entry = { actorId: actorId(identity), request };
    try {
        wx.setStorageSync(key, entry);
        fallback.delete(key);
    } catch (error) {
        fallback.set(key, entry);
    }
    return request;
}

function forget(identity, request) {
    const key = storageKey(identity, request.billId);
    const current = get(identity, request.billId);
    if (!current || current.requestId !== request.requestId) return;
    try {
        wx.removeStorageSync(key);
        fallback.delete(key);
    } catch (error) {
        fallback.set(key, null);
    }
}

module.exports = { get, remember, forget };
