const merchant = require('../../utils/merchant-ui');

Page({
    data: { loading: true, members: [], errorText: '', generating: false, code: '', expiresText: '', inviteError: '', revokingId: '' },

    onShow() {
        this.loadTeam();
    },

    async loadTeam() {
        if (this.loadingTeam) return;
        this.loadingTeam = true;
        this.setData({ loading: true, errorText: '' });
        try {
            await getApp().ready();
            const team = await merchant.call('merchant.staff');
            this.setData({ members: team.members });
        } catch (error) {
            this.setData({ errorText: error.message });
        } finally {
            this.setData({ loading: false });
            this.loadingTeam = false;
        }
    },

    async createInvite() {
        if (this.data.generating) return;
        this.setData({ generating: true, inviteError: '' });
        try {
            const { code, expiresAt } = await merchant.call('merchant.invite');
            const date = new Date(expiresAt);
            const time = [date.getHours(), date.getMinutes()].map((value) => String(value).padStart(2, '0')).join(':');
            this.setData({ code, expiresText: (date.getMonth() + 1) + ' 月 ' + date.getDate() + ' 日 ' + time });
        } catch (error) {
            this.setData({ inviteError: error.message });
        } finally {
            this.setData({ generating: false });
        }
    },

    copyInvite() {
        if (!this.data.code) return;
        wx.setClipboardData({ data: this.data.code, fail: () => this.setData({ inviteError: '复制失败，请长按邀请码复制' }) });
    },

    async revoke(event) {
        if (this.data.revokingId) return;
        const { id, name } = event.currentTarget.dataset;
        this.setData({ revokingId: id });
        try {
            if (!await merchant.confirm('撤销店员权限', name + ' 将无法继续接单、改单或结算。')) return;
            await merchant.call('merchant.revoke', { memberId: id });
            this.setData({ members: this.data.members.filter((member) => member.memberId !== id) });
            merchant.toast('已撤销权限');
        } catch (error) {
            merchant.toast(error.message);
        } finally {
            this.setData({ revokingId: '' });
        }
    },
});
