const customer = require('../../utils/customer-bill');
const store = require('../../utils/store');

const ENV_TEXT = { develop: '开发版', trial: '体验版', release: '正式版' };

function readVersion() {
    try {
        const info = wx.getAccountInfoSync();
        const mini = info && info.miniProgram;
        if (!mini || !mini.version) return '';
        return 'v' + mini.version + (ENV_TEXT[mini.envVersion] ? ' · ' + ENV_TEXT[mini.envVersion] : '');
    } catch (error) {
        return '';
    }
}

Page({
    data: {
        shopName: '小牛火锅点餐',
        versionText: '',
        hasTable: false,
        canManage: false,
        roleCheckFailed: false,
        checkingRole: false,
    },

    onShow() {
        const app = getApp();
        const { tableCode } = customer.routeContext({}, false);
        this.setData({
            shopName: app.globalData.shopName || this.data.shopName,
            versionText: readVersion(),
            hasTable: !!tableCode,
            roleCheckFailed: false,
        });
        return this.checkRole();
    },

    async checkRole() {
        const check = this.merchantCheck = {};
        this.setData({ canManage: false, checkingRole: true });
        try {
            await getApp().ready();
            if (this.merchantCheck !== check) return;
            if (store.getMode() !== 'cloud') {
                this.setData({ roleCheckFailed: false });
                return;
            }
            const { data, error } = await store.service('merchant.status');
            if (this.merchantCheck !== check) return;
            this.setData({
                canManage: !error && !!data && (data.role === 'owner' || data.role === 'staff'),
                roleCheckFailed: !!error && !['FORBIDDEN', 'UNAUTHORIZED'].includes(error.code),
            });
        } catch (error) {
            if (this.merchantCheck === check) this.setData({ roleCheckFailed: true });
        } finally {
            if (this.merchantCheck === check) this.setData({ checkingRole: false });
        }
    },

    onHide() { this.merchantCheck = null; },
    onUnload() { this.merchantCheck = null; },

    goOrders() {
        const { tableCode, billId } = customer.routeContext({}, false);
        customer.openOrders(tableCode, billId);
    },
    goMenu() { customer.openMenu(); },
    openAdmin() {
        if (this.data.canManage) wx.navigateTo({ url: '/pages/admin/admin' });
    },
});
