const BusinessError = require('./business-error');
const crypto = require('crypto');
const core = require('./core');
const store = require('./db');
const data = require('./merchant-db');
const catalog = require('./merchant-catalog');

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

async function requireRole(openid, minimum, reader = store.db()) {
    const team = await data.read(reader, TEAM_COLLECTION, TEAM_ID);
    const member = findMember(team, openid);
    if (!member || (minimum === 'owner' && member.role !== 'owner')) {
        throw new BusinessError(minimum === 'owner' ? '只有店主可以操作' : '请先绑定商家账号', 'FORBIDDEN');
    }
    return member;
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

async function staff(p, ctx) {
    await ctx.requireRole('owner');
    const team = await data.read(store.db(), TEAM_COLLECTION, TEAM_ID);
    const members = [team.owner, ...(team.staff || [])].map((person) => ({
        ...publicMember(person), joinedAt: person.joinedAt,
    }));
    return core.success({ members });
}

async function invite(p, ctx) {
    await ctx.requireRole('owner');
    const code = crypto.randomBytes(5).toString('hex').toUpperCase();
    const expiresAt = Date.now() + INVITE_EXPIRY_MS;
    await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        const invites = (team.invites || []).filter((row) => row.expiresAt > Date.now());
        if (invites.length >= MAX_INVITES) throw new BusinessError('有效邀请码已达上限，请使用已有邀请码');
        invites.push({ hash: store.sha256(code), expiresAt });
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { ...team, invites });
    });
    return core.success({ code, expiresAt });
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
        const invites = (team && team.invites || []).filter((row) => row.expiresAt > Date.now());
        if (!invites.some((row) => row.hash === hash)) throw new BusinessError('邀请码已使用或已过期');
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
    await ctx.requireRole('owner');
    await data.transaction(async (tx) => {
        const team = await data.read(tx, TEAM_COLLECTION, TEAM_ID);
        if (team.owner.memberId === p.memberId) throw new BusinessError('店主权限始终有效');
        const staff = (team.staff || []).filter((person) => person.memberId !== p.memberId);
        await data.write(tx, TEAM_COLLECTION, TEAM_ID, { ...team, staff });
    });
    return core.success({ memberId: p.memberId });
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
    'merchant.join': join,
    'merchant.revoke': revoke,
    'merchant.settings': settings,
    'merchant.saveSettings': saveSettings,
};

module.exports = { requireRole, getFees, routes };
