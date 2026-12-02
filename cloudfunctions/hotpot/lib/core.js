/**
 * 领域核心 —— 纯函数与常量，不依赖数据库 / 云 SDK，便于单独测试。
 *
 * 【同构约定】小程序端 utils/domain.js 与本文件同构。云函数部署是独立单元，
 * 无法 require 小程序目录，因此两处各存一份；修改任一处必须同步另一处。
 * 金额一律以「分」存整数。
 */
const TABLE_CODE_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;
const MAX_ITEMS_PER_ORDER = 60;
const MAX_QTY_PER_ITEM = 99;
const MAX_REMARK_LENGTH = 120;
const MIN_PERSONS = 1;
const MAX_PERSONS = 20;
const SESSION_PREFIX = 'sess_';
const POT_CATEGORY = 'cat_pot';

/** 状态机：只有允许的迁移才生效，防止乱序接单。 */
const STATUS_FLOW = {
    pending: ['accepted', 'cancelled'],
    accepted: ['completed', 'cancelled'],
    completed: [],
    cancelled: [],
};

/** 自助小料 3 元/人、一次性餐具 1 元/人，随人数自动计入，不由顾客传金额。 */
const PER_PERSON_ITEMS = [
    { id: 'dish_condiment', name: '自助小料', price: 300, unitText: '3 元/人' },
    { id: 'dish_tableware', name: '一次性餐具', price: 100, unitText: '1 元/人' },
];

/** 每人附加费固定 4 元 = 400 分。 */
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

/** 去掉控制字符并截断，避免扫码 scene 注入与脏数据入库。 */
function cleanText(value, maxLength) {
    return String(value === undefined || value === null ? '' : value)
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, maxLength);
}

/** 桌号同时是小程序码 scene 的一部分，必须限制字符。 */
function isTableCodeValid(code) {
    return TABLE_CODE_PATTERN.test(code);
}

/**
 * 服务端权威计价：价格与规格一律以数据库当前值为准。
 * 多选规格（multi/min/max）与单选规格共用同一套校验，前端传的 price 不参与。
 */
function priceDish(dish, selections) {
    const groups = Array.isArray(dish.specs) ? dish.specs : [];
    const chosen = Array.isArray(selections) ? selections : [];
    let unit = Math.round(Number(dish.price) || 0);
    const labels = [];
    const saved = [];
    for (let gi = 0; gi < groups.length; gi++) {
        const group = groups[gi] || {};
        const options = Array.isArray(group.options) ? group.options : [];
        if (!options.length) continue;
        const groupName = cleanText(group.name, 40);
        const multi = group.multi === true;
        const minPick = multi ? Math.max(1, Math.floor(Number(group.min) || 1)) : 1;
        const maxPick = multi ? Math.max(minPick, Math.min(options.length, Math.floor(Number(group.max) || options.length))) : 1;
        const picked = multi
            ? chosen.filter((item) => item && cleanText(item.group, 40) === groupName)
            : chosen.filter((item) => item && cleanText(item.group, 40) === groupName).slice(0, 1);
        if (picked.length < minPick || picked.length > maxPick) {
            throw new Error('「' + (cleanText(dish.name, 40) || '菜品') + '」请选择 ' + minPick + ' 项' + (minPick === maxPick ? '' : '（最多 ' + maxPick + ' 项）'));
        }
        for (let pi = 0; pi < picked.length; pi++) {
            const label = cleanText(picked[pi].label, 40);
            const option = options.find((item) => item && cleanText(item.label, 40) === label);
            if (!option) {
                throw new Error('「' + (cleanText(dish.name, 40) || '菜品') + '」的规格已变化，请返回菜单重新选择');
            }
            unit += Math.round(Number(option.delta) || 0);
            labels.push(cleanText(option.label, 40));
            saved.push({ group: groupName, label: cleanText(option.label, 40) });
        }
    }
    if (unit < 0) throw new Error('菜品价格异常，请联系店员');
    return { unit: unit, specLabel: labels.join(' / '), specOptions: saved };
}

function sessionId(tableCode) {
    return SESSION_PREFIX + tableCode;
}

function emptySession(tableCode, now) {
    return {
        tableCode: tableCode,
        persons: 0,
        status: 'ordering',
        items: [],
        orderNos: [],
        createdAt: now,
        updatedAt: now,
        closedAt: 0,
    };
}

function sanitizeSessionItem(raw) {
    const item = raw || {};
    return {
        key: cleanText(item.key, 100),
        dishId: cleanText(item.dishId, 64),
        name: cleanText(item.name, 60) || '菜品',
        image: typeof item.image === 'string' ? item.image : '',
        specLabel: cleanText(item.specLabel, 80),
        specOptions: Array.isArray(item.specOptions) ? item.specOptions.slice(0, 10).map((o) => ({
            group: cleanText(o && o.group, 40),
            label: cleanText(o && o.label, 40),
        })) : [],
        price: Math.max(0, Math.round(Number(item.price) || 0)),
        qty: Math.max(1, Math.min(MAX_QTY_PER_ITEM, Math.floor(Number(item.qty) || 1))),
    };
}

/** 计算一组已定价菜品的菜品小计（不含按人头附加费）。 */
function menuTotalOf(items) {
    return items.reduce((sum, item) => sum + (Number(item.subtotal) || 0), 0);
}

function newId(prefix) {
    return prefix + '_' + Date.now().toString(36) + Math.floor(Math.random() * 10000).toString(36);
}

function success(data) {
    return { ok: true, data: data === undefined ? null : data };
}

function failure(message) {
    return { ok: false, message: message || '操作失败，请重试' };
}

module.exports = {
    TABLE_CODE_PATTERN,
    MAX_ITEMS_PER_ORDER,
    MAX_QTY_PER_ITEM,
    MAX_REMARK_LENGTH,
    MIN_PERSONS,
    MAX_PERSONS,
    SESSION_PREFIX,
    POT_CATEGORY,
    STATUS_FLOW,
    PER_PERSON_ITEMS,
    perPersonUnitTotal,
    normalizePersons,
    perPersonItems,
    cleanText,
    isTableCodeValid,
    priceDish,
    sessionId,
    emptySession,
    sanitizeSessionItem,
    menuTotalOf,
    newId,
    success,
    failure,
};
