const BusinessError = require('./business-error');
const crypto = require('crypto');
const core = require('./core');

function keyOf(parts) {
    return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function id(prefix) {
    return prefix + '_' + crypto.randomBytes(12).toString('hex');
}

function integer(value, min, max, message) {
    const number = Number(value);
    if (value === '' || value == null || !Number.isSafeInteger(number) || number < min || number > max) {
        throw new BusinessError(message);
    }
    return number;
}

function persons(value) {
    return integer(value, core.MIN_PERSONS, core.MAX_PERSONS, '人数需在 1 到 20 之间');
}

function quantity(value, min = 1) {
    return integer(value, min, core.MAX_QTY_PER_ITEM, '菜品数量不正确');
}

function cents(value) {
    return integer(value, 0, Number.MAX_SAFE_INTEGER, '金额不正确');
}

function coreFeeRows(settings, count) {
    return core.PER_PERSON_ITEMS.map((item, index) => {
        const price = cents(index === 0 ? settings.condiments : settings.tableware);
        return {
            _id: item.id, dishId: item.id, name: item.name, image: '', categoryId: 'cat_extra',
            specLabel: '', specOptions: [], price, qty: count, subtotal: price * count, perPerson: true,
        };
    });
}

function isPot(dish) {
    return dish.isPot === undefined ? dish.categoryId === core.POT_CATEGORY : dish.isPot === true;
}

function specOptions(incoming) {
    if (incoming == null) return [];
    if (!Array.isArray(incoming) || incoming.length > 480) throw new BusinessError('菜品规格不正确');
    return incoming.map((option) => ({
        group: core.cleanText(option && option.group, 40),
        label: core.cleanText(option && option.label, 40),
    }));
}

function itemKey(dishId, selections) {
    const sorted = selections.map(({ group, label }) => [group, label]);
    const compare = (a, b) => a < b ? -1 : (a > b ? 1 : 0);
    sorted.sort(([ag, al], [bg, bl]) => compare(ag, bg) || compare(al, bl));
    return keyOf([dishId, sorted]);
}

function priceDish(dish, incoming, qty) {
    const selections = specOptions(incoming);
    const chosen = new Map();
    for (const { group, label } of selections) {
        if (!group || !label) throw new BusinessError('菜品规格不正确');
        const labels = chosen.get(group) || new Set();
        if (labels.has(label)) throw new BusinessError('同一规格选项只能选择一次');
        labels.add(label);
        chosen.set(group, labels);
    }
    let price = cents(dish.price);
    const saved = [];
    const groups = Array.isArray(dish.specs) ? dish.specs : [];
    for (const group of groups) {
        const options = group && Array.isArray(group.options) ? group.options : [];
        if (!options.length) continue;
        const groupName = core.cleanText(group.name, 40);
        const selected = chosen.get(groupName) || new Set();
        const min = group.required === false || (group.multi && group.min === 0) ? 0 : (group.multi ? Number(group.min) || 1 : 1);
        const max = group.multi ? Math.min(Number(group.max) || options.length, options.length) : 1;
        if (selected.size < min || selected.size > max) {
            throw new BusinessError('「' + dish.name + '」的' + groupName + '可选择 ' + min + ' 到 ' + max + ' 项');
        }
        for (const option of options) {
            const label = core.cleanText(option.label, 40);
            if (!selected.has(label)) continue;
            price += option.delta == null ? 0 : integer(option.delta, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, '规格价格不正确');
            saved.push({ group: groupName, label });
            selected.delete(label);
        }
        if (selected.size) throw new BusinessError('「' + dish.name + '」的规格已更新，请重新选择');
        chosen.delete(groupName);
    }
    if (chosen.size) throw new BusinessError('「' + dish.name + '」的规格已更新，请重新选择');
    return {
        _id: id('line'), key: itemKey(dish._id, saved), dishId: dish._id, name: core.cleanText(dish.name, 60),
        categoryId: dish.categoryId || '', image: typeof dish.image === 'string' ? dish.image : '',
        specOptions: saved, specLabel: saved.map((selection) => selection.label).join(' / '),
        price: cents(price), qty, subtotal: cents(price * qty), isPot: isPot(dish),
    };
}

function withQty(item, qty) {
    return { ...item, qty, subtotal: cents(item.price * qty) };
}

function tablePreview(table) {
    return {
        _id: table._id, code: table.code, displayCode: table.displayCode || table.code,
        name: table.name || (table.displayCode || table.code) + ' 桌', seats: Number(table.seats) || 0,
        enabled: table.enabled !== false && table.archived !== true, sort: Number(table.sort) || 0,
    };
}

function cartEvent(bill, actor, previous, qty, item, now) {
    const delta = qty - previous;
    const action = qty === 0 ? '移除了' : (delta > 0 ? '加了' : '减了');
    return event(bill, 'cart', actor, actor + action + Math.abs(delta) + ' 份 ' + item.name, {
        dishId: item.dishId, specLabel: item.specLabel, previous, qty,
    }, now);
}

function event(bill, kind, actor, text, detail, now) {
    const entry = { _id: id('event'), kind, actor, text, detail: detail || {}, createdAt: now };
    bill.events.push(entry);
    if (kind === 'cart') {
        // 购物车动态供当前顾客查看。财务和出品变更记录完整保留。
        const cartEvents = bill.events.filter((item) => item.kind === 'cart');
        if (cartEvents.length > 80) bill.events = bill.events.filter((item) => item._id !== cartEvents[0]._id);
    }
    return entry;
}

function batch(kind, purpose, items, actor, now) {
    return { _id: id('batch'), kind, purpose, status: 'pending', items, actor, createdAt: now, updatedAt: now };
}

function total(bill) {
    const food = bill.batches.reduce((sum, entry) => {
        if (entry.status === 'cancelled') return sum;
        return sum + core.menuTotalOf(entry.items.filter((item) => !item.isPot));
    }, 0);
    return cents(food + core.menuTotalOf(bill.pots) + core.menuTotalOf(bill.fees));
}

function touch(bill, now) {
    bill.revision += 1;
    bill.updatedAt = now;
    bill.total = total(bill);
}

function orderKey(at, billId) {
    return String(at).padStart(13, '0') + ':' + billId;
}

function publicBill(bill, merchant = false) {
    if (!bill) return null;
    const { members, openedKey, closedKey, ...visible } = bill;
    if (!merchant) visible.events = visible.events.slice(-80).map(({ detail, ...entry }) => entry);
    return {
        ...visible,
        cartTotal: core.menuTotalOf(visible.cart),
        pendingCount: visible.batches.filter((entry) => entry.status === 'pending').length,
    };
}

module.exports = {
    keyOf, id, integer, persons, quantity, cents, coreFeeRows, isPot, specOptions, itemKey, priceDish,
    withQty, tablePreview, cartEvent, event, batch, touch, orderKey, publicBill,
};
