const BusinessError = require('./business-error');
const crypto = require('crypto');
const core = require('./core');
const store = require('./db');
const data = require('./merchant-db');
const catalog = require('./merchant-catalog');
const notify = require('./merchant-notify');

const TEAM_COLLECTION = 'merchant_access';
const TEAM_ID = 'team';
const SETTINGS = 'shop_settings';
const SETTINGS_ID = 'default';
const INVITE_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MAX_INVITES = 20;
const MAX_STAFF = 80;
const CLAIM_WINDOW_MS = 15 * 60 * 1000;
const CLAIM_MAX_FAILURES = 5;

function publicMember(member, hasOwner = true) {
    return {
        role: member && member.role || null,
        name: member && member.name || '',
        memberId: member && member.memberId || '',
        hasOwner,
    };
}

function findMember(team, openid) {
    if (!openid || !team) return null;
    if (team.owner && team.owner.openid === openid) return team.owner;
    return (team.staff || []).find((person) => person.openid === openid) || null;
}

function requireTeamRole(team, openid, minimum) {
    const member = findMember(team, openid);
    if (!member || (minimum === 'owner' && member.role !== 'owner')) {
        throw new BusinessError(minimum === 'owner' ? '只有店主可以操作' : '请先绑定商家账号', 'FORBIDDEN');
    }
    return member;
}

async function requireRole(openid, minimum, reader = store.db()) {
    return requireTeamRole(await data.read(reader, TEAM_COLLECTION, TEAM_ID), openid, minimum);
}

async function status(p, ctx) {
    const team = await data.read(store.db(), TEAM_COLLECTION, TEAM_ID);
    return core.success(publicMember(findMember(team, ctx.openid), Boolean(team && team.owner)));
}

function requireIdentity(ctx) {
    if (!ctx.openid) throw new BusinessError('微信身份不可用，请重新进入小程序');
}

function nameOf(value) {
    const name = core.cleanText(value, 24);
    if (!name) throw new BusinessError('请填写称呼');
    return name;
}

function memberFor(openid, role, name) {
    return { openid, role, name, memberId: store.sha256(openid).slice(0, 24), joinedAt: Date.now() };
}

async function claim(p, ctx) {
    requireIdentity(ctx);
    const current = await data.read(store.db(), TEAM_COLLECTION, TEAM_ID);
    if (current && current.owner) {
        if (current.owner.openid !== ctx.openid) throw new BusinessError('店主已绑定，请使用店员邀请码');
        return core.success(publicMember(current.owner));
    }
    const check = store.checkPin(p.pin);
    const owner = check.ok ? memberFor(ctx.openid, 'owner', nameOf(p.name)) : null;
    const collections = check.ok
        ? [TEAM_COLLECTION, SETTINGS, 'table_display_codes', 'dining_slots', 'dining_bills', 'dining_requests']
        : [TEAM_COLLECTION];
    await Promise.all(collections.map(store.ensureCollection));
    const attemptId = 'claim_' + store.sha256(ctx.openid).slice(0, 32);
    const result = await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        if (team && team.owner && team.owner.openid !== ctx.openid) throw new BusinessError('店主已绑定，请使用店员邀请码');
        if (team && team.owner) return { member: team.owner };
        const now = Date.now();
        const attempt = await data.read(tx, TEAM_COLLECTION, attemptId);
        const expiresAt = attempt && attempt.expiresAt > now ? attempt.expiresAt : now + CLAIM_WINDOW_MS;
        const failures = attempt && attempt.expiresAt > now ? attempt.failures : 0;
        if (failures >= CLAIM_MAX_FAILURES) {
            return { error: '绑定尝试过多，请 15 分钟后重试', code: 'RATE_LIMITED' };
        }
        if (!check.ok) {
            await data.write(tx, TEAM_COLLECTION, attemptId, { failures: failures + 1, expiresAt });
            return { error: check.message, code: 'FORBIDDEN' };
        }
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { owner, staff: [], invites: [] });
        return { member: owner };
    });
    if (result.error) throw new BusinessError(result.error, result.code);
    return core.success(publicMember(result.member));
}

function publicTeamMember(member, primary) {
    return { ...publicMember(member), joinedAt: member.joinedAt, isPrimaryOwner: member === primary };
}

async function staff(p, ctx) {
    const team = await data.read(store.db(), TEAM_COLLECTION, TEAM_ID);
    const caller = requireTeamRole(team, ctx.openid, 'owner');
    const self = { ...publicMember(caller), isPrimaryOwner: caller === team.owner };
    const members = [team.owner, ...(team.staff || [])].map((person) => publicTeamMember(person, team.owner));
    return core.success({ self, members, invites: activeInvites(team).map(publicInvite) });
}

function activeInvites(team) {
    return (team && team.invites || []).filter((row) => row.expiresAt > Date.now());
}

function publicInvite(invite) {
    return { inviteId: invite.id || invite.hash.slice(0, 24), expiresAt: invite.expiresAt };
}

async function invite(p, ctx) {
    const code = crypto.randomBytes(5).toString('hex').toUpperCase();
    const entry = { id: crypto.randomBytes(12).toString('hex'), hash: store.sha256(code), expiresAt: Date.now() + INVITE_EXPIRY_MS };
    await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        requireTeamRole(team, ctx.openid, 'owner');
        const invites = activeInvites(team);
        if (invites.length >= MAX_INVITES) throw new BusinessError('有效邀请已达上限，请取消未使用的邀请后重试');
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { ...team, invites: invites.concat(entry) });
    });
    return core.success({ code, ...publicInvite(entry) });
}

async function cancelInvite(p, ctx) {
    const cancelled = await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        requireTeamRole(team, ctx.openid, 'owner');
        if (typeof p.inviteId !== 'string' || !/^[a-f0-9]{24}$/.test(p.inviteId)) {
            throw new BusinessError('邀请编号无效');
        }
        const invites = activeInvites(team);
        const keep = invites.filter((row) => publicInvite(row).inviteId !== p.inviteId);
        if (keep.length === invites.length) return false;
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { ...team, invites: keep });
        return true;
    });
    return core.success({ inviteId: p.inviteId, cancelled });
}

async function join(p, ctx) {
    requireIdentity(ctx);
    const code = core.cleanText(p.code, 20).toUpperCase().replace(/[\s-]/g, '');
    if (!/^[A-F0-9]{10}$/.test(code)) throw new BusinessError('请输入有效的邀请码');
    const name = nameOf(p.name);
    const hash = store.sha256(code);
    const member = await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        const existing = findMember(team, ctx.openid);
        if (existing) return existing;
        const invites = activeInvites(team);
        if (!invites.some((row) => row.hash === hash)) throw new BusinessError('邀请码已使用、取消或过期，请向店主索取新邀请', 'INVITE_INACTIVE');
        const people = team.staff || [];
        if (people.length >= MAX_STAFF) throw new BusinessError('店员人数已达上限');
        const person = memberFor(ctx.openid, 'staff', name);
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, {
            ...team, staff: people.concat(person), invites: invites.filter((row) => row.hash !== hash),
        });
        return person;
    });
    return core.success(publicMember(member));
}

async function revoke(p, ctx) {
    await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        requireTeamRole(team, ctx.openid, 'owner');
        if (team.owner.memberId === p.memberId) throw new BusinessError('主店主权限始终有效', 'FORBIDDEN');
        const staff = team.staff || [];
        const member = staff.find((person) => person.memberId === p.memberId);
        if (!member) return;
        if (member.role === 'owner') throw new BusinessError('请先由主店主将该店主设为店员', 'FORBIDDEN');
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { ...team, staff: staff.filter((person) => person !== member) });
    });
    return core.success({ memberId: p.memberId });
}

async function setMemberRole(p, ctx) {
    const member = await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        const primary = team && team.owner;
        if (!ctx.openid || !primary || primary.openid !== ctx.openid) {
            throw new BusinessError('只有主店主可以调整店主权限', 'FORBIDDEN');
        }
        const { memberId, role } = p;
        if (memberId === primary.memberId) throw new BusinessError('主店主权限不能变更', 'FORBIDDEN');
        if (role !== 'owner' && role !== 'staff') throw new BusinessError('人员角色无效', 'INVALID_ROLE');
        if (typeof memberId !== 'string' || !/^[a-f0-9]{24}$/.test(memberId)) {
            throw new BusinessError('成员编号无效', 'INVALID_MEMBER');
        }
        const people = team.staff || [];
        const target = people.find((person) => person.memberId === memberId);
        if (!target) throw new BusinessError('成员尚未加入或已移除', 'MEMBER_NOT_FOUND');
        if (target.role === role) return publicTeamMember(target, primary);
        const updated = { ...target, role };
        const staff = people.map((person) => person === target ? updated : person);
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { ...team, staff });
        return publicTeamMember(updated, primary);
    });
    return core.success({ member });
}

async function getFees(reader = store.db()) {
    const settings = await data.read(reader, SETTINGS, SETTINGS_ID);
    return {
        condiments: settings && Number.isInteger(settings.condiments) ? settings.condiments : core.PER_PERSON_ITEMS[0].price,
        tableware: settings && Number.isInteger(settings.tableware) ? settings.tableware : core.PER_PERSON_ITEMS[1].price,
    };
}

async function settings(p, ctx) {
    await ctx.requireRole('owner');
    return core.success(await getFees());
}

async function saveSettings(p, ctx) {
    await ctx.requireRole('owner');
    const condiments = catalog.money(p.condiments, '小料单价');
    const tableware = catalog.money(p.tableware, '餐具单价');
    await data.write(store.db(), SETTINGS, SETTINGS_ID, { condiments, tableware, updatedAt: Date.now() });
    return core.success({ condiments, tableware });
}

const routes = {
    ...catalog.routes,
    'merchant.status': status,
    'merchant.claim': claim,
    'merchant.staff': staff,
    'merchant.invite': invite,
    'merchant.cancelInvite': cancelInvite,
    'merchant.join': join,
    'merchant.revoke': revoke,
    'merchant.setMemberRole': setMemberRole,
    'merchant.settings': settings,
    'merchant.saveSettings': saveSettings,
    'merchant.subscribe': notify.saveSubscription,
};

module.exports = { requireRole, getFees, routes };
