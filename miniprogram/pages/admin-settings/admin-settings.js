const merchant = require('../../utils/merchant-ui');
const fmt = require('../../utils/format');

Page({
    data: {
        loading: true, errorText: '', formError: '', notice: '',
        condiments: '', tableware: '', originalCondiments: '', originalTableware: '',
        saving: false, initializing: false, initError: '', initNotice: '',
    },

    onShow() {
        this.loadFees();
    },

    async loadFees() {
        if (this.loadingFees) return;
        this.loadingFees = true;
        this.setData({ loading: true, errorText: '' });
        try {
            await getApp().ready();
            const fees = await merchant.call('merchant.settings');
            this.applyFees(fees);
        } catch (error) {
            this.setData({ errorText: error.message });
        } finally {
            this.setData({ loading: false });
            this.loadingFees = false;
        }
    },

    applyFees(fees) {
        const condiments = fmt.plainYuan(fees.condiments);
        const tableware = fmt.plainYuan(fees.tableware);
        this.setData({ condiments, tableware, originalCondiments: condiments, originalTableware: tableware });
    },

    onField(event) {
        this.setData({ [event.currentTarget.dataset.field]: event.detail.value, formError: '', notice: '' });
    },

    async saveFees() {
        if (this.data.saving || this.data.initializing) return;
        this.setData({ saving: true, formError: '', notice: '' });
        try {
            const fees = await merchant.call('merchant.saveSettings', {
                condiments: merchant.cents(this.data.condiments, '小料单价'),
                tableware: merchant.cents(this.data.tableware, '餐具单价'),
            });
            this.applyFees(fees);
            this.setData({ notice: '已保存，下一轮开桌起生效' });
        } catch (error) {
            this.setData({ formError: error.message });
        } finally {
            this.setData({ saving: false });
        }
    },

    async initialize() {
        if (this.data.initializing || this.data.saving) return;
        this.setData({ initializing: true, initNotice: '', initError: '' });
        try {
            if (!await merchant.confirm('补齐初始数据', '补齐默认桌台，并在云端配置了初始菜单时补齐菜单。')) return;
            const result = await merchant.call('merchant.initialize');
            const { importedCategories: categories, importedDishes: dishes, importedTables: tables } = result;
            this.setData({ initNotice: categories || dishes || tables
                ? '已新增 ' + categories + ' 个分类、' + dishes + ' 道菜和 ' + tables + ' 张桌。'
                : '没有需要补齐的初始数据。' });
        } catch (error) {
            this.setData({ initError: error.message });
        } finally {
            this.setData({ initializing: false });
        }
    },
});
