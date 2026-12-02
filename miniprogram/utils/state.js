/**
 * 统一应用状态容器 —— 全店唯一的客户端状态源。
 *
 * 【架构职责】
 * 1. 持有跨页面共享状态：桌号、人数、购物车、管理员口令、加餐上下文、运行模式。
 * 2. 提供派生数据的统一计算：菜品数、菜品金额、按人头的附加费、预估合计。
 * 3. 把「购物车变更 → 本地持久化 → 云端会话同步」收敛成一个原子操作，
 *    并对云端同步做串行化，避免快速连点时写入乱序。
 * 4. 提供订阅机制：页面接入后状态一变就自动 setData，不再各自在 onShow 手动同步。
 *
 * 【边界】
 * - 本模块只管客户端状态，不碰数据库实现；所有云端读写仍经 utils/store.js。
 * - 金额以「分」存整数，这里只做预估展示；下单金额始终由云函数权威重算。
 * - adminPin / extraContext 只在内存，不落本地缓存。
 */
const config = require('./config');
const fmt = require('./format');
const store = require('./store');

const KEY_TABLE = 'hp_table_code';
const KEY_CART = 'hp_cart';
const KEY_PERSONS = 'hp_persons';

function readStorage(key, fallback) {
    try {
        const value = wx.getStorageSync(key);
        return value === '' || value === undefined || value === null ? fallback : value;
    } catch (err) {
        return fallback;
    }
}

function writeStorage(key, value) {
    try { wx.setStorageSync(key, value); } catch (err) { /* 存储不可用时仅保留内存 */ }
}

function removeStorage(key) {
    try { wx.removeStorageSync(key); } catch (err) { /* ignore */ }
}

const cachedCart = readStorage(KEY_CART, []);

/** 唯一状态对象。外部一律通过下面的 getter / mutation 访问，不要直接改它。 */
let data = {
    shopName: config.SHOP_NAME,
    mode: 'local',
    tableCode: readStorage(KEY_TABLE, ''),
    // 人数以桌号会话为准，启动时不从本机恢复；这里固定为 0。
    persons: 0,
    cart: Array.isArray(cachedCart) ? cachedCart.slice() : [],
    adminPin: '',
    extraContext: null,
    // 本桌这一轮已下过首单（再下单都是加菜）：加餐单不再计小料餐具费。
    sessionOrdered: false,
};

// 清理历史遗留的人数缓存：人数由首扫顾客在云函数里锁定，本机缓存不再使用。
removeStorage(KEY_PERSONS);

function get() {
    return data;
}

// ---- 订阅：页面 via mapState 把状态映射成自己的 data 补丁 ----
const subscribers = [];

function notify() {
    // 复制一份再遍历，避免订阅者在回调里退订导致遍历错位。
    subscribers.slice().forEach((entry) => {
        try {
            if (typeof entry.owner.mapState !== 'function') return;
            const patch = entry.owner.mapState(data);
            if (patch && Object.keys(patch).length) entry.owner.setData(patch);
        } catch (err) {
            console.error('[state] 订阅者更新失败：', err);
        }
    });
}

/**
 * 订阅状态变化。页面需在 onUnload 里调用返回的取消函数。
 * 约定：页面实现 mapState(state) 返回要 setData 的字段补丁。
 */
function subscribe(owner) {
    const entry = { owner: owner };
    subscribers.push(entry);
    return function unsubscribe() {
        const index = subscribers.indexOf(entry);
        if (index >= 0) subscribers.splice(index, 1);
    };
}

// ---- 派生数据：所有金额/计数只在这里算一次 ----
function cartCount() {
    return data.cart.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
}

function cartTotal() {
    return data.cart.reduce(
        (sum, item) => sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0
    );
}

/** 小料 3 元/人 + 餐具 1 元/人 = 4 元/人。加餐单不收（首单已按人数收过），前端仅作预估。 */
function extraTotal() {
    if (data.sessionOrdered) return 0;
    return (data.persons || 1) * 400;
}

function grandTotal() {
    return cartTotal() + extraTotal();
}

/** 提交订单时把购物车裁剪成云函数需要的字段。 */
function orderItems() {
    return data.cart.map((item) => ({
        dishId: item.dishId,
        name: item.name,
        image: item.image,
        specLabel: item.specLabel,
        specOptions: item.specOptions || [],
        price: item.price,
        qty: item.qty,
    }));
}

/** 同步到同桌会话时保留的字段（含 key，供同桌各端还原步进器状态）。 */
function sessionItems() {
    return data.cart.map((item) => ({
        key: item.key,
        dishId: item.dishId,
        name: item.name,
        image: item.image,
        specLabel: item.specLabel,
        specOptions: item.specOptions,
        price: item.price,
        qty: item.qty,
    }));
}

// 云端同步串行队列：上一次写入完成后才发下一次，避免快速加减菜时后发先至。
let syncChain = Promise.resolve();

function syncSession() {
    const code = data.tableCode;
    if (!code) return Promise.resolve();
    const items = sessionItems();
    syncChain = syncChain
        .then(() => store.sessionSaveItems(code, items))
        .catch((err) => {
            console.warn('[state] 购物车同步会话失败：', (err && err.message) || err);
            return null;
        });
    return syncChain;
}

// ---- mutations：所有状态写入都要经过这里，保证持久化/广播/同步一致 ----

function setTableCode(code) {
    const next = code || '';
    if (next === data.tableCode) return;
    data.tableCode = next;
    writeStorage(KEY_TABLE, next);
    notify();
}

function setPersons(value) {
    const n = Math.floor(Number(value));
    // 保持既有约定：非法值回落到 1；首页「未开桌」用 setData 单独显示 0。
    const next = n >= 1 && n <= 20 ? n : 1;
    data.persons = next;
    writeStorage(KEY_PERSONS, next);
    notify();
    return next;
}

function setMode(mode) {
    if (mode === data.mode) return;
    data.mode = mode;
    notify();
}

function setAdminPin(pin) {
    data.adminPin = pin || '';
    notify();
}

function setExtraContext(context) {
    data.extraContext = context || null;
    notify();
}

/** 会话读到 orderNos 后同步「是否已下过首单」；开新桌时置 false。 */
function setSessionOrdered(ordered) {
    const next = ordered === true;
    if (next === data.sessionOrdered) return;
    data.sessionOrdered = next;
    notify();
}

/**
 * 替换购物车。
 * sync=true：用户增删改，广播 + 持久化 + 同步云端会话（原子操作）。
 * sync=false：从云端会话恢复到本机，只广播 + 持久化，不回写云端（否则多余往返）。
 */
function replaceCart(cart, sync) {
    data.cart = Array.isArray(cart) ? cart.slice() : [];
    writeStorage(KEY_CART, data.cart);
    notify();
    return sync ? syncSession() : Promise.resolve();
}

function commitCart(cart) {
    return replaceCart(cart, true);
}

function restoreCart(cart) {
    return replaceCart(cart, false);
}

function clearCart() {
    // 下单成功后云函数会清空会话 items。这里除了清本机，还要在同步队列尾部
    // 补一次空数组写入：确保此前若有在途的加菜同步，最终会话状态仍是干净的，
    // 避免"已下单的菜又被写回购物车"这种竞态。写入空数组是幂等且无害的。
    return replaceCart([], true);
}

module.exports = {
    get,
    subscribe,
    cartCount,
    cartTotal,
    extraTotal,
    grandTotal,
    orderItems,
    sessionItems,
    setTableCode,
    setPersons,
    setMode,
    setAdminPin,
    setExtraContext,
    setSessionOrdered,
    commitCart,
    restoreCart,
    clearCart,
    fmt,
};
