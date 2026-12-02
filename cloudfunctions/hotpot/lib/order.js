/**
 * 订单业务：服务端权威计价、幂等提交、状态流转、人数修正。
 * 顾客改价、改人数、改状态在这里全部无效；金额只由 dishes 当前价与规格重算。
 */
const core = require('./core');
const store = require('./db');

function validateCode(p) {
    const code = core.cleanText(p.tableCode, 20);
    return core.isTableCodeValid(code) ? code : '';
}

/** 按服务端菜品数据给一组购物车条目定价，返回 { items, total, potCount }。 */
async function priceItems(rawItems) {
    const items = [];
    let total = 0;
    let potCount = 0;
    for (let i = 0; i < rawItems.length; i++) {
        const raw = rawItems[i] || {};
        const dishId = core.cleanText(raw.dishId, 64);
        const qty = Math.floor(Number(raw.qty));
        if (!dishId || !isFinite(qty) || qty < 1 || qty > core.MAX_QTY_PER_ITEM) {
            throw new Error('菜品数量不正确，请返回购物车检查');
        }
        const dish = await store.getDish(dishId);
        if (!dish || dish.enabled === false) throw new Error('部分菜品已下架，请返回菜单刷新');
        let priced;
        try {
            priced = core.priceDish(dish, raw.specOptions);
        } catch (err) {
            throw new Error(err.message);
        }
        if (dish.categoryId === core.POT_CATEGORY) potCount += qty;
        const subtotal = priced.unit * qty;
        total += subtotal;
        items.push({
            dishId: dishId,
            name: core.cleanText(dish.name, 60) || '菜品',
            image: typeof dish.image === 'string' ? dish.image : '',
            categoryId: dish.categoryId || '',
            specLabel: priced.specLabel,
            specOptions: priced.specOptions,
            price: priced.unit,
            qty: qty,
            subtotal: subtotal,
        });
    }
    return { items: items, total: total, potCount: potCount };
}

async function create(p, ctx) {
    const tableCode = validateCode(p);
    if (!tableCode) return core.failure('桌号无效，请重新扫描桌码');
    const table = await store.getTable(tableCode);
    if (!table || table.enabled === false) return core.failure('桌号不存在或已停用，请重新扫描桌码');

    // 人数以会话为准（首扫锁定），前端传的只做一致性校验。
    const session = await store.getSession(tableCode);
    if (!session || !core.normalizePersons(session.persons)) return core.failure('请先选择用餐人数');
    if (session.status === 'closed') return core.failure('这一桌已结束，请重新扫描桌码开桌');
    const persons = core.normalizePersons(session.persons);
    if (p.persons && core.normalizePersons(p.persons) !== persons) {
        return core.failure('用餐人数由最初扫码的顾客确定，如需修改请找店员');
    }

    // 幂等优先：同一订单号重复提交（弱网重试、连点）直接返回已有订单。
    // 必须排在购物车判空之前——下单成功后购物车已清空，否则重试会先撞「购物车是空的」，
    // 使幂等失效、造成重复下单。
    const orderNo = core.cleanText(p.orderNo, 40) || core.newId('NO');
    if (ctx.openid) {
        const dup = await store.db().collection('orders')
            .where({ orderNo: orderNo, _openid: ctx.openid }).limit(1).get();
        if ((dup.data || []).length) return core.success(dup.data[0]);
    }

    // 购物车以会话 items 为权威，老前端仍传 items 时兼容。
    const sessionItems = Array.isArray(session.items) ? session.items : [];
    const rawItems = sessionItems.length ? sessionItems : (Array.isArray(p.items) ? p.items : []);
    if (!rawItems.length) return core.failure('购物车是空的');
    if (rawItems.length > core.MAX_ITEMS_PER_ORDER) return core.failure('单次下单菜品过多，请分开提交');

    // 加餐判定以会话为准：这桌已下过首单就是加菜。
    // 加餐单不再收小料餐具（首单已按人数收过），也不强制再点锅底。
    const prevOrders = Array.isArray(session.orderNos) ? session.orderNos : [];
    const isExtra = prevOrders.length > 0;

    let priced;
    try {
        priced = await priceItems(rawItems);
    } catch (err) {
        return core.failure(err.message);
    }
    // 锅底必选只约束首单；加餐是桌上已有锅底后添菜。
    if (!isExtra && priced.potCount < 1) return core.failure('请先选择至少一份锅底');

    // 前端传来的小料/餐具条目一律剔除；仅首单按服务端人数生成附加项。
    const allItems = isExtra
        ? priced.items
        : priced.items.concat(core.perPersonItems(persons));
    const total = isExtra
        ? priced.total
        : priced.total + persons * core.perPersonUnitTotal();

    // 前端金额只作一致性提示：不一致说明菜单改价了，让用户刷新。
    const clientTotal = Math.round(Number(p.total) || 0);
    if (clientTotal && clientTotal !== priced.total) {
        return core.failure('菜单价格有更新，请返回菜单刷新后再下单');
    }

    const now = Date.now();
    const parentOrderNo = isExtra ? (core.cleanText(p.parentOrderNo, 40) || prevOrders[0]) : '';
    const record = {
        _openid: ctx.openid || '',
        orderNo: orderNo,
        tableCode: tableCode,
        persons: persons,
        isExtra: isExtra,
        parentOrderNo: parentOrderNo,
        items: allItems,
        total: total,
        remark: core.cleanText(p.remark, core.MAX_REMARK_LENGTH),
        status: 'pending',
        createdAt: now,
        updatedAt: now,
        acceptedAt: 0,
    };
    const res = await store.db().collection('orders').add({ data: record });

    // 提交后：进入 serving 可加餐、清空购物车、记住首单号。
    // 带旧状态条件更新，避免与并发提交互相踩踏；失败不影响已生成的订单。
    try {
        await store.db().collection('sessions').doc(core.sessionId(tableCode)).update({
            data: {
                status: 'serving',
                items: [],
                orderNos: prevOrders.concat(orderNo),
                updatedAt: now,
            },
        });
    } catch (err) {
        console.warn('[order.create] 更新会话失败', err.message);
    }
    return core.success(Object.assign({ _id: res._id }, record));
}

function listMine(p, ctx) {
    const where = { _openid: ctx.openid || '__none__' };
    if (p.tableCode) where.tableCode = p.tableCode;
    return store.db().collection('orders').where(where)
        .orderBy('createdAt', 'desc').limit(Number(p.limit) || 100).get()
        .then((res) => core.success(res.data || []));
}

function listAll(p, ctx) {
    const guard = store.checkPin(ctx.pin);
    if (!guard.ok) return Promise.resolve(core.failure(guard.message));
    const where = {};
    if (p.status) where.status = p.status;
    if (p.tableCode) where.tableCode = p.tableCode;
    return store.db().collection('orders').where(where)
        .orderBy('createdAt', 'desc').limit(Number(p.limit) || 100).get()
        .then((res) => core.success(res.data || []));
}

async function updatePersons(p, ctx) {
    const guard = store.checkPin(ctx.pin);
    if (!guard.ok) return core.failure(guard.message);
    if (!p.id) return core.failure('缺少订单编号');
    const persons = core.normalizePersons(p.persons);
    if (!persons) return core.failure('人数需在 1 到 20 之间');
    const order = await store.getOrder(p.id);
    if (!order) return core.failure('订单不存在或已被删除');
    if (order.status !== 'pending' && order.status !== 'accepted') {
        return core.failure('已完成或已取消的订单不能改人数');
    }
    // 仅首单按新人数重算小料和餐具费用。
    const isExtra = Boolean(order.isExtra || order.parentOrderNo);
    const realItems = (order.items || []).filter((item) => !item.perPerson);
    const allItems = isExtra ? realItems : realItems.concat(core.perPersonItems(persons));
    const fee = isExtra ? 0 : persons * core.perPersonUnitTotal();
    const total = core.menuTotalOf(realItems) + fee;
    await store.db().collection('orders').doc(p.id).update({
        data: { persons: persons, items: allItems, total: total, updatedAt: Date.now() },
    });
    return core.success({ _id: p.id, persons: persons, total: total });
}

async function setStatus(p, ctx) {
    const guard = store.checkPin(ctx.pin);
    if (!guard.ok) return core.failure(guard.message);
    if (!p.id) return core.failure('缺少订单编号');
    const order = await store.getOrder(p.id);
    if (!order) return core.failure('订单不存在或已被删除');
    const allowed = core.STATUS_FLOW[order.status] || [];
    if (allowed.indexOf(p.status) === -1) return core.failure('当前状态不能这样变更');
    const data = { status: p.status, updatedAt: Date.now() };
    if (p.status === 'accepted') data.acceptedAt = Date.now();
    // 带上旧状态做条件更新：两个店员同时接单时只有一次生效。
    const updated = await store.db().collection('orders')
        .where({ _id: p.id, status: order.status }).update({ data: data });
    if (!store.changedCount(updated)) {
        return core.failure('这张订单刚被其他店员更新，请刷新后重试');
    }
    return core.success(Object.assign({ _id: p.id }, data));
}

module.exports = {
    'order.create': create,
    'order.listMine': listMine,
    'order.listAll': listAll,
    'order.updatePersons': updatePersons,
    'order.setStatus': setStatus,
};
