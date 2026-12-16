#!/usr/bin/env node
/**
 * jaas-tokens: create, rotate and inspect the 8x8 JaaS (Jitsi) video tokens.
 *
 *   npm run jaas -- keygen                  make a new RS256 key pair in .jaas/
 *   npm run jaas -- sign --expires 30d      sign a fresh token for every player
 *   npm run jaas -- check [file]            show who each token is for and when it expires
 *
 * Run `npm run jaas -- help` for every option. Uses only Node's built-in crypto.
 * Secrets never belong in git: .jaas/ is ignored, and the tool refuses to read
 * a private key from a tracked path inside the repository.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseArgs } = require('util');
const { PLAYERS, jwtEnvName, COMMUNITY_JWT_ENV } = require('../server/players');

const ROOT = path.resolve(__dirname, '..');
const SECRETS_DIR = path.join(ROOT, '.jaas');
const CONFIG_FILE = path.join(SECRETS_DIR, 'config.env');

// Public values: the app ID is already in client/src/components/VideoRoom.jsx
const DEFAULT_APP_ID = 'vpaas-magic-cookie-3652cf032c2e40239b1a3e773f2fafa7';
const DEFAULT_ROOM = 'MMPPoker';
const DEFAULT_EXPIRES = '30d';

const HELP = `
Usage: npm run jaas -- <command> [options]

Commands
  keygen            Make a new RSA key pair for a JaaS API key
  sign              Sign new tokens and write them as JWT_<USER>=... lines
  check [file|-]    Decode tokens and show each one's user, room, key and expiry.
                    Reads the file given, "-" for stdin, or else .jaas/tokens.env
                    and then .env
  help              Show this text

Key and app (flags win over env vars; .jaas/config.env is read if present)
  --app-id <id>        JaaS app ID (JAAS_APP_ID). Default: ${DEFAULT_APP_ID}
  --kid <id>           API key ID from the JaaS console (JAAS_KID). The app ID
                       prefix is added if you give only the part after the "/"
  --key-file <path>    PEM private key (JAAS_PRIVATE_KEY_FILE). Default: .jaas/private.pem
                       JAAS_PRIVATE_KEY may hold the PEM itself instead

sign
  --expires <when>     A duration (90m, 12h, 30d, 6w) or a date/time (2027-02-01).
                       Default: ${DEFAULT_EXPIRES}
  --room <name>        Room the token admits to. Default: ${DEFAULT_ROOM}
  --only <a,b>         Only these user names (and "community")
  --no-community       Skip the ${COMMUNITY_JWT_ENV} token
  --community-name <n> Display name for the /community screen. Default: Community
  --out <path>         Where to write the tokens. Default: .jaas/tokens.env
  --stdout             Print the tokens instead of writing a file
  --do-spec <in.json>  Also write a copy of a DigitalOcean app spec (from
                       "doctl apps spec get <app> --format json") with the
                       tokens set as encrypted SECRET env vars
  --do-spec-out <path> Where that copy goes. Default: .jaas/app-spec.json

keygen
  --out <dir>          Where to write private.pem and public.pem. Default: .jaas/

check
  --public-key <path>  Also verify each signature with this public key
  --from-env           Read the JWT_* variables from the environment instead
`;

function fail(message) {
    console.error(`jaas-tokens: ${message}`);
    process.exit(1);
}

function base64url(input) {
    return Buffer.from(input).toString('base64url');
}

/** Parse "30d", "12h", "2027-02-01" into a unix time (seconds) after `now` */
function parseExpiry(value, now) {
    const match = /^(\d+)\s*(s|m|h|d|w)$/i.exec(value.trim());
    if (match) {
        const unit = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[match[2].toLowerCase()];
        return now + Number(match[1]) * unit;
    }
    const at = Date.parse(value);
    if (Number.isNaN(at)) fail(`--expires "${value}" is neither a duration (30d) nor a date (2027-02-01)`);
    const seconds = Math.floor(at / 1000);
    if (seconds <= now) fail(`--expires "${value}" is in the past`);
    return seconds;
}

function isInside(child, parent) {
    const rel = path.relative(parent, child);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Refuse to read or write secrets at a path git would pick up */
function assertNotCommittable(file, what) {
    const abs = path.resolve(file);
    if (!isInside(abs, ROOT)) return;
    try {
        execFileSync('git', ['check-ignore', '-q', abs], { cwd: ROOT, stdio: 'ignore' });
    } catch (err) {
        if (err.status === 1) {
            fail(`${what} ${path.relative(ROOT, abs)} is inside the repository and not git-ignored. ` +
                'Keep it in .jaas/ or outside the repository.');
        }
        // git missing or not a repository: nothing to protect against
    }
}

function writeSecret(file, contents) {
    assertNotCommittable(file, 'Output');
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, contents, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
}

function loadPrivateKey(keyFile) {
    if (!keyFile && process.env.JAAS_PRIVATE_KEY) {
        // Allow a PEM squeezed onto one line with literal \n
        return crypto.createPrivateKey(process.env.JAAS_PRIVATE_KEY.replace(/\\n/g, '\n'));
    }
    const file = keyFile || path.join(SECRETS_DIR, 'private.pem');
    if (!fs.existsSync(file)) {
        fail(`No private key at ${file}. Pass --key-file, set JAAS_PRIVATE_KEY_FILE or JAAS_PRIVATE_KEY, ` +
            'or run "npm run jaas -- keygen".');
    }
    assertNotCommittable(file, 'Private key');
    const key = crypto.createPrivateKey(fs.readFileSync(file));
    if (key.asymmetricKeyType !== 'rsa') fail(`${file} is a ${key.asymmetricKeyType} key; JaaS needs RSA (RS256)`);
    return key;
}

function signJwt(header, payload, privateKey) {
    const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
    const signature = crypto.sign('sha256', Buffer.from(input), privateKey);
    return `${input}.${signature.toString('base64url')}`;
}

function decodeJwt(token) {
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) throw new Error('not a JWT');
    return {
        header: JSON.parse(Buffer.from(h, 'base64url')),
        payload: JSON.parse(Buffer.from(p, 'base64url')),
        signingInput: `${h}.${p}`,
        signature: Buffer.from(s, 'base64url')
    };
}

/** The claims JaaS expects: https://developer.8x8.com/jaas/docs/api-keys-jwt */
function buildClaims({ appId, room, name, id, moderator, now, exp }) {
    return {
        aud: 'jitsi',
        iss: 'chat',
        sub: appId,
        room,
        iat: now,
        nbf: now - 60, // a little slack for clock skew
        exp,
        context: {
            user: { id, name, moderator: moderator ? 'true' : 'false', 'hidden-from-recorder': false },
            features: {
                livestreaming: false,
                recording: false,
                transcription: false,
                'outbound-call': false,
                'sip-outbound-call': false
            }
        }
    };
}

/** KEY=value lines (quotes and "export" allowed); a bare JWT on its own line becomes "token N" */
function parseEnvFile(text) {
    const out = {};
    let bare = 0;
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(?:-\s*)?(?:export\s+)?([A-Za-z0-9_]+)\s*[=:]\s*["']?([^"'\s#]*)["']?/.exec(line);
        if (m) out[m[1]] = m[2];
        else if (/^\s*eyJ[\w-]+\.[\w-]+\.[\w-]+\s*$/.test(line)) out[`token ${++bare}`] = line.trim();
    }
    return out;
}

/**
 * Set the tokens in a DigitalOcean app spec as encrypted SECRET env vars.
 * App-level envs get every token. A component that defines one of the same
 * keys would override the app-level value, so those entries are updated too.
 */
function patchDoSpec(spec, tokens) {
    const setIn = (envs, keys) => {
        for (const key of keys) {
            const existing = envs.find((e) => e.key === key);
            if (existing) Object.assign(existing, { value: tokens[key], type: 'SECRET' });
            else envs.push({ key, value: tokens[key], scope: 'RUN_TIME', type: 'SECRET' });
        }
    };
    for (const kind of ['services', 'workers', 'jobs', 'static_sites', 'functions']) {
        for (const component of spec[kind] || []) {
            if (!component.envs) continue;
            setIn(component.envs, Object.keys(tokens).filter((k) => component.envs.some((e) => e.key === k)));
        }
    }
    spec.envs = spec.envs || [];
    setIn(spec.envs, Object.keys(tokens));
    return spec;
}

function cmdKeygen(values) {
    const dir = values.out || SECRETS_DIR;
    const privFile = path.join(dir, 'private.pem');
    const pubFile = path.join(dir, 'public.pem');
    if (fs.existsSync(privFile)) fail(`${privFile} already exists. Move it aside first; rotating means a new key.`);
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 4096,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    writeSecret(privFile, privateKey);
    fs.writeFileSync(pubFile, publicKey);
    console.log(`Wrote ${path.relative(process.cwd(), privFile)} (private, mode 600)`);
    console.log(`Wrote ${path.relative(process.cwd(), pubFile)}\n`);
    console.log('Next: in the JaaS console, API Keys → Add API key → upload public.pem.');
    console.log('Copy the key ID it shows, then put it in .jaas/config.env as JAAS_KID=... and run sign.\n');
    console.log(publicKey);
}

function cmdSign(values) {
    const appId = values['app-id'] || process.env.JAAS_APP_ID || DEFAULT_APP_ID;
    let kid = values.kid || process.env.JAAS_KID;
    if (!kid) fail('Missing the API key ID. Pass --kid or set JAAS_KID (JaaS console → API Keys).');
    if (!kid.includes('/')) kid = `${appId}/${kid}`;
    if (!kid.startsWith(`${appId}/`)) fail(`Key ID ${kid} does not belong to app ${appId}`);

    const privateKey = loadPrivateKey(values['key-file'] || process.env.JAAS_PRIVATE_KEY_FILE);
    const now = Math.floor(Date.now() / 1000);
    const exp = parseExpiry(values.expires || DEFAULT_EXPIRES, now);
    const room = values.room || DEFAULT_ROOM;

    const only = values.only ? new Set(values.only.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
    if (only) {
        const known = new Set([...PLAYERS.map((p) => p.user_name), 'community']);
        const unknown = [...only].filter((u) => !known.has(u));
        if (unknown.length) fail(`Unknown user name(s): ${unknown.join(', ')}. Players live in server/players.js`);
    }

    const subjects = PLAYERS
        .filter((p) => !only || only.has(p.user_name))
        .map((p) => ({ env: jwtEnvName(p.user_name), id: p.user_name, name: p.display_name, moderator: true }));
    if (!values['no-community'] && (!only || only.has('community'))) {
        subjects.push({ env: COMMUNITY_JWT_ENV, id: 'community', name: values['community-name'] || 'Community', moderator: false });
    }
    if (!subjects.length) fail('Nothing to sign');

    const header = { alg: 'RS256', kid, typ: 'JWT' };
    const tokens = {};
    for (const s of subjects) {
        tokens[s.env] = signJwt(header, buildClaims({ appId, room, ...s, now, exp }), privateKey);
    }

    const expiresAt = new Date(exp * 1000).toISOString();
    const body = `# 8x8 JaaS tokens. Signed ${new Date(now * 1000).toISOString()} with ${kid}\n` +
        `# Room ${room}. Expire ${expiresAt}\n` +
        Object.entries(tokens).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';

    if (values.stdout) {
        process.stdout.write(body);
    } else {
        const out = values.out || path.join(SECRETS_DIR, 'tokens.env');
        writeSecret(out, body);
        console.error(`Wrote ${Object.keys(tokens).length} tokens to ${path.relative(process.cwd(), out)} (mode 600)`);
    }

    if (values['do-spec']) {
        const spec = JSON.parse(fs.readFileSync(values['do-spec'], 'utf8'));
        const out = values['do-spec-out'] || path.join(SECRETS_DIR, 'app-spec.json');
        writeSecret(out, JSON.stringify(patchDoSpec(spec, tokens), null, 2) + '\n');
        console.error(`Wrote the updated app spec to ${path.relative(process.cwd(), out)}`);
        console.error('Apply it with: doctl apps update <app-id> --spec ' + path.relative(process.cwd(), out));
    }
    console.error(`Tokens expire ${expiresAt}`);
}

function cmdCheck(values, file) {
    let env;
    if (values['from-env']) {
        env = process.env;
    } else if (file === '-') {
        env = parseEnvFile(fs.readFileSync(0, 'utf8'));
    } else {
        // Default: the tokens sign wrote, else the app's own .env
        const candidates = file ? [file] : [path.join(SECRETS_DIR, 'tokens.env'), path.join(ROOT, '.env')];
        const source = candidates.find((f) => fs.existsSync(f));
        if (!source) {
            fail(`No tokens to check: ${candidates.map((f) => path.relative(process.cwd(), f)).join(' and ')} ` +
                (candidates.length > 1 ? 'do not exist' : 'does not exist') + '.\n' +
                '  npm run jaas -- check <file>           an env file with JWT_*=... lines\n' +
                '  pbpaste | npm run jaas -- check -      tokens pasted on stdin (JWT_X=... lines or bare tokens)\n' +
                '  npm run jaas -- check --from-env       JWT_* variables already in your shell\n' +
                'DigitalOcean will not show encrypted values again, so live tokens can only be read from a copy you kept.');
        }
        console.error(`Reading ${path.relative(process.cwd(), source)}`);
        env = parseEnvFile(fs.readFileSync(source, 'utf8'));
    }
    const publicKey = values['public-key'] ? crypto.createPublicKey(fs.readFileSync(values['public-key'])) : null;
    const expected = [...PLAYERS.map((p) => jwtEnvName(p.user_name)), COMMUNITY_JWT_ENV];
    const now = Date.now() / 1000;
    const rows = [];
    const extra = Object.keys(env).filter((k) => k.startsWith('token ') ||
        (/^JWT_/.test(k) && !expected.includes(k)));
    for (const key of [...expected, ...extra]) {
        const token = env[key];
        if (!token) { rows.push([key, 'MISSING', '', '', '', '']); continue; }
        try {
            const { header, payload, signingInput, signature } = decodeJwt(token);
            const days = ((payload.exp - now) / 86400).toFixed(1);
            let sig = '';
            if (publicKey) sig = crypto.verify('sha256', Buffer.from(signingInput), publicKey, signature) ? 'ok' : 'BAD';
            rows.push([
                key,
                payload.context?.user?.name ?? '?',
                payload.room ?? '?',
                (header.kid || '?').split('/').pop(),
                new Date(payload.exp * 1000).toISOString().slice(0, 16).replace('T', ' '),
                payload.exp < now ? 'EXPIRED' : `${days}d left`,
                sig
            ]);
        } catch (err) {
            rows.push([key, `unreadable (${err.message})`, '', '', '', '']);
        }
    }
    const head = ['VAR', 'USER', 'ROOM', 'KEY', 'EXPIRES (UTC)', 'STATUS', publicKey ? 'SIG' : ''];
    const widths = head.map((_, i) => Math.max(...[head, ...rows].map((r) => String(r[i] ?? '').length)));
    for (const r of [head, ...rows]) console.log(r.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ').trimEnd());
}

function main() {
    if (fs.existsSync(CONFIG_FILE)) require('dotenv').config({ path: CONFIG_FILE, quiet: true });

    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            'app-id': { type: 'string' },
            kid: { type: 'string' },
            'key-file': { type: 'string' },
            expires: { type: 'string' },
            room: { type: 'string' },
            only: { type: 'string' },
            'no-community': { type: 'boolean' },
            'community-name': { type: 'string' },
            out: { type: 'string' },
            stdout: { type: 'boolean' },
            'do-spec': { type: 'string' },
            'do-spec-out': { type: 'string' },
            'public-key': { type: 'string' },
            'from-env': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' }
        }
    });
    const [command = 'help', arg] = positionals;
    if (values.help || command === 'help') return console.log(HELP.trim());
    if (command === 'keygen') return cmdKeygen(values);
    if (command === 'sign') return cmdSign(values);
    if (command === 'check') return cmdCheck(values, arg);
    fail(`Unknown command "${command}". Try: npm run jaas -- help`);
}

if (require.main === module) {
    try {
        main();
    } catch (err) {
        fail(err.message);
    }
}

module.exports = { buildClaims, signJwt, decodeJwt, parseExpiry, patchDoSpec };
