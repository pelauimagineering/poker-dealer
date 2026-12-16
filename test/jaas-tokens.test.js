// Unit tests for scripts/jaas-tokens.js (no network, no files)
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { buildClaims, signJwt, decodeJwt, parseExpiry, patchDoSpec } = require('../scripts/jaas-tokens');

test('signs an RS256 JaaS token that verifies with the public key', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const appId = 'vpaas-magic-cookie-test';
    const header = { alg: 'RS256', kid: `${appId}/key1`, typ: 'JWT' };
    const claims = buildClaims({ appId, room: 'MMPPoker', id: 'gary', name: 'Gary', moderator: true, now: 1000, exp: 2000 });
    const token = signJwt(header, claims, privateKey);

    const { header: h, payload, signingInput, signature } = decodeJwt(token);
    assert.deepStrictEqual(h, header);
    assert.strictEqual(payload.aud, 'jitsi');
    assert.strictEqual(payload.iss, 'chat');
    assert.strictEqual(payload.sub, appId);
    assert.strictEqual(payload.room, 'MMPPoker');
    assert.strictEqual(payload.exp, 2000);
    assert.strictEqual(payload.context.user.moderator, 'true');
    assert.ok(crypto.verify('sha256', Buffer.from(signingInput), publicKey, signature));
});

test('parses durations and dates for --expires', () => {
    assert.strictEqual(parseExpiry('30d', 0), 30 * 86400);
    assert.strictEqual(parseExpiry('12h', 100), 100 + 12 * 3600);
    assert.strictEqual(parseExpiry('2w', 0), 14 * 86400);
    assert.strictEqual(parseExpiry('2030-01-01T00:00:00Z', 0), Date.UTC(2030, 0, 1) / 1000);
});

test('sets tokens as SECRET envs in a DigitalOcean app spec', () => {
    const spec = {
        envs: [{ key: 'JWT_GARY', value: 'EV[old]', type: 'SECRET' }, { key: 'RESET_PHRASE', value: 'EV[x]', type: 'SECRET' }],
        services: [{ name: 'web', envs: [{ key: 'JWT_DEE', value: 'plain' }] }]
    };
    patchDoSpec(spec, { JWT_GARY: 'g', JWT_DEE: 'd' });
    assert.deepStrictEqual(spec.envs, [
        { key: 'JWT_GARY', value: 'g', type: 'SECRET' },
        { key: 'RESET_PHRASE', value: 'EV[x]', type: 'SECRET' },
        { key: 'JWT_DEE', value: 'd', scope: 'RUN_TIME', type: 'SECRET' }
    ]);
    assert.deepStrictEqual(spec.services[0].envs, [{ key: 'JWT_DEE', value: 'd', type: 'SECRET' }]);
});
