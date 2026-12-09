const merchant = require('../../utils/merchant-ui');
const { SHOP_NAME } = require('../../utils/config');
const { shortTime } = require('../../utils/format');
const INVITE_STORAGE_PREFIX = 'hotpot_staff_invitations_';
const INVITE_ID = /^[a-f0-9]{24}$/;
const INVITE_CODE = /^[A-F0-9]{10}$/;

function readInviteCodes(ownerId) {
    try {
        const saved = wx.getStorageSync(INVITE_STORAGE_PREFIX + ownerId);
        return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch (error) { return {}; }
}

function saveInviteCodes(ownerId, codes) {
    try { wx.setStorageSync(INVITE_STORAGE_PREFIX + ownerId, codes); } catch (error) { /* 仍可分享本页内的邀请。 */ }
}

Page({
    data: {
        loading: true, members: [], errorText: '', generating: false,
        invites: [], inviteError: '', cancellingId: '', revokingId: '',
        isPrimaryOwner: false, changingRoleId: '', memberError: '',
    },

    onShow() {
        this.visible = true;
        this.loadTeam();
    },

    onHide() {
        this.visible = false;
        clearTimeout(this.inviteTimer);
    },

    onUnload() {
        this.onHide();
        this.unloaded = true;
        this.activeInvites = [];
        this.inviteCodes = {};
    },

    onPullDownRefresh() { this.loadTeam().finally(() => wx.stopPullDownRefresh()); },

    async loadTeam() {
        if (this.loadingTeam || this.data.generating || this.data.cancellingId) return;
        this.loadingTeam = true;
        this.setData({ loading: true, errorText: '' });
        try {
            await getApp().ready();
            const team = await merchant.call('merchant.staff');
            if (this.unloaded) return;
            const owner = team.self || team.members.find((member) => member.role === 'owner');
            if (!owner || !owner.memberId) throw new Error('无法确认店主身份，请重新加载');
            const ownerId = owner.memberId;
            const currentCodes = this.ownerId === ownerId ? this.inviteCodes : {};
            this.ownerId = ownerId;
            this.inviteCodes = { ...readInviteCodes(ownerId), ...currentCodes };
            this.activeInvites = team.invites || [];
            this.updateInvites();
            this.setData({ members: team.members, isPrimaryOwner: Boolean(team.self && team.self.isPrimaryOwner) });
        } catch (error) {
            if (!this.unloaded) this.setData({ errorText: error.message });
        } finally {
            if (!this.unloaded) this.setData({ loading: false });
            this.loadingTeam = false;
        }
    },

    async createInvite() {
        if (!this.ownerId || this.data.generating || this.data.cancellingId || this.data.loading || this.data.errorText) return;
        const ownerId = this.ownerId;
        this.setData({ generating: true, inviteError: '' });
        try {
            const { code, inviteId, expiresAt } = await merchant.call('merchant.invite');
            if (!INVITE_CODE.test(code) || !INVITE_ID.test(inviteId) || !Number.isFinite(expiresAt)) {
                throw new Error('邀请暂时无法生成，请重试');
            }
            saveInviteCodes(ownerId, { ...readInviteCodes(ownerId), [inviteId]: code });
            if (this.unloaded) return;
            this.inviteCodes[inviteId] = code;
            this.activeInvites.unshift({ inviteId, expiresAt });
            this.updateInvites();
        } catch (error) {
            if (!this.unloaded) this.setData({ inviteError: error.message });
        } finally {
            if (!this.unloaded) this.setData({ generating: false });
        }
    },

    updateInvites() {
        clearTimeout(this.inviteTimer);
        const now = Date.now();
        this.activeInvites = this.activeInvites.filter(({ expiresAt }) => expiresAt > now)
            .sort((first, second) => second.expiresAt - first.expiresAt);
        const codes = {};
        const invites = this.activeInvites.map(({ inviteId, expiresAt }) => {
            const code = this.inviteCodes[inviteId];
            const canShare = INVITE_CODE.test(code);
            if (canShare) codes[inviteId] = code;
            return { inviteId, expiresText: shortTime(expiresAt), canShare };
        });
        this.inviteCodes = codes;
        saveInviteCodes(this.ownerId, codes);
        this.setData({ invites });
        if (this.visible && this.activeInvites.length) {
            const nextExpiry = Math.min(...this.activeInvites.map(({ expiresAt }) => expiresAt));
            this.inviteTimer = setTimeout(() => this.updateInvites(), nextExpiry - now);
        }
    },

    onShareAppMessage(event) {
        const target = event && event.from === 'button' && event.target;
        const inviteId = target && target.dataset && target.dataset.invite;
        if (target && target.id === 'share-staff-invite-' + inviteId && INVITE_ID.test(inviteId)
            && !this.data.loading && !this.data.errorText && !this.data.generating && !this.data.cancellingId) {
            const invite = this.activeInvites.find((row) => row.inviteId === inviteId && row.expiresAt > Date.now());
            const code = this.inviteCodes[inviteId];
            if (invite && INVITE_CODE.test(code)) {
                return {
                    title: '邀请你加入' + SHOP_NAME + '的商家工作台',
                    path: '/pages/admin/admin?invite=' + encodeURIComponent(code),
                    imageUrl: '/images/brand-logo.png',
                };
            }
        }
        return { title: SHOP_NAME, path: '/pages/home/home', imageUrl: '/images/brand-logo.png' };
    },

    async cancelInvite(event) {
        const inviteId = event.currentTarget.dataset.invite;
        if (!INVITE_ID.test(inviteId) || !this.ownerId || this.data.loading || this.data.errorText
            || this.data.generating || this.data.cancellingId) return;
        this.setData({ cancellingId: inviteId, inviteError: '' });
        try {
            if (!await merchant.confirm('取消邀请', '已发送的邀请卡片将无法用于加入门店。')) return;
            const result = await merchant.call('merchant.cancelInvite', { inviteId });
            if (this.unloaded) return;
            this.activeInvites = this.activeInvites.filter((row) => row.inviteId !== inviteId);
            this.updateInvites();
            merchant.toast(result.cancelled ? '邀请已取消' : '邀请已不可用');
        } catch (error) {
            if (!this.unloaded) this.setData({ inviteError: error.message });
        } finally {
            if (!this.unloaded) this.setData({ cancellingId: '' });
        }
    },

    openMemberActions(event) {
        if (this.data.revokingId || this.data.changingRoleId) return;
        const { id } = event.currentTarget.dataset;
        const member = this.data.members.find((row) => row.memberId === id);
        if (!member) return;
        const actions = [];
        if (this.data.isPrimaryOwner && !member.isPrimaryOwner) {
            const role = member.role === 'staff' ? 'owner' : 'staff';
            actions.push({ title: role === 'owner' ? '设为店主' : '改为店员', run: () => this.changeMemberRole(event, role) });
        }
        if (member.role === 'staff') actions.push({ title: '撤销权限', run: () => this.revoke(event) });
        if (!actions.length) return;
        wx.showActionSheet({
            itemList: actions.map((action) => action.title),
            success: ({ tapIndex }) => { if (!this.unloaded) actions[tapIndex]?.run(); },
        });
    },

    async revoke(event) {
        if (this.data.revokingId || this.data.changingRoleId) return;
        const { id } = event.currentTarget.dataset;
        const member = this.data.members.find((item) => item.memberId === id && item.role === 'staff');
        if (!member) return;
        this.setData({ revokingId: id, memberError: '' });
        try {
            if (!await merchant.confirm('撤销店员权限', member.name + ' 将无法继续接单、改单或结算。')) return;
            await merchant.call('merchant.revoke', { memberId: id });
            if (this.unloaded) return;
            this.setData({ members: this.data.members.filter((member) => member.memberId !== id) });
            merchant.toast('已撤销权限');
        } catch (error) {
            if (!this.unloaded) this.setData({ memberError: error.message });
        } finally {
            if (!this.unloaded) this.setData({ revokingId: '' });
        }
    },

    async changeMemberRole(event, targetRole) {
        const { members, isPrimaryOwner, changingRoleId, revokingId } = this.data;
        if (!isPrimaryOwner || changingRoleId || revokingId) return;
        const { id } = event.currentTarget.dataset;
        const member = members.find((item) => item.memberId === id && !item.isPrimaryOwner);
        if (!member || !['staff', 'owner'].includes(member.role)) return;
        const role = targetRole || (member.role === 'staff' ? 'owner' : 'staff');
        if (role === member.role) return;
        const promote = role === 'owner';
        const title = promote ? '设为店主' : '改为店员';
        const description = promote
            ? '请确认「' + member.name + '」本人已用微信加入。授权后可管理菜品、桌台和员工，并查看历史账单。'
            : '「' + member.name + '」将保留接单和结算权限，管理权限随之取消。';
        this.setData({ changingRoleId: id, memberError: '' });
        try {
            if (!await merchant.confirm(title, description) || this.unloaded) return;
            const { member: updated } = await merchant.call('merchant.setMemberRole', { memberId: id, role });
            if (this.unloaded) return;
            this.setData({ members: this.data.members.map((item) => item.memberId === id ? updated : item) });
            merchant.toast(promote ? '已授予店主权限' : '已改为店员');
        } catch (error) {
            if (!this.unloaded) {
                this.setData({ memberError: error.message });
                await this.loadTeam();
            }
        } finally {
            if (!this.unloaded) this.setData({ changingRoleId: '' });
        }
    },
});
