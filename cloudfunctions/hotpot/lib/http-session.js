const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');

const SESSION_LIFETIME_MS = 60 * 60 * 1000;
const TOKEN_FORMAT = /^v1\.([A-Za-z0-9_-]{1,768})$/;
const TOKEN_CONTEXT = Buffer.from('hotpot-session-v1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

function encryptionKey(secret) {
    return createHash('sha256').update(secret, 'utf8').digest();
}

function issue(appId, secret, openid) {
    const expiresAt = Date.now() + SESSION_LIFETIME_MS;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv);
    cipher.setAAD(TOKEN_CONTEXT);
    const payload = JSON.stringify({ appId, openid, expiresAt });
    const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    const encoded = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
    return { token: 'v1.' + encoded, expiresAt };
}

function open(appId, secret, token) {
    const match = typeof token === 'string' && TOKEN_FORMAT.exec(token);
    if (!match) return '';
    const bytes = Buffer.from(match[1], 'base64url');
    const ciphertextStart = IV_BYTES + TAG_BYTES;
    if (bytes.length <= ciphertextStart || bytes.toString('base64url') !== match[1]) return '';
    try {
        const decipher = createDecipheriv('aes-256-gcm', encryptionKey(secret), bytes.subarray(0, IV_BYTES));
        decipher.setAAD(TOKEN_CONTEXT);
        decipher.setAuthTag(bytes.subarray(IV_BYTES, ciphertextStart));
        const plaintext = Buffer.concat([decipher.update(bytes.subarray(ciphertextStart)), decipher.final()]);
        const data = JSON.parse(plaintext.toString('utf8'));
        if (data.appId !== appId || !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now()) return '';
        return typeof data.openid === 'string' ? data.openid : '';
    } catch (error) {
        return '';
    }
}

module.exports = { issue, open };
