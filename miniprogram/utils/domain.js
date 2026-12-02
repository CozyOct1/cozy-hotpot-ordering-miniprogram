/**
 * 前端领域规则 —— 与云函数 cloudfunctions/hotpot/lib/core.js 同构。
 *
 * 【同构约定】云函数部署是独立单元，无法 require 小程序目录，因此两处各存一份；
 * 修改任一处必须同步另一处。抽出人数/附加费/状态机等纯规则，让 cloud-store
 * 与 local-store 共用，避免「演示模式」与「云端模式」规则漂移。
 * 金额一律以「分」存整数。
 */
const MAX_ITEMS_PER_ORDER = 60;
const MAX_QTY_PER_ITEM = 99;
const MAX_REMARK_LENGTH = 120;
const MIN_PERSONS = 1;
const MAX_PERSONS = 20;
const POT_CATEGORY = 'cat_pot';

const STATUS_TEXT = {
    pending: '待接单',
    accepted: '已接单',
    completed: '已完成',
    cancelled: '已取消',
};

const STATUS_FLOW = {
    pending: ['accepted', 'cancelled'],
    accepted: ['completed', 'cancelled'],
    completed: [],
    cancelled: [],
};

const STATUS_ORDER = ['pending', 'accepted', 'completed', 'cancelled'];

/** 自助小料 3 元/人、一次性餐具 1 元/人，随人数自动计入。 */
const PER_PERSON_ITEMS = [
    { id: 'dish_condiment', name: '自助小料', price: 300, unitText: '3 元/人' },
    { id: 'dish_tableware', name: '一次性餐具', price: 100, unitText: '1 元/人' },
];

function perPersonUnitTotal() {
    return PER_PERSON_ITEMS.reduce((sum, item) => sum + item.price, 0);
}

function normalizePersons(value) {
    const n = Math.floor(Number(value));
    return isFinite(n) && n >= MIN_PERSONS && n <= MAX_PERSONS ? n : 0;
}

function perPersonItems(persons) {
    return PER_PERSON_ITEMS.map((item) => ({
        dishId: item.id,
        name: item.name,
        image: '',
        specLabel: item.unitText,
        specOptions: [],
        price: item.price,
        qty: persons,
        subtotal: item.price * persons,
        perPerson: true,
    }));
}

function menuTotalOf(items) {
    return (items || []).reduce((sum, item) => sum + (Number(item.subtotal) || 0), 0);
}

module.exports = {
    MAX_ITEMS_PER_ORDER,
    MAX_QTY_PER_ITEM,
    MAX_REMARK_LENGTH,
    MIN_PERSONS,
    MAX_PERSONS,
    POT_CATEGORY,
    STATUS_TEXT,
    STATUS_FLOW,
    STATUS_ORDER,
    PER_PERSON_ITEMS,
    perPersonUnitTotal,
    normalizePersons,
    perPersonItems,
    menuTotalOf,
};
