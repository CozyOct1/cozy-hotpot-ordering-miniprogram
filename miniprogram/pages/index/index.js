const store = require('../../utils/store');
const fmt = require('../../utils/format');
const customer = require('../../utils/customer-bill');
const submission = require('../../utils/submission-recovery');
const options = require('../../utils/item-options');

const ALL_DISHES = 'menu-all';
const DISH_PAGE_SIZE = 24;
let menuPosition;
let openingDraft;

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
        currentCat: ALL_DISHES,
        categoryTitle: '全部菜品',
        searchQuery: '',
        focusedDishId: '',
        dishes: [],
        dishTotal: 0,
        hasMoreDishes: false,
        dishScrollTop: 0,
        dishScrollTarget: '',
        dishQuantities: {},
        busyDishes: {},
        menuEditsPending: false,
        potDishes: [],
        hasAvailablePots: false,
        potQuantities: {},
        cartCount: 0,
        cartTotalText: fmt.yuan(0),
        cartHasUnavailable: false,
        pendingSubmission: false,
        menuFeeRows: [],
        cartPaused: false,
        retrying: false,
        latestActivity: [],
        showFees: false,
        showReturn: false,
        showSpec: false,
        specSaving: false,
        specError: '',
        specDish: null,
        failedPhotos: {},
    },

    onLoad(query) {
        const context = customer.routeContext(query, true);
        this._requestedDish = query && typeof query.dish === 'string' && query.dish.length <= 128 ? query.dish : '';
        this._menu = [];
        this._availableDishIds = null;
        this._matches = [];
        this._dishLimit = DISH_PAGE_SIZE;
        this._fees = [];
        this._pots = [];
        this._dishScroll = 0;
        this._menuViewRestored = false;
        this._draftToRestore = openingDraft && openingDraft.tableCode === context.tableCode && !context.billId ? openingDraft : null;
        this._conn = customer.connect(this, context);
        this._stopRecovery = submission.subscribe((billId, pending) => {
            if (this.data.billId === billId) this.setData({ pendingSubmission: pending });
        });
        this.setData({
            tableCode: context.tableCode, billId: context.billId,
            pendingSubmission: Boolean(submission.get(context.billId)),
        });
        if (!context.tableCode) {
            this.showState({ viewState: 'scan', errorText: context.invalidScan ? '桌码无效，请核对桌贴' : '' });
        }
    },

    onShow() {
        this._navigating = false;
        this.setData({ pendingSubmission: Boolean(submission.get(this.data.billId)) });
        if (typeof getCurrentPages === 'function') this.setData({ showReturn: getCurrentPages().length === 1 });
        this._conn.start();
        if (this.data.tableCode) this.loadMenu();
    },

    onHide() {
        this.savePosition();
        this._conn.stop();
        this.setData({ showFees: false, showSpec: false });
    },

    onUnload() {
        this.savePosition();
        this._destroyed = true;
        this._conn.destroy();
        this._stopRecovery();
    },

    savePosition() {
        const { viewState, tableCode, billId, currentCat, personsPick, searchQuery } = this.data;
        if (viewState === 'menu' && billId) {
            menuPosition = {
                tableCode, billId, currentCat, searchQuery,
                searchOrigin: this._searchOrigin, scrollTop: this._dishScroll, limit: this._dishLimit,
            };
        }
        if (viewState === 'opening' && Number.isInteger(this._openToken)) {
            openingDraft = { tableCode, openToken: this._openToken, personsPick, pots: this._pots.map((line) => ({ ...line })) };
        }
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
            const applicable = groups.filter((group) => this._menu.some((dish) => !dish.isPot && dish.categoryId === group._id));
            this._categories = [{ _id: ALL_DISHES, name: '全部', title: '全部菜品' }, ...applicable];
            const known = this._categories.some((group) => group._id === this.data.currentCat);
            const currentCat = known ? this.data.currentCat : ALL_DISHES;
            this._availableDishIds = new Set(this._menu.filter((dish) => !dish.soldOut).map((dish) => dish._id));
            const bill = this._billResult && this._billResult.bill;
            const potDishes = this._menu.filter((dish) => dish.isPot);
            this.setData({
                mode: store.getMode(),
                categories: this._categories,
                potDishes,
                hasAvailablePots: potDishes.some((dish) => !dish.soldOut),
                ...(bill ? this.cartAmounts(bill.cart || []) : {}),
            });
            this.repriceDraft();
            if (!known) {
                this._dishScroll = 0;
                this._dishLimit = DISH_PAGE_SIZE;
                this._restoredMenuScroll = undefined;
            }
            this.filterDishes(currentCat, known ? {} : { dishScrollTop: 0, dishScrollTarget: 'dishes-' + currentCat });
            this.render();
        })().catch((error) => {
            this._menuError = customer.failureText(error);
            this.render();
        });
        try { await this._menuRequest; } finally { this._menuRequest = null; }
    },

    onBillView(result, meta = {}) {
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
                if (openingDraft && openingDraft.tableCode === this.data.tableCode) openingDraft = null;
                this.setData({ showSpec: false, showFees: false, openingNotice: '桌台状态有变化，请重新确认人数和锅底' });
            }
            if (this._draftToRestore && !result.bill) {
                const draft = this._draftToRestore;
                this._draftToRestore = null;
                if (draft.openToken === result.openToken) {
                    this._pots = draft.pots.map((line) => ({ ...line }));
                    this.setData({ personsPick: draft.personsPick });
                    if (this._menuLoaded) this.repriceDraft();
                } else if (openingDraft === draft) {
                    openingDraft = null;
                }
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
            this._draftToRestore = null;
            if (openingDraft && openingDraft.tableCode === this.data.tableCode) openingDraft = null;
            this.setData({ showSpec: false, showFees: false, openingNotice: '' });
            if (!meta.isMutation && this.data.viewState === 'opening') customer.toast('同桌顾客已开桌');
        }
        if (bill.status && !bill.open) this.setData({ showSpec: false, showFees: false });
        const dishQuantities = {};
        for (const item of bill.cart) dishQuantities[item.dishId] = (dishQuantities[item.dishId] || 0) + item.qty;
        const latest = bill.events.find((event) => event.text);
        this.setData({
            tableName: bill.tableName,
            billId: bill.billId,
            pendingSubmission: Boolean(submission.get(bill.billId)),
            statusText: bill.statusText,
            ...this.cartAmounts(bill.cart),
            latestActivity: latest ? [latest] : [],
            dishQuantities,
        });
        if (bill.open && !this._menuViewRestored) {
            this._menuViewRestored = true;
            if (menuPosition && menuPosition.tableCode === this.data.tableCode && menuPosition.billId === bill.billId) {
                this._restoredMenuScroll = menuPosition.scrollTop;
                this._searchOrigin = menuPosition.searchOrigin;
                this._dishLimit = menuPosition.limit;
                this.filterDishes(menuPosition.currentCat, { searchQuery: menuPosition.searchQuery });
            }
        }
        if (!bill.open) this.updateOpeningAmounts();
        this.render();
    },

    onBillError(message, error, meta = {}) {
        if (meta.definitive || meta.scanExpired) {
            this._billResult = null;
            this._billError = '';
            this._openToken = undefined;
            this._pots = [];
            this.setData({
                tableCode: '', billId: '', viewState: 'scan', errorText: message,
                syncError: '', cartPaused: false, openingNotice: '',
            });
            if (typeof wx.setNavigationBarTitle === 'function') wx.setNavigationBarTitle({ title: '点餐' });
            return;
        }
        this._billError = message;
        this.render();
    },

    cartAmounts(lines) {
        const available = this._availableDishIds ? lines.filter((line) => this._availableDishIds.has(line.dishId)) : lines;
        const { count, total } = customer.amounts(available);
        return {
            cartCount: count,
            cartTotalText: fmt.yuan(total),
            cartHasUnavailable: available.length !== lines.length,
            menuFeeRows: available.map(customer.lineView),
        };
    },

    showState(patch) {
        if (patch.viewState !== this.data.viewState && typeof wx.setNavigationBarTitle === 'function') {
            wx.setNavigationBarTitle({ title: patch.viewState === 'menu' ? '点菜' : patch.viewState === 'opening' ? '开桌' : '点餐' });
        }
        if (patch.viewState === 'menu' && this._restoredMenuScroll !== undefined) {
            const scrollTop = this._restoredMenuScroll;
            this._restoredMenuScroll = undefined;
            this.setData(patch, () => {
                if (this._destroyed || this.data.viewState !== 'menu') return;
                this._dishScroll = scrollTop;
                this.setData({ dishScrollTop: scrollTop });
            });
        } else {
            this.setData(patch);
        }
    },

    render() {
        if (this._destroyed || !this.data.tableCode) return;
        const bill = this._billResult && this._billResult.bill;
        if (bill && bill.status !== 'open') {
            this.showState({ viewState: 'closed', errorText: '', syncError: '', cartPaused: false });
            return;
        }
        const errorText = (!this._menuLoaded && this._menuError) || (!this._billResult && this._billError) || '';
        let viewState = 'loading';
        if (errorText) viewState = 'error';
        else if (this._menuLoaded && this._billResult) viewState = bill ? 'menu' : 'opening';
        const syncError = this._billError || (this._menuLoaded && this._menuError ? '菜单暂未更新，请重试' : '');
        if (viewState === 'menu') this.focusRecommendation();
        this.showState({ viewState, errorText, syncError, cartPaused: Boolean(this._billError) });
    },

    async retry() {
        if (this.data.retrying) return;
        this.setData({ retrying: true });
        this._conn.start();
        try {
            await Promise.all([this._conn.refresh(), this.loadMenu(true)]);
        } finally {
            if (!this._destroyed) this.setData({ retrying: false });
        }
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

    filterDishes(currentCat, scroll = {}) {
        const categories = this._categories || [];
        let category = categories.find((item) => item._id === currentCat);
        if (!category && categories.length) {
            currentCat = ALL_DISHES;
            category = categories[0];
            this._dishScroll = 0;
            this._restoredMenuScroll = undefined;
            this._dishLimit = DISH_PAGE_SIZE;
            scroll = { ...scroll, dishScrollTop: 0, dishScrollTarget: 'dishes-' + ALL_DISHES };
        }
        const selected = currentCat === ALL_DISHES ? categories.slice(1) : category ? [category] : [];
        const query = scroll.searchQuery === undefined ? this.data.searchQuery : scroll.searchQuery;
        const words = fmt.menuSearchText(query).split(/[\s、,]+/).filter(Boolean);
        this._matches = selected.flatMap((group) => {
            const items = this._menu.filter((dish) => {
                if (dish.isPot || dish.categoryId !== group._id) return false;
                return !words.length || fmt.matchesDishName(dish, words);
            });
            if (group.sortMode === 'priceAsc') items.sort((a, b) => a.price - b.price);
            if (group.sortMode === 'priceDesc') items.sort((a, b) => b.price - a.price);
            return items;
        });
        const focus = scroll.focusedDishId ? this._matches.findIndex((dish) => dish._id === scroll.focusedDishId) : -1;
        this._dishLimit = Math.max(this._dishLimit, focus + 1);
        const categoryName = category && (category.title || category.name) || '全部菜品';
        const categoryTitle = !words.length ? categoryName
            : currentCat === ALL_DISHES ? '搜索结果' : categoryName + ' · 搜索结果';
        this.setData({
            ...this.dishPage(), currentCat, categoryTitle,
            canSearchAll: words.length > 0 && currentCat !== ALL_DISHES,
            ...scroll,
        });
    },

    dishPage() {
        return {
            dishes: this._matches.slice(0, this._dishLimit),
            dishTotal: this._matches.length,
            hasMoreDishes: this._matches.length > this._dishLimit,
        };
    },

    showMoreDishes() {
        if (!this.data.hasMoreDishes) return;
        this._dishLimit = Math.min(this._dishLimit + DISH_PAGE_SIZE, this._matches.length);
        this.setData(this.dishPage());
    },

    focusRecommendation() {
        if (!this._requestedDish) return;
        const dish = this._menu.find((item) => item._id === this._requestedDish && !item.isPot && !item.soldOut);
        this._requestedDish = '';
        if (!dish) {
            customer.toast('这道推荐菜暂不可点');
            return;
        }
        this._searchOrigin = undefined;
        this._restoredMenuScroll = undefined;
        this._dishScroll = 0;
        this._dishLimit = DISH_PAGE_SIZE;
        this.filterDishes(dish.categoryId, {
            searchQuery: '', focusedDishId: dish._id, dishScrollTop: 0, dishScrollTarget: 'dish-card-' + dish._id,
        });
    },

    inputSearch(event) { this.updateSearch(event.detail.value); },
    clearSearch() { this.updateSearch(''); },

    updateSearch(query) {
        const before = Boolean(fmt.menuSearchText(this.data.searchQuery));
        const searching = Boolean(fmt.menuSearchText(query));
        let currentCat = this.data.currentCat;
        let scrollTop = 0;
        let limit = DISH_PAGE_SIZE;
        if (searching && !before) {
            this._searchOrigin = { categoryId: currentCat, scrollTop: this._dishScroll, limit: this._dishLimit };
            currentCat = ALL_DISHES;
        } else if (before && !searching && this._searchOrigin) {
            const origin = this._searchOrigin;
            if (this._categories && this._categories.some((group) => group._id === origin.categoryId)) {
                currentCat = origin.categoryId;
                scrollTop = origin.scrollTop;
                limit = origin.limit;
            }
            this._searchOrigin = undefined;
        }
        this._dishScroll = scrollTop;
        this._dishLimit = limit;
        this.filterDishes(currentCat, {
            searchQuery: query, focusedDishId: '', dishScrollTop: scrollTop, dishScrollTarget: scrollTop ? '' : 'dishes-' + currentCat,
        });
    },

    switchCategory(event) {
        const currentCat = event.currentTarget.dataset.id;
        if (currentCat === this.data.currentCat) return;
        this._dishScroll = 0;
        this._dishLimit = DISH_PAGE_SIZE;
        this.filterDishes(currentCat, { focusedDishId: '', dishScrollTop: 0, dishScrollTarget: 'dishes-' + currentCat });
    },

    menuScroll(event) { this._dishScroll = event.detail.scrollTop; },

    onDishPhotoError(event) {
        const { id, photo } = event.currentTarget.dataset;
        this.setData({ failedPhotos: { ...this.data.failedPhotos, [id]: photo } });
    },

    viewDish(event) {
        const dish = this._menu.find((item) => item._id === event.currentTarget.dataset.id);
        if (!dish || this.data.specSaving) return;
        this.showDishSpec(dish);
    },

    addDish(event) {
        const dish = this._menu.find((item) => item._id === event.currentTarget.dataset.id);
        if (!dish || dish.soldOut || this.data.starting || this.data.cartPaused || this.data.busyDishes[dish._id]) return;
        if (dish.hasOptions) {
            if (this.data.specSaving) {
                customer.toast('正在添加所选菜品');
                return;
            }
            this.showDishSpec(dish);
            return;
        }
        this.addSelection(options.selection(dish, [], 1));
    },

    showDishSpec(dish) {
        const specDish = dish.image && this.data.failedPhotos[dish._id] === dish.image ? { ...dish, image: '' } : dish;
        this.setData({ specDish, specError: '', showSpec: true });
    },

    closeSpec() { this.setData({ showSpec: false, specError: '' }); },

    async confirmOption(event) {
        const { specDish, showSpec, specSaving, cartPaused } = this.data;
        const line = event.detail.line;
        if (!specDish || !showSpec || specSaving || cartPaused || specDish.soldOut || !line || line.dishId !== specDish._id) return;
        this.setData({ specSaving: true, specError: '' });
        const failure = await this.addSelection(line, true);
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
        return this.writeDish(
            line.dishId,
            { item: { dishId: line.dishId, qty: line.qty, specOptions: line.specOptions }, delta: line.qty },
            fromSpec,
        );
    },

    removeDish(event) {
        const id = event.currentTarget.dataset.id;
        const bill = this._billResult && this._billResult.bill;
        const line = bill && (bill.cart || []).find((item) => item.dishId === id && !(item.specOptions || []).length);
        if (!line) return;
        return this.writeDish(id, { item: { key: line.key }, delta: -1 });
    },

    async writeDish(id, payload, fromSpec) {
        if (this.data.viewState !== 'menu' || this.data.cartPaused || this.data.busyDishes[id]) return '请稍等同步完成后重试';
        this.setData({ busyDishes: { ...this.data.busyDishes, [id]: true }, menuEditsPending: true });
        let result;
        try {
            result = await this._conn.write('bill.cart', payload);
        } catch (error) {
            result = { error };
        } finally {
            if (!this._destroyed) {
                const busyDishes = { ...this.data.busyDishes };
                delete busyDishes[id];
                this.setData({ busyDishes, menuEditsPending: Object.keys(busyDishes).length > 0 });
            }
        }
        if (this._destroyed) return;
        if (result.error) {
            const message = customer.failureText(result.error);
            if (result.error.code === 'NETWORK') this.onBillError(message);
            else this.loadMenu(true);
            if (!fromSpec && result.error.code !== 'NETWORK') customer.toast(message);
            return message;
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
        if (this.data.starting || this.data.viewState !== 'opening' || this.data.cartPaused) return;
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

    goSubmit() {
        const { viewState, tableCode, billId, cartCount, cartHasUnavailable, cartPaused, menuEditsPending, pendingSubmission } = this.data;
        const canSubmit = viewState === 'menu' && !cartPaused && !menuEditsPending && (cartCount || cartHasUnavailable);
        if (this._navigating || !billId || (!pendingSubmission && !canSubmit)) return;
        if (pendingSubmission && !submission.get(billId) && !canSubmit) {
            customer.openOrders(tableCode, billId);
            return;
        }
        this._navigating = true;
        wx.navigateTo({
            url: customer.route('cart', tableCode, billId),
            fail: () => {
                this._navigating = false;
                if (!this._destroyed) customer.toast('暂时无法打开确认页，请重试');
            },
        });
    },

    goOrderEntry() { this.switchTab('/pages/order-entry/order-entry'); },
    switchTab(url) {
        if (this._navigating) return;
        this._navigating = true;
        wx.switchTab({
            url,
            fail: () => {
                this._navigating = false;
                if (!this._destroyed) customer.toast('暂时无法打开页面，请重试');
            },
        });
    },

    blockTouchMove() {},
    toggleFees() { this.setData({ showFees: !this.data.showFees }); },
    closeFees() { this.setData({ showFees: false }); },
    scanAgain() {
        customer.scanAgain(url => wx.redirectTo({
            url,
            fail: () => customer.toast('暂时无法打开桌台，请重试'),
        }), this._requestedDish);
    },
});
