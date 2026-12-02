const customer = require('../../utils/customer-bill');

Page({
    data: {
        shopName: '小火锅点餐',
        tableCode: '',
    },

    onShow() {
        const app = getApp();
        this.setData({
            shopName: app.globalData.shopName,
            tableCode: app.globalData.tableCode,
        });
    },

    goOrders() { wx.navigateTo({ url: '/pages/orders/orders' }); },
    goMenu() {
        if (!this.data.tableCode) {
            customer.scanAgain();
            return;
        }
        const pages = getCurrentPages();
        const previous = pages[pages.length - 2];
        if (previous && previous.route === 'pages/index/index') {
            wx.navigateBack();
            return;
        }
        wx.reLaunch({ url: '/pages/index/index' });
    },
    openAdmin() { wx.navigateTo({ url: '/pages/admin/admin' }); },
});
