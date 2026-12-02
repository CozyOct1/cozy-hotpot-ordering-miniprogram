/**
 * 演示模式数据层：数据存本机，用于未配置云环境 ID 时跑通完整界面与流程。
 * 接口与 cloud-store 完全一致，页面只依赖 utils/store.js，切换后端无需改页面。
 */
const seed = require('./seed');
const config = require('./config');
const fmt = require('./format');
const domain = require('./domain');

const DB_KEY = 'hp_local_db';

// 人数/附加费/状态机规则统一来自 domain，与云函数同构，避免两种模式算错钱。
const normalizePersons = domain.normalizePersons;
const perPersonItems = domain.perPersonItems;
const PER_PERSON_ITEMS = domain.PER_PERSON_ITEMS;

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function emptyDb() {
    return {
        categories: clone(seed.CATEGORIES),
        dishes: clone(seed.DISHES),
        tables: clone(seed.TABLES),
        orders: [],
        sessions: [],
    };
}

function readDb() {
    try {
        const db = wx.getStorageSync(DB_KEY);
        if (db && Array.isArray(db.categories) && Array.isArray(db.dishes)) {
            if (!Array.isArray(db.sessions)) db.sessions = [];
            return db;
        }
    } catch (err) {
        // 读取失败时回退到示例数据
    }
    return writeDb(emptyDb());
}

function writeDb(db) {
    try {
        wx.setStorageSync(DB_KEY, db);
    } catch (err) {
        // 仅内存态，不阻断页面
    }
    return db;
}

function ok(data) {
    return Promise.resolve({ data: data, error: null });
}

function fail(message) {
    return Promise.resolve({ data: null, error: { message: message } });
}

function newId(prefix) {
    return prefix + '_' + Date.now().toString(36) + Math.floor(Math.random() * 10000).toString(36);
}

function init() {
    return Promise.resolve(readDb()).then(() => ({ mode: 'local' }));
}

function listCategories() {
    const list = readDb().categories.slice().sort((a, b) => (a.sort || 0) - (b.sort || 0));
    return ok(list);
}

function listDishes() {
    const list = readDb().dishes.slice().sort((a, b) => (a.sort || 0) - (b.sort || 0));
    return ok(list);
}

function listTables() {
    const list = readDb().tables.slice().sort((a, b) => (a.sort || 0) - (b.sort || 0));
    return ok(list);
}

function listOrders(query) {
    const q = query || {};
    let list = readDb().orders.slice();
    if (q.tableCode) list = list.filter((o) => o.tableCode === q.tableCode);
    if (q.status) list = list.filter((o) => o.status === q.status);
    if (q.mine) list = list.filter((o) => o._openid !== 'seed_other');
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (q.limit) list = list.slice(0, q.limit);
    return ok(list);
}

function findSession(db, tableCode) {
    return (db.sessions || []).find((s) => s.tableCode === tableCode) || null;
}

function sessionGet(tableCode) {
    const db = readDb();
    const code = String(tableCode || '').trim();
    if (!fmt.isValidTableCode(code)) return fail('桌号无效，请重新扫描桌码');
    const session = findSession(db, code);
    return ok({ session: session, exists: !!session });
}

function sessionStart(tableCode, personsValue) {
    const db = readDb();
    const code = String(tableCode || '').trim();
    if (!fmt.isValidTableCode(code)) return fail('桌号无效，请重新扫描桌码');
    if (!(db.tables || []).some((t) => t.code === code && t.enabled !== false)) {
        return fail('桌号不存在或已停用，请重新扫描桌码');
    }
    const persons = normalizePersons(personsValue);
    if (!persons) return fail('请选择 1 到 20 位用餐人数');
    let session = findSession(db, code);
    if (session && session.status !== 'closed' && normalizePersons(session.persons)) {
        // 幂等：这一桌这轮就餐已开，人数以首扫为准（空壳会话不算有效开桌）
        return ok({ session: clone(session), reused: true });
    }
    const fresh = {
        // 与云端 sess_<桌号> 同构：固定 ID 避免历史会话堆积，重开走覆盖。
        _id: 'sess_' + code,
        tableCode: code,
        persons: persons,
        status: 'ordering',
        items: [],
        orderNos: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        closedAt: 0,
    };
    if (session) {
        session = Object.assign(session, fresh);
    } else {
        db.sessions.push(fresh);
    }
    writeDb(db);
    return ok({ session: clone(fresh), reused: false });
}

function sessionSaveItems(tableCode, items) {
    const db = readDb();
    const code = String(tableCode || '').trim();
    const session = findSession(db, code);
    if (!session || session.status === 'closed') return fail('这一桌已结束，请重新扫描桌码开桌');
    const clean = (Array.isArray(items) ? items : []).map((it) => ({
        key: String(it.key || (it.dishId + '|' + (it.specLabel || ''))),
        dishId: String(it.dishId || ''),
        name: String(it.name || '菜品'),
        image: typeof it.image === 'string' ? it.image : '',
        specLabel: String(it.specLabel || ''),
        specOptions: Array.isArray(it.specOptions) ? it.specOptions : [],
        price: Math.max(0, Math.round(Number(it.price) || 0)),
        qty: Math.max(1, Math.min(99, Math.floor(Number(it.qty) || 1))),
    }));
    session.items = clean;
    session.updatedAt = Date.now();
    writeDb(db);
    return ok({ session: clone(session) });
}

function sessionReset(tableCode) {
    const db = readDb();
    const code = String(tableCode || '').trim();
    const session = findSession(db, code);
    if (session) {
        session.persons = 0;
        session.status = 'closed';
        session.items = [];
        session.orderNos = [];
        session.closedAt = Date.now();
        writeDb(db);
    }
    return ok({ reset: true });
}

function createOrder(payload) {
    if (!payload) return fail('提交参数无效');
    const db = readDb();
    const orderNo = payload.orderNo || fmt.makeOrderNo();
    // 与云端保持一致：同一单号重试不重复建单，桌号必须真实存在
    const existing = db.orders.find((o) => o.orderNo === orderNo && o._openid === 'local_customer');
    if (existing) return ok(existing);
    const tableCode = String(payload.tableCode || '').trim();
    if (!fmt.isValidTableCode(tableCode)) return fail('桌号无效，请重新扫描桌码');
    if (!(db.tables || []).some((t) => t.code === tableCode && t.enabled !== false)) {
        return fail('桌号不存在或已停用，请重新扫描桌码');
    }
    // 人数以这一桌会话为准（首扫锁定），前端传的只做一致性校验
    const session = findSession(db, tableCode);
    if (!session || !session.persons) return fail('请先选择用餐人数');
    if (session.status === 'closed') return fail('这一桌已结束，请重新扫描桌码开桌');
    const persons = normalizePersons(session.persons);
    if (!persons) return fail('请先选择用餐人数');
    if (payload.persons && normalizePersons(payload.persons) !== persons) {
        return fail('用餐人数由最初扫码的顾客确定，如需修改请找店员');
    }
    // 购物车同桌共享：以会话 items 为权威，老前端仍传 items 则兼容
    const sessionItems = Array.isArray(session.items) ? session.items : [];
    const rawItems = sessionItems.length ? sessionItems : (payload.items || []);
    if (!rawItems.length) return fail('购物车是空的');
    // 加餐判定以会话为准：这桌已下过首单就是加菜（小料餐具已随首单收取，不再收）
    const prevOrders = Array.isArray(session.orderNos) ? session.orderNos : [];
    const isExtra = prevOrders.length > 0;
    // 锅底必选只约束首单；加餐是桌上已有锅底后添菜
    const potCount = rawItems.reduce((sum, it) => {
        const dish = (db.dishes || []).find((d) => d._id === (it && it.dishId));
        return dish && dish.categoryId === 'cat_pot' ? sum + (Number(it.qty) || 0) : sum;
    }, 0);
    if (!isExtra && potCount < 1) return fail('请先选择至少一份锅底');
    // 与云端一致：附加项只按服务端人数生成且仅限首单，剔除前端传来的同类条目
    const realItems = rawItems.filter((item) => !item.perPerson).map((item) => ({
        ...item,
        subtotal: Number(item.subtotal) || Number(item.price) * Number(item.qty),
    }));
    const items = isExtra ? realItems : realItems.concat(perPersonItems(persons));
    const menuTotal = domain.menuTotalOf(realItems);
    const total = isExtra ? menuTotal : menuTotal + persons * domain.perPersonUnitTotal();
    const parentOrderNo = isExtra ? (String(payload.parentOrderNo || '').trim() || prevOrders[0]) : '';
    const order = {
        _id: newId('order'),
        _openid: 'local_customer',
        orderNo: orderNo,
        tableCode: tableCode,
        persons: persons,
        isExtra: isExtra,
        parentOrderNo: parentOrderNo,
        items: clone(items),
        total: total,
        remark: payload.remark || '',
        status: 'pending',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        acceptedAt: 0,
    };
    db.orders.push(order);
    session.status = 'serving';
    session.items = [];
    session.orderNos = prevOrders.concat(orderNo);
    session.updatedAt = Date.now();
    writeDb(db);
    return ok(order);
}

function updateOrderPersons(id, persons) {
    const db = readDb();
    const order = db.orders.find((o) => o._id === id);
    if (!order) return fail('订单不存在或已被删除');
    if (order.status !== 'pending' && order.status !== 'accepted') return fail('已完成或已取消的订单不能改人数');
    const n = normalizePersons(persons);
    if (!n) return fail('人数需在 1 到 20 之间');
    const isExtra = Boolean(order.isExtra || order.parentOrderNo);
    const realItems = (order.items || []).filter((item) => !item.perPerson);
    const items = isExtra ? realItems : realItems.concat(perPersonItems(n));
    const fee = isExtra ? 0 : n * domain.perPersonUnitTotal();
    order.persons = n;
    order.items = items;
    order.total = domain.menuTotalOf(realItems) + fee;
    order.updatedAt = Date.now();
    writeDb(db);
    return ok(order);
}

function setOrderStatus(id, status) {
    const db = readDb();
    const order = db.orders.find((o) => o._id === id);
    if (!order) return fail('订单不存在或已被删除');
    const allowed = config.STATUS_FLOW[order.status] || [];
    if (allowed.indexOf(status) === -1) return fail('当前状态不能变更为' + (config.STATUS_TEXT[status] || status));
    order.status = status;
    order.updatedAt = Date.now();
    if (status === 'accepted') order.acceptedAt = Date.now();
    writeDb(db);
    return ok(order);
}

function upsert(collection, payload, defaults) {
    const db = readDb();
    const list = db[collection];
    if (!list) return fail('数据集合不存在');
    if (payload && payload._id) {
        const index = list.findIndex((item) => item._id === payload._id);
        if (index === -1) return fail('记录不存在或已被删除');
        list[index] = { ...list[index], ...payload };
        writeDb(db);
        return ok(list[index]);
    }
    const record = { ...(defaults || {}), ...payload, _id: newId(collection.replace(/s$/, '')) };
    list.push(record);
    writeDb(db);
    return ok(record);
}

function remove(collection, id) {
    const db = readDb();
    const list = db[collection];
    const index = list.findIndex((item) => item._id === id);
    if (index === -1) return fail('记录不存在或已被删除');
    list.splice(index, 1);
    writeDb(db);
    return ok({ _id: id });
}

function saveCategory(payload) {
    if (!payload || !payload.name) return fail('请填写分类名称');
    return upsert('categories', payload, { sort: 99, enabled: true });
}

function removeCategory(id) {
    const db = readDb();
    if (db.dishes.some((dish) => dish.categoryId === id)) return fail('该分类下还有菜品，请先移走或删除菜品');
    return remove('categories', id);
}

function saveDish(payload) {
    if (!payload || !payload.name) return fail('请填写菜品名称');
    if (!payload.categoryId) return fail('请选择菜品分类');
    if (payload.price === undefined || payload.price === '' || Number(payload.price) < 0) return fail('请填写正确的价格');
    const next = { ...payload, price: Math.round(Number(payload.price)) };
    return upsert('dishes', next, { image: seed.IMAGE[payload.categoryId] || '', desc: '', tag: '', specs: [], sort: 99, enabled: true });
}

function removeDish(id) {
    return remove('dishes', id);
}

function saveTable(payload) {
    if (!payload || !payload.code) return fail('请填写桌号');
    const db = readDb();
    if (db.tables.some((t) => t.code === payload.code && t._id !== payload._id)) return fail('该桌号已存在');
    return upsert('tables', payload, { name: payload.code + ' 桌', seats: 4, sort: 99, enabled: true });
}

function removeTable(id) {
    return remove('tables', id);
}

function verifyAdmin(pin) {
    if (pin === config.DEMO_ADMIN_PIN) return ok({ ok: true, demo: true });
    return fail('口令不正确');
}

function bootstrap() {
    writeDb(emptyDb());
    return ok({ reset: true });
}

function exportData() {
    const db = readDb();
    return ok({
        exportedAt: fmt.timeText(Date.now()),
        shopName: config.SHOP_NAME,
        mode: 'local',
        categories: db.categories,
        dishes: db.dishes,
        tables: db.tables,
        orders: db.orders,
    });
}

function genTableQrcode() {
    return fail('生成桌码需要云环境：请先配置云开发环境 ID 并部署云函数');
}

module.exports = {
    init,
    listCategories,
    listDishes,
    listTables,
    listOrders,
    sessionGet,
    sessionStart,
    sessionSaveItems,
    sessionReset,
    createOrder,
    setOrderStatus,
    updateOrderPersons,
    saveCategory,
    removeCategory,
    saveDish,
    removeDish,
    saveTable,
    removeTable,
    verifyAdmin,
    bootstrap,
    exportData,
    genTableQrcode,
};
