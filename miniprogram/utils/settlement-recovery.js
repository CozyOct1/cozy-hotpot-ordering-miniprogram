const config = require('./config');

const KEY_PREFIX = 'hotpot_settlement_recovery_v1:';
const memory = new Map();

function actorId(identity) {
    const { role, memberId } = identity || {};
    return (role === 'owner' || role === 'staff') && /^[a-f0-9]{24}$/.test(memberId) ? memberId : '';
}

function keyFor(identity) {
    const actor = actorId(identity);
    const environment = config.HTTP_API_URL || config.ENV_ID;
    return actor && environment ? KEY_PREFIX + encodeURIComponent(environment) + ':' + actor : '';
}

function entriesFor(key) {
    if (!key) return {};
    if (memory.has(key)) return memory.get(key);
    try {
        const entries = wx.getStorageSync(key);
        return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {};
    } catch (error) { return {}; }
}

function save(key, entries) {
    try {
        wx.setStorageSync(key, entries);
        memory.delete(key);
    } catch (error) { memory.set(key, entries); }
}

function validEntry(entry, actor, billId) {
    const request = entry && entry.request;
    return request && request.actorId === actor && request.billId === billId
        && /^bill_[a-f0-9]{24}$/.test(billId) && /^[A-Za-z0-9_-]{3,96}$/.test(request.requestId)
        && Number.isInteger(request.revision) && Number.isInteger(request.received) && request.received >= 0;
}

function get(identity, billId) {
    const actor = actorId(identity);
    const entry = entriesFor(keyFor(identity))[billId];
    return actor && validEntry(entry, actor, billId) ? entry.request : null;
}

function list(identity) {
    const actor = actorId(identity);
    return Object.entries(entriesFor(keyFor(identity)))
        .filter(([billId, entry]) => validEntry(entry, actor, billId))
        .map(([billId, entry]) => ({ billId, tableLabel: entry.tableLabel || '桌账' }));
}

function remember(identity, request, tableLabel) {
    const key = keyFor(identity);
    const entry = { request, tableLabel };
    if (!key || !validEntry(entry, actorId(identity), request.billId)) return;
    save(key, { ...entriesFor(key), [request.billId]: entry });
}

function forget(identity, request) {
    const key = keyFor(identity);
    const entries = { ...entriesFor(key) };
    if (!key || entries[request.billId]?.request?.requestId !== request.requestId) return;
    delete entries[request.billId];
    save(key, entries);
}

module.exports = { actorId, get, list, remember, forget };
