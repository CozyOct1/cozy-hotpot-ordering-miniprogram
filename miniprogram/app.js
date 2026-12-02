/**
 * 小程序入口 —— 兼容适配层。
 *
 * 架构说明：客户端状态已统一收敛到 utils/state.js（单一状态源）。
 * 这里把 globalData 的每个字段用 getter/setter 代理到 state，
 * 因此历史代码里 app.globalData.xxx 的读写无需改动即可正常工作；
 * 新方法（如 setPersons / saveCart）也一律委托给 state，防止出现第二份状态。
 * 新编写的页面应直接 require('utils/state')，不要新增 globalData 字段。
 */
const store = require('./utils/store');
const fmt = require('./utils/format');
const state = require('./utils/state');
const TABLE_SCAN_SCENES = new Set([1011, 1012, 1013, 1047, 1048, 1049, 1124, 1125, 1126]);

App({
    // 所有字段都是 state 的视图，不在这里另存数据。
    globalData: {
        get shopName() { return state.get().shopName; },
        get mode() { return state.get().mode; },
        set mode(value) { state.setMode(value); },
        get tableCode() { return state.get().tableCode; },
        set tableCode(value) { state.setTableCode(value); },
        get persons() { return state.get().persons; },
        set persons(value) { state.setPersons(value); },
        get cart() { return state.get().cart; },
        set cart(value) { state.restoreCart(value); },
        get adminPin() { return state.get().adminPin; },
        set adminPin(value) { state.setAdminPin(value); },
        get extraContext() { return state.get().extraContext; },
        set extraContext(value) { state.setExtraContext(value); },
    },

    onLaunch(options) {
        // 桌号、购物车的恢复由 state 初始化时完成（含历史人数缓存清理）。
        // 冷启动带桌码时以此为准，覆盖上一次扫码留下的旧桌号。
        const fromScene = fmt.parseTableFromOptions(options && (options.query || options));
        if (fromScene) state.setTableCode(fromScene);
        this.initPromise = store.init().then((res) => {
            state.setMode(res.mode);
            return res;
        });
    },

    onShow(options) {
        const wasShown = this.wasShown;
        this.wasShown = true;
        if (!wasShown || !options || !options.query || !TABLE_SCAN_SCENES.has(Number(options.scene))) return;
        const code = fmt.parseTableFromOptions(options.query);
        if (code) wx.reLaunch({ url: '/pages/index/index?table=' + encodeURIComponent(code) });
    },

    ready() {
        return this.initPromise || Promise.resolve({ mode: 'local' });
    },

    // ---- 以下方法保留给历史页面调用，全部委托给 state ----
    setTableCode(code) { state.setTableCode(code); },

    saveCart(cart) { return state.restoreCart(cart); },

    setPersons(value) { return state.setPersons(value); },

    cartCount() { return state.cartCount(); },

    cartTotal() { return state.cartTotal(); },

    /** 小料 3 元/人 + 餐具 1 元/人，前端仅作预估展示，最终以云函数按人数重算为准。 */
    extraTotal() { return state.extraTotal(); },

    grandTotal() { return state.grandTotal(); },
});
