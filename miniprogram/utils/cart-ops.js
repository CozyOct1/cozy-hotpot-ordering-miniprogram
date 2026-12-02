/**
 * 顾客端规格选择的共享逻辑（首页菜单与清单页共用）。
 * 购物车统一写入 utils/state.js（单一状态源），由其负责持久化与同桌会话同步。
 *
 * 注意：这里的 price 只用于「购物车里显示的预估金额」。
 * 真正下单金额由云函数按 dishes 当前 price 与 specs 重新计算，前端不可信。
 */
const fmt = require('./format');
const state = require('./state');

function buildSpecGroups(dish) {
    const groups = (dish.specs || []).map((group) => {
        const multi = group.multi === true;
        const min = multi ? Math.max(1, Math.floor(Number(group.min) || 1)) : 1;
        const max = multi ? Math.max(min, Math.floor(Number(group.max) || (group.options || []).length)) : 1;
        const options = (group.options || []).map((option) => ({
            label: option.label,
            delta: Number(option.delta) || 0,
            deltaText: fmt.yuan(Number(option.delta) || 0),
            selected: false,
        }));
        // 默认选中：单选选第一项；多选（鸳鸯双拼）默认选前 min 项
        const preset = multi ? min : 1;
        options.forEach((option, index) => { option.selected = index < preset; });
        return { name: group.name, multi: multi, min: min, max: max, options: options };
    });
    return groups;
}

/** 点规格选项：单选互斥；多选可增减，但不能低于 min、不能超过 max。 */
function selectOptionInGroups(groups, gi, oi) {
    return groups.map((group, index) => {
        if (index !== gi) return group;
        const target = group.options[oi];
        if (!target) return group;
        if (!group.multi) {
            return {
                ...group,
                options: group.options.map((option, oi2) => ({ ...option, selected: oi2 === oi })),
            };
        }
        const selectedCount = group.options.filter((option) => option.selected).length;
        if (target.selected) {
            // 取消已选项：不能低于下限（三选二至少留两项）
            if (selectedCount <= group.min) return group;
            return {
                ...group,
                options: group.options.map((option, oi2) => ({
                    ...option, selected: oi2 === oi ? false : option.selected,
                })),
            };
        }
        const options = group.options.map((option) => ({ ...option }));
        if (selectedCount >= group.max) {
            // 已满再点新口味：替换最早选中的那项，保证始终是最新的组合
            const first = options.findIndex((option) => option.selected);
            if (first >= 0) options[first].selected = false;
        }
        options[oi].selected = true;
        return { ...group, options: options };
    });
}

function specValid(groups) {
    return (groups || []).every((group) => {
        const n = (group.options || []).filter((option) => option.selected).length;
        return n >= group.min && n <= group.max;
    });
}

function unitPrice(dish, groups) {
    let unit = Number(dish.price) || 0;
    (groups || []).forEach((group) => {
        (group.options || []).forEach((option) => {
            if (option.selected) unit += option.delta;
        });
    });
    return unit;
}

function specSummary(groups) {
    const labels = [];
    const specOptions = [];
    (groups || []).forEach((group) => {
        (group.options || []).forEach((option) => {
            if (!option.selected) return;
            labels.push(option.label);
            // 只提交「选了什么」，不提交加价金额；云端按数据库规格重新计价
            specOptions.push({ group: group.name, label: option.label });
        });
    });
    return { specLabel: labels.join(' / '), specOptions };
}

/** 把一份菜（含规格）写入统一状态；持久化、广播与同桌同步由 state 负责。 */
function addToCart(dish, specLabel, price, qty, specOptions) {
    const key = dish._id + '|' + (specLabel || '');
    const cart = state.get().cart.slice();
    const found = cart.find((item) => item.key === key);
    if (found) {
        found.qty += qty;
    } else {
        cart.push({
            key,
            dishId: dish._id,
            name: dish.name,
            image: dish.image || '',
            specLabel: specLabel || '',
            specOptions: specOptions || [],
            price,
            qty,
        });
    }
    state.commitCart(cart);
    wx.showToast({ title: '已加进这一锅', icon: 'success', duration: 1200 });
}

/** 无规格或按默认规格直接加一份（首页「加一份雪花肥牛卷」用）。 */
function addOneDefault(dish) {
    if (!dish) return;
    const groups = buildSpecGroups(dish);
    const summary = specSummary(groups);
    addToCart(dish, summary.specLabel, unitPrice(dish, groups), 1, summary.specOptions);
}

/** 供页面 Object.assign 进去的规格弹层方法集合，页面只需保留自己的 data 字段。 */
function specMethods() {
    return {
        openSpec(dish) {
            this.setData({
                showSpec: true,
                specDish: dish,
                specGroups: buildSpecGroups(dish),
                specQty: 1,
            }, () => this.updateSpecPrice());
        },

        selectOption(event) {
            const gi = Number(event.currentTarget.dataset.gi);
            const oi = Number(event.currentTarget.dataset.oi);
            this.setData({
                specGroups: selectOptionInGroups(this.data.specGroups, gi, oi),
            }, () => this.updateSpecPrice());
        },

        specMinus() {
            if (this.data.specQty > 1) {
                this.setData({ specQty: this.data.specQty - 1 }, () => this.updateSpecPrice());
            }
        },

        specPlus() {
            this.setData({ specQty: this.data.specQty + 1 }, () => this.updateSpecPrice());
        },

        updateSpecPrice() {
            const dish = this.data.specDish;
            if (!dish) return;
            this.setData({
                specPriceText: fmt.yuan(unitPrice(dish, this.data.specGroups) * this.data.specQty),
            });
        },

        confirmAdd() {
            const dish = this.data.specDish;
            if (!dish) return;
            if (!specValid(this.data.specGroups)) {
                const g = (this.data.specGroups || []).find((x) => x.multi);
                wx.showToast({ title: '请选 ' + (g ? g.min : 1) + ' 项口味', icon: 'none' });
                return;
            }
            const summary = specSummary(this.data.specGroups);
            addToCart(dish, summary.specLabel, unitPrice(dish, this.data.specGroups),
                this.data.specQty, summary.specOptions);
            this.setData({ showSpec: false });
            // addToCart 走 state.commitCart，订阅回调自动刷新购物车显示。
        },

        closeSpec() {
            this.setData({ showSpec: false });
        },
    };
}

/** 从 tables 里找出当前桌的座位提示，找不到就给通用文案。 */
function seatsText(tables, code) {
    const table = (tables || []).find((t) => t.code === code);
    return table && table.seats ? table.seats + ' 位' : '2 位';
}

module.exports = {
    buildSpecGroups,
    selectOptionInGroups,
    specValid,
    unitPrice,
    specSummary,
    addToCart,
    addOneDefault,
    specMethods,
    seatsText,
};
