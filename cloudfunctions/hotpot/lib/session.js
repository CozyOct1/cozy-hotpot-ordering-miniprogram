/**
 * 桌号就餐会话业务。
 * 会话是一桌一轮就餐的权威状态：人数由首扫锁定、购物车同桌共享、
 * 提交后转 serving 可加餐、店员结束后重新开放。
 */
const core = require('./core');
const store = require('./db');

function validateCode(p) {
    const code = core.cleanText(p.tableCode, 20);
    return core.isTableCodeValid(code) ? code : '';
}

/**
 * 开桌（幂等）。
 * 三个关键点：
 * 1. 复用只认「有人数且未结束」的会话 —— 避免复用店员重置后的空壳。
 * 2. 全新会话用自定义 _id 的 add 原子创建，并发首扫只有一个成功，保证「第一人说了算」。
 * 3. 重开已结束会话用带条件的原子更新，失败则回读复用，杜绝人数被并发覆盖。
 */
async function start(p) {
    const tableCode = validateCode(p);
    if (!tableCode) return core.failure('桌号无效，请重新扫描桌码');
    const table = await store.getTable(tableCode);
    if (!table || table.enabled === false) return core.failure('桌号不存在或已停用，请重新扫描桌码');
    const persons = core.normalizePersons(p.persons);
    if (!persons) return core.failure('请选择 1 到 20 位用餐人数');

    await store.ensureCollection('sessions');
    const id = core.sessionId(tableCode);
    const existing = await store.getSession(tableCode);
    if (existing && existing.status !== 'closed' && core.normalizePersons(existing.persons)) {
        return core.success({ session: existing, reused: true });
    }

    const now = Date.now();
    const fresh = Object.assign(core.emptySession(tableCode, now), { persons: persons });
    const withId = Object.assign({ _id: id }, fresh);

    if (!existing) {
        try {
            await store.db().collection('sessions').add({ data: withId });
            return core.success({ session: withId, reused: false });
        } catch (err) {
            // 并发首扫：另一个请求刚建好，回读并沿用它的人数。
            const raced = await store.getSession(tableCode);
            if (raced && raced.status !== 'closed' && core.normalizePersons(raced.persons)) {
                return core.success({ session: raced, reused: true });
            }
            // 极端情况：对手写入的是空壳，回读仍不可用，兜底重建。
            await store.db().collection('sessions').doc(id).set({ data: fresh });
            return core.success({ session: withId, reused: false });
        }
    }

    // 已存在但已结束：带条件原子重建。两个店员/顾客同时重开只有一个生效。
    let updated = await store.db().collection('sessions')
        .where({ _id: id, status: 'closed' }).update({ data: fresh });
    if (!store.changedCount(updated)) {
        // 兼容历史数据：reset 曾把会话重置为 ordering + persons=0 的空壳。
        updated = await store.db().collection('sessions')
            .where({ _id: id, persons: 0 }).update({ data: fresh });
    }
    if (store.changedCount(updated)) {
        return core.success({ session: withId, reused: false });
    }
    const raced = await store.getSession(tableCode);
    if (raced && raced.status !== 'closed' && core.normalizePersons(raced.persons)) {
        return core.success({ session: raced, reused: true });
    }
    return core.failure('开桌失败，请重试');
}

function get(p) {
    const tableCode = validateCode(p);
    if (!tableCode) return Promise.resolve(core.failure('桌号无效，请重新扫描桌码'));
    return store.getSession(tableCode).then((session) =>
        core.success({ session: session, exists: !!session })
    );
}

async function saveItems(p) {
    const tableCode = validateCode(p);
    if (!tableCode) return core.failure('桌号无效，请重新扫描桌码');
    const session = await store.getSession(tableCode);
    if (!session || session.status === 'closed' || !core.normalizePersons(session.persons)) {
        return core.failure('这一桌已结束，请重新扫描桌码开桌');
    }
    const rawItems = Array.isArray(p.items) ? p.items : [];
    if (rawItems.length > core.MAX_ITEMS_PER_ORDER) return core.failure('菜品过多，请精简后再点');
    const items = rawItems.slice(0, core.MAX_ITEMS_PER_ORDER).map(core.sanitizeSessionItem);
    await store.db().collection('sessions').doc(core.sessionId(tableCode)).update({
        data: { items: items, updatedAt: Date.now() },
    });
    return core.success({ session: Object.assign({}, session, { items: items }) });
}

async function reset(p, ctx) {
    const guard = store.checkPin(ctx.pin);
    if (!guard.ok) return core.failure(guard.message);
    const tableCode = validateCode(p);
    if (!tableCode) return core.failure('桌号无效');
    const session = await store.getSession(tableCode);
    if (!session) return core.success({ reset: true });
    // 语义固定为 closed：下次扫码走 start 的条件重建，不会复用空壳。
    await store.db().collection('sessions').doc(core.sessionId(tableCode)).update({
        data: Object.assign(core.emptySession(tableCode, Date.now()), { status: 'closed', closedAt: Date.now() }),
    });
    return core.success({ reset: true });
}

module.exports = {
    'session.get': get,
    'session.start': start,
    'session.saveItems': saveItems,
    'session.reset': reset,
};
