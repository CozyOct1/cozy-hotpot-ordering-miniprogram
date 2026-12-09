const store = require('../../utils/store');
const fmt = require('../../utils/format');
const customer = require('../../utils/customer-bill');

const slides = [
    { image: '/images/hero-red-pot.jpg', title: '经典红油锅' },
    { image: '/images/hero-beef.jpg', title: '鲜切牛肉' },
    { image: '/images/hero-mushroom-pot.jpg', title: '菌菇清汤锅' },
];

function isRecommendation(dish) {
    const labels = Array.isArray(dish.tags) ? dish.tags : [dish.tag];
    return labels.some(label => typeof label === 'string' && /推荐|招牌/.test(label));
}

Page({
    data: {
        slides,
        slide: 0,
        paused: false,
        visible: false,
        hasTable: false,
        recommendations: [],
        photoRecommendations: false,
        recommendationsError: false,
        recommendationsLoading: false,
    },

    onLoad(query) {
        if (fmt.hasTableOptions(query)) this._launchCode = fmt.parseTableFromOptions(query);
    },

    onShow() {
        this.setData({
            visible: true,
            hasTable: Boolean(customer.routeContext({}, false).tableCode),
        });
        if (this._launchCode !== undefined) {
            const tableCode = this._launchCode;
            this._launchCode = undefined;
            this.openScannedTable(customer.route('index', tableCode, ''));
            return;
        }
        this.loadRecommendations();
    },

    onHide() { this.setData({ visible: false }); },

    onUnload() { this._disposed = true; },

    changeSlide(event) { this.setData({ slide: event.detail.current }); },

    pickSlide(event) { this.setData({ slide: Number(event.currentTarget.dataset.index) }); },

    toggleSlideshow() { this.setData({ paused: !this.data.paused }); },

    goOrder() {
        if (customer.routeContext({}, false).tableCode) customer.openMenu();
        else customer.scanAgain(url => this.openScannedTable(url));
    },

    openScannedTable(url) {
        wx.navigateTo({ url, fail: () => customer.toast('暂时无法打开点餐，请重试') });
    },

    viewDish(event) {
        const dish = this.data.recommendations.find(item => item.id === event.currentTarget.dataset.id);
        if (dish) customer.openMenu({ id: dish.id, name: dish.name });
    },

    async loadRecommendations() {
        if (this._loading) return;
        this._loading = true;
        this.setData({ recommendationsLoading: true });
        try {
            await getApp().ready();
            const [dishes, categories] = await Promise.all([store.listDishes(), store.listCategories()]);
            if (dishes.error || categories.error) throw dishes.error || categories.error;
            const enabled = new Set((categories.data || []).filter(group => group.enabled !== false).map(group => group._id));
            const visible = (dishes.data || []).filter(dish => dish.enabled !== false && !dish.soldOut &&
                !dish.perPerson && !dish.isPot && dish.categoryId !== 'cat_pot' && dish.categoryId !== 'cat_extra' && enabled.has(dish.categoryId));
            visible.sort((first, second) => Number(isRecommendation(second)) - Number(isRecommendation(first))
                || Number(Boolean(fmt.dishPhoto(second))) - Number(Boolean(fmt.dishPhoto(first))));
            const recommendations = visible.slice(0, 2).map(dish => ({
                id: dish._id,
                name: dish.name,
                image: fmt.dishPhoto(dish),
            }));
            if (!this._disposed) this.showRecommendations(recommendations);
        } catch (error) {
            if (!this._disposed && !this.data.recommendations.length) this.setData({ recommendationsError: true });
        } finally {
            this._loading = false;
            if (!this._disposed) this.setData({ recommendationsLoading: false });
        }
    },

    hideBrokenPhoto(event) {
        const { id, src } = event.currentTarget.dataset;
        const failed = this.data.recommendations.find(dish => dish.id === id && dish.image === src);
        if (failed) {
            this.showRecommendations(this.data.recommendations.map(dish => dish === failed ? { ...dish, image: '' } : dish));
        }
    },

    showRecommendations(recommendations) {
        this.setData({
            recommendations,
            photoRecommendations: recommendations.length > 1 && recommendations.every((dish) => dish.image),
            recommendationsError: false,
        });
    },
});
