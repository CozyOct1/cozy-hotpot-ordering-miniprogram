/**
 * 云端数据访问层 —— 只负责数据库 I/O 与管理员口令校验，不含业务规则。
 * 业务规则见 core.js，编排与路由见 index.js。
 */
const crypto = require('crypto');
const core = require('./core');

let dbInstance = null;

function bind(db) {
    dbInstance = db;
}

function db() {
    if (!dbInstance) throw new Error('数据库未初始化');
    return dbInstance;
}

function sha256(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

/** 常量时间比较，避免通过响应时间猜口令；口令只存在云函数环境变量。 */
function checkPin(pin) {
    const expected = process.env.ADMIN_PIN;
    if (!expected) {
        return { ok: false, message: '云函数未配置 ADMIN_PIN 环境变量，请先在云开发控制台设置店员口令' };
    }
    const left = Buffer.from(sha256(pin));
    const right = Buffer.from(sha256(expected));
    if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
        return { ok: false, message: '口令不正确' };
    }
    return { ok: true };
}

async function ensureCollection(name) {
    try {
        await db().createCollection(name);
    } catch (err) {
        // 集合已存在时忽略
    }
}

/** 云数据库单次 get 上限 100 条（服务端），逐页取满，带总量上限防失控。 */
async function fetchAll(name, limitTotal) {
    const collected = [];
    const size = 100;
    let skip = 0;
    while (skip < (limitTotal || 500)) {
        const res = await db().collection(name).skip(skip).limit(size).get();
        const rows = res.data || [];
        collected.push.apply(collected, rows);
        if (rows.length < size) break;
        skip += size;
    }
    return collected;
}

async function upsert(name, payload, defaults) {
    if (payload && payload._id) {
        const id = payload._id;
        const data = Object.assign({}, payload);
        delete data._id;
        await db().collection(name).doc(id).update({ data: data });
        return { _id: id };
    }
    const data = Object.assign({}, defaults || {}, payload || {});
    delete data._id;
    const res = await db().collection(name).add({ data: data });
    return { _id: res._id };
}

async function getSession(tableCode) {
    try {
        const res = await db().collection('sessions').doc(core.sessionId(tableCode)).get();
        return res.data || null;
    } catch (err) {
        return null;
    }
}

async function getTable(tableCode) {
    const res = await db().collection('tables').where({ code: tableCode }).limit(1).get();
    return (res.data || [])[0] || null;
}

async function getDish(dishId) {
    try {
        return (await db().collection('dishes').doc(dishId).get()).data || null;
    } catch (err) {
        return null;
    }
}

async function getOrder(id) {
    try {
        return (await db().collection('orders').doc(id).get()).data || null;
    } catch (err) {
        return null;
    }
}

/** 条件更新返回受影响条数，供并发安全的幂等判断使用。 */
function changedCount(res) {
    return (res && res.stats && res.stats.updated) || (res && res.updated) || 0;
}

module.exports = {
    bind,
    db,
    sha256,
    checkPin,
    ensureCollection,
    fetchAll,
    upsert,
    getSession,
    getTable,
    getDish,
    getOrder,
    changedCount,
};
