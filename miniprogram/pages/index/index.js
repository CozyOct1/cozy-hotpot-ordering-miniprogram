const store = require('../../utils/store');
const fmt = require('../../utils/format');
const customer = require('../../utils/customer-bill');
const options = require('../../utils/item-options');

Page({
    data: {
        mode: 'local',
        tableCode: '',
        viewState: 'loading',
        errorText: '',
        syncError: '',
        personsPick: 2,
        feeRows: [],
        selectedPots: [],
        openingTotalText: fmt.yuan(0),
        starting: false,
        categories: [],
        currentCat: '',
        dishes: [],
        potDishes: [],
        potQuantities: {},
        cartCount: 0,
        cartTotalText: fmt.yuan(0),
        totalText: fmt.yuan(0),
        activity: [],
        showActivity: false,
        showSpec: false,
        specSaving: false,
        specError: '',
        specDish: null,
        specGroups: [],
        specQty: 1,
        specPriceText: fmt.yuan(0),
    },

    onLoad(query) {
        const context = customer.routeContext(query, true);
        this._menu = [];
        this._fees = [];
        this._pots = [];
        this._conn = customer.connect(this, context);
        this.setData({ tableCode: context.tableCode });
        if (!context.tableCode) this.setData({ viewState: 'scan' });
    },

    onShow() {
        this._navigating = false;
        this._conn.start();
        if (this.data.tableCode) this.loadMenu();
    },

    onHide() { this._conn.stop(); },

    onUnload() {
        this._destroyed = true;
        this._conn.destroy();
    },

    async loadMenu(force) {
        if (this._menuRequest) return this._menuRequest;
        if (!force && this._menuLoaded && Date.now() - this._menuLoaded < 20000) return;
        this._menuRequest = (async () => {
            await getApp().ready();
            const [categories, dishes] = await Promise.all([store.listCategories({ force }), store.listDishes({ force })]);
            if (this._destroyed) return;
            if (categories.error || dishes.error) {
                this._menuError = customer.failureText(categories.error || dishes.error);
                this.render();
                return;
            }
            this._menuLoaded = Date.now();
            this._menuError = '';
            const groups = (categories.data || []).filter((group) => group.enabled !== false && group._id !== 'cat_extra');
            const categoryIds = new Set(groups.map((group) => group._id));
            this._menu = (dishes.data || []).filter((dish) => dish.enabled !== false && !dish.perPerson && categoryIds.has(dish.categoryId))
                .map((dish) => {
                    return {
                        ...dish,
                        isPot: dish.isPot === undefined ? dish.categoryId === 'cat_pot' : dish.isPot === true,
                        image: fmt.dishPhoto(dish),
                        priceText: fmt.yuan(dish.price),
                        hasOptions: Array.isArray(dish.specs) && dish.specs.some((group) => (group.options || []).length),
                        description: dish.desc || dish.description || '',
                        labels: Array.isArray(dish.tags) && dish.tags.length ? dish.tags : dish.tag ? [dish.tag] : [],
                    };
                });
            this._categories = groups.filter((group) => this._menu.some((dish) => !dish.isPot && dish.categoryId === group._id));
            const known = this._categories.some((group) => group._id === this.data.currentCat);
            const currentCat = known ? this.data.currentCat : (this._categories[0] || {})._id || '';
            this.setData({ mode: store.getMode(), categories: this._categories, currentCat, potDishes: this._menu.filter((dish) => dish.isPot) });
            this.repriceDraft();
            this.filterDishes(currentCat);
            this.render();
        })().catch((error) => {
            this._menuError = customer.failureText(error);
            this.render();
        });
        try { await this._menuRequest; } finally { this._menuRequest = null; }
    },

    onBillView(result, meta) {
        const priorBill = this._billResult && this._billResult.bill;
        const billUnchanged = priorBill && result.bill
            && priorBill._id === result.bill._id && Number.isInteger(result.bill.revision)
            && priorBill.revision === result.bill.revision;
        const recovered = Boolean(this._billError);
        this._billResult = result;
        this._billError = '';
        if (billUnchanged) {
            if (recovered) this.render();
            return;
        }
        if (result.fees) this._fees = result.fees;
        if (Number.isInteger(result.openToken)) {
            if (this._openToken !== undefined && result.openToken !== this._openToken && !result.bill) {
                this._pots = [];
                this.setData({ showSpec: false, openingNotice: '桌台状态有变化，请重新确认人数和锅底' });
            }
            this._openToken = result.openToken;
        }
        if (meta.isMutation && result.review && Array.isArray(result.openingPots)) {
            this._pots = result.openingPots.map((line) => ({ ...line, key: JSON.stringify([line.dishId, line.specOptions || []]) }));
        }
        const bill = customer.billView(result.table, result.bill, this.data.tableCode);
        const becameOpen = bill.open && this.data.viewState !== 'menu';
        if (becameOpen) {
            this._pots = [];
            this.setData({ showSpec: false, openingNotice: '' });
            if (!meta.isMutation && this.data.viewState === 'opening') customer.toast('同桌顾客已开桌');
        }
        if (bill.status && !bill.open) this.setData({ showSpec: false, showActivity: false });
        this.setData({
            tableName: bill.tableName,
            billId: bill.billId,
            persons: bill.persons,
            statusText: bill.statusText,
            cartCount: bill.cartCount,
            cartTotalText: bill.cartTotalText,
            totalText: bill.totalText,
            activity: bill.events,
        });
        if (!bill.open) this.updateOpeningAmounts();
        this.render();
    },

    onBillError(message) {
        this._billError = message;
        this.render();
    },

    render() {
        if (this._destroyed || !this.data.tableCode) return;
        const bill = this._billResult && this._billResult.bill;
        if (bill && bill.status !== 'open') {
            this.setData({ viewState: 'closed', errorText: '', syncError: '' });
            return;
        }
        const errorText = (!this._menuLoaded && this._menuError) || (!this._billResult && this._billError) || '';
        let viewState = 'loading';
        if (errorText) viewState = 'error';
        else if (this._menuLoaded && this._billResult) viewState = bill ? 'menu' : 'opening';
        const syncError = this._billError || (this._menuLoaded && this._menuError ? '菜单暂未更新，请重试' : '');
        this.setData({ viewState, errorText, syncError });
    },

    retry() {
        this._conn.start();
        this.loadMenu(true);
    },

    updateOpeningAmounts() {
        const persons = this.data.personsPick;
        const feeRows = this._fees.map((line) => customer.lineView({ ...line, qty: persons, subtotal: line.price * persons }));
        const pots = this._pots.map(customer.lineView);
        const potQuantities = {};
        for (const pot of pots) potQuantities[pot.dishId] = (potQuantities[pot.dishId] || 0) + pot.qty;
        this._openingTotal = customer.amounts(feeRows).total + customer.amounts(pots).total;
        this.setData({ feeRows, selectedPots: pots, potQuantities, openingTotalText: fmt.yuan(this._openingTotal) });
    },

    repriceDraft() {
        const menu = new Map(this._menu.map((dish) => [dish._id, dish]));
        const pots = [];
        this._pots.forEach((line) => {
            const dish = menu.get(line.dishId);
            if (!dish || !dish.isPot || dish.soldOut) return;
            const groups = options.buildGroups(dish);
            groups.forEach((group) => group.options.forEach((option) => {
                option.selected = line.specOptions.some((entry) => entry.group === group.name && entry.label === option.label);
            }));
            if (!options.invalidGroup(groups) && groups.reduce((count, group) => count + group.options.filter((option) => option.selected).length, 0) === line.specOptions.length) {
                pots.push(options.selection(dish, groups, line.qty));
            }
        });
        if (pots.length < this._pots.length) this.setData({ openingNotice: '有锅底已售罄或规格有变，请重新选择' });
        this._pots = pots;
        this.updateOpeningAmounts();
    },

    changePersons(event) {
        if (this.data.starting) return;
        const personsPick = Math.max(1, Math.min(20, this.data.personsPick + Number(event.currentTarget.dataset.delta)));
        this.setData({ personsPick });
        this.updateOpeningAmounts();
    },

    filterDishes(currentCat) {
        const category = (this._categories || []).find((item) => item._id === currentCat);
        const dishes = this._menu.filter((dish) => !dish.isPot && dish.categoryId === currentCat);
        if (category && category.sortMode === 'priceAsc') dishes.sort((a, b) => a.price - b.price);
        if (category && category.sortMode === 'priceDesc') dishes.sort((a, b) => b.price - a.price);
        this.setData({ dishes, currentCat });
    },

    switchCategory(event) {
        const currentCat = event.currentTarget.dataset.id;
        if (currentCat === this.data.currentCat) return;
        this.filterDishes(currentCat);
    },

    addDish(event) {
        const dish = this._menu.find((item) => item._id === event.currentTarget.dataset.id);
        if (!dish || dish.soldOut || this.data.starting) return;
        if (dish.hasOptions) {
            if (this.data.specSaving) {
                customer.toast('正在添加所选菜品');
                return;
            }
            const groups = options.buildGroups(dish);
            this.setData({ specDish: dish, specGroups: groups, specQty: 1, specError: '', showSpec: true });
            this.updateSpecPrice();
            return;
        }
        this.addSelection(options.selection(dish, [], 1));
    },

    selectOption(event) {
        if (this.data.specSaving) return;
        const { group, item } = event.currentTarget.dataset;
        const groups = options.choose(this.data.specGroups, Number(group), Number(item));
        if (groups === this.data.specGroups) {
            this.setData({ specError: '已达到此规格的可选上限' });
            return;
        }
        this.setData({ specGroups: groups, specError: '' });
        this.updateSpecPrice();
    },

    changeSpecQty(event) {
        if (this.data.specSaving) return;
        const specQty = Math.max(1, Math.min(99, this.data.specQty + Number(event.currentTarget.dataset.delta)));
        this.setData({ specQty });
        this.updateSpecPrice();
    },

    updateSpecPrice() {
        const data = this.data;
        const selected = options.selection(data.specDish, data.specGroups, data.specQty);
        this.setData({ specPriceText: fmt.yuan(selected.subtotal) });
    },

    closeSpec() { this.setData({ showSpec: false, specError: '' }); },

    async confirmOption() {
        const data = this.data;
        if (!data.specDish || !data.showSpec || data.specSaving) return;
        const invalid = options.invalidGroup(data.specGroups);
        if (invalid) {
            this.setData({ specError: `${invalid.name} ${invalid.range}` });
            return;
        }
        this.setData({ specSaving: true, specError: '' });
        const failure = await this.addSelection(options.selection(data.specDish, data.specGroups, data.specQty), true);
        if (this._destroyed) return;
        const showError = Boolean(failure && this.data.showSpec);
        this.setData({ specSaving: false, showSpec: showError, specError: showError ? failure : '' });
        if (failure && !showError) customer.toast(failure);
    },

    async addSelection(line, fromSpec) {
        if (this.data.viewState === 'opening') {
            if (this.data.starting) return '正在确认开桌，请稍等';
            const found = this._pots.find((item) => item.key === line.key);
            if (found) {
                found.qty = Math.min(99, found.qty + line.qty);
                found.subtotal = found.qty * found.price;
            } else {
                this._pots.push(line);
            }
            this.updateOpeningAmounts();
            return;
        }
        if (this.data.viewState !== 'menu') return;
        let result;
        try {
            result = await this._conn.write('bill.cart', {
                item: { dishId: line.dishId, qty: line.qty, specOptions: line.specOptions },
                delta: line.qty,
            });
        } catch (error) {
            result = { error };
        }
        if (this._destroyed) return;
        if (result.error) {
            const message = customer.failureText(result.error);
            if (!fromSpec) customer.toast(message);
            this.loadMenu(true);
            return message;
        } else {
            wx.showToast({ title: '已加入购物车', icon: 'success', duration: 1100 });
        }
    },

    changePot(event) {
        if (this.data.starting) return;
        const { index, delta } = event.currentTarget.dataset;
        const line = this._pots[index];
        if (!line) return;
        line.qty = Math.min(99, line.qty + Number(delta));
        line.subtotal = line.qty * line.price;
        if (line.qty < 1) this._pots.splice(index, 1);
        this.updateOpeningAmounts();
    },

    async startDining() {
        if (this.data.starting || this.data.viewState !== 'opening') return;
        if (!this._pots.length) {
            customer.toast('请选择至少一份锅底');
            return;
        }
        this.setData({ starting: true, openingNotice: '' });
        try {
            const result = await this._conn.write('bill.open', {
                persons: this.data.personsPick,
                pots: this._pots.map(({ dishId, qty, specOptions }) => ({ dishId, qty, specOptions })),
                openToken: this._openToken,
                openingTotal: this._openingTotal,
            });
            if (this._destroyed) return;
            const notice = result.error ? customer.failureText(result.error) : result.data && result.data.review;
            if (notice) {
                this.setData({ openingNotice: notice });
                await this.loadMenu(true);
            }
        } catch (error) {
            if (!this._destroyed) this.setData({ openingNotice: customer.failureText(error) });
        } finally {
            if (!this._destroyed) this.setData({ starting: false });
        }
    },

    goCart() {
        if (!this.data.billId) return;
        this.navigate(customer.route('cart', this.data.tableCode, this.data.billId));
    },

    goOrders() {
        if (!this.data.billId) return;
        this.navigate(customer.route('orders', this.data.tableCode, this.data.billId));
    },

    goProfile() { this.navigate('/pages/profile/profile'); },

    navigate(url) {
        if (this._navigating) return;
        this._navigating = true;
        wx.navigateTo({
            url,
            fail: () => {
                this._navigating = false;
                if (!this._destroyed) customer.toast('暂时无法打开页面，请重试');
            },
        });
    },

    blockTouchMove() {},
    toggleActivity() { this.setData({ showActivity: !this.data.showActivity }); },
    scanAgain: customer.scanAgain,
});
