#!/usr/bin/env node
/**
 * jaas-tokens: create, rotate and inspect the 8x8 JaaS (Jitsi) video tokens.
 *
 *   npm run jaas -- keygen                  make a new RS256 key pair in .jaas/
 *   npm run jaas -- sign --expires 30d      sign a fresh token for every player
 *   npm run jaas -- check [file]            show who each token is for and when it expires
 *   npm run jaas:rotate                     all of the above, plus the DigitalOcean deploy
 *
 * Run `npm run jaas -- help` for every option. Uses only Node's built-in crypto.
 * Secrets never belong in git: .jaas/ is ignored, and the tool refuses to read
 * a private key from a tracked path inside the repository.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const readline = require('readline');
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
  rotate            The whole rotation in one go: check doctl, sign new tokens,
                    put them on the DigitalOcean app, wait for the deploy, check.
                    Asks before deploying. Also: npm run jaas:rotate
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
                       Default: JAAS_EXPIRES, else ${DEFAULT_EXPIRES}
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

rotate (takes the sign options too)
  -y, --yes            Do not ask before deploying
  --dry-run            Sign and write .jaas/app-spec.json, but deploy nothing
  --no-wait            Start the deploy and return without waiting

  .jaas/config.env may also set JAAS_EXPIRES (default expiry), JAAS_DO_CONTEXT
  (doctl login to use) and JAAS_DO_APP_ID (saved automatically the first time)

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
    const exp = parseExpiry(values.expires || process.env.JAAS_EXPIRES || DEFAULT_EXPIRES, now);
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

    const out = values.out || path.join(SECRETS_DIR, 'tokens.env');
    if (values.stdout) {
        process.stdout.write(body);
    } else {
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
    return { tokens, expiresAt, out, publicKey: crypto.createPublicKey(privateKey) };
}

// ---------------------------------------------------------------- rotate

const DO_TOKENS_URL = 'https://cloud.digitalocean.com/account/api/tokens';

/**
 * Run doctl. A DIGITALOCEAN_ACCESS_TOKEN in the shell silently overrides the
 * saved doctl login, and a stale one fails with 401, so it is left out: the
 * tool always uses a saved doctl context (JAAS_DO_CONTEXT, or doctl's current one).
 */
function doctl(args, { json = false, inherit = false } = {}) {
    const env = { ...process.env };
    delete env.DIGITALOCEAN_ACCESS_TOKEN;
    const context = process.env.JAAS_DO_CONTEXT;
    const full = [...args, ...(context ? ['--context', context] : []), ...(json ? ['--output', 'json'] : [])];
    const r = spawnSync('doctl', full, { env, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe', maxBuffer: 64 * 1024 * 1024 });
    if (r.error && r.error.code === 'ENOENT') {
        fail('doctl is not installed. Install it (macOS: brew install doctl), then run this again.');
    }
    if (r.status !== 0) {
        // With --output json, doctl reports errors as JSON on stdout, not stderr
        const detail = [r.stderr, r.stdout].filter(Boolean).map((t) => t.trim()).filter(Boolean).join('\n');
        const err = new Error(`doctl ${full.join(' ')} failed (exit ${r.status})${detail ? `:\n${detail}` : ''}`);
        err.detail = detail || `(no output; exit ${r.status})`;
        throw err;
    }
    return json ? JSON.parse(r.stdout) : r.stdout;
}

function appendConfig(key, value) {
    fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
    const existing = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, 'utf8') : '';
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(CONFIG_FILE, `${sep}${key}=${value}\n`, { mode: 0o600 });
    process.env[key] = value;
    console.error(`Saved ${key}=${value} to .jaas/config.env`);
}

/**
 * Check doctl can do what rotate needs, and return the account's apps.
 * Uses `apps list` rather than `account get`, because a token scoped to
 * Apps only (all rotate needs) is refused account details.
 */
function doPreflight() {
    if (process.env.DIGITALOCEAN_ACCESS_TOKEN) {
        console.error('Note: ignoring DIGITALOCEAN_ACCESS_TOKEN from your shell; using the saved doctl login instead.');
    }
    const named = process.env.JAAS_DO_CONTEXT;
    const where = named ? `doctl context "${named}"` : "doctl's current context";
    try {
        const apps = doctl(['apps', 'list'], { json: true }) || [];
        console.error(`DigitalOcean: ${where} can see ${apps.length} app${apps.length === 1 ? '' : 's'}`);
        return apps;
    } catch (err) {
        const context = named || 'poker';
        const denied = /\b401\b|unable to authenticate/i.test(err.detail);
        const forbidden = /\b403\b|forbidden|scope/i.test(err.detail);
        fail(`doctl could not list your apps using ${where}.\n\n${err.detail}\n\n` +
            (forbidden
                ? `The token works but lacks a scope. Give it read + update on Apps at ${DO_TOKENS_URL}, then:\n`
                : denied
                    ? `doctl is not signed in there. Make a token at ${DO_TOKENS_URL} (read + update on Apps), then:\n`
                    : `See the error above. If it is a sign-in problem, make a token at ${DO_TOKENS_URL}, then:\n`) +
            `  doctl auth init --context ${context}        # paste the token when asked\n` +
            (named ? '' : `  echo 'JAAS_DO_CONTEXT=${context}' >> .jaas/config.env\n`) +
            `Check with: doctl apps list --context ${context}`);
    }
}

function findApp(apps) {
    const wanted = process.env.JAAS_DO_APP_ID;
    if (wanted) {
        const app = apps.find((a) => a.id === wanted);
        if (!app) fail(`JAAS_DO_APP_ID=${wanted} is not one of this account's apps. Remove it from .jaas/config.env to pick again.`);
        return app;
    }
    const usesTokens = (a) => [a.spec?.envs, ...(a.spec?.services || []).map((c) => c.envs)]
        .some((envs) => (envs || []).some((e) => e.key === COMMUNITY_JWT_ENV || /^JWT_/.test(e.key)));
    const matches = apps.filter(usesTokens);
    const pick = matches.length === 1 ? matches[0] : apps.length === 1 ? apps[0] : null;
    if (!pick) {
        fail('Could not tell which app is the poker table. Set it once:\n' +
            apps.map((a) => `  echo 'JAAS_DO_APP_ID=${a.id}' >> .jaas/config.env    # ${a.spec?.name} ${a.live_url || ''}`).join('\n'));
    }
    appendConfig('JAAS_DO_APP_ID', pick.id);
    return pick;
}

function confirm(question) {
    if (!process.stdin.isTTY) fail('Not a terminal, so cannot ask for confirmation. Pass --yes to go ahead.');
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); }));
}

async function cmdRotate(values) {
    // 1. Everything that can fail cheaply, before anything changes
    if (!values.yes && !values['dry-run'] && !process.stdin.isTTY) {
        fail('Not a terminal, so cannot ask before deploying. Pass --yes to go ahead.');
    }
    console.error(values['dry-run'] ? 'DRY RUN: nothing will be deployed.' : 'Will deploy after asking you.');
    const app = findApp(doPreflight());
    const name = app.spec?.name || app.id;
    const url = app.live_url || (app.default_ingress ? app.default_ingress : '');
    console.error(`App: ${name} ${url}`);

    // 2. Sign, and build the new spec
    const { tokens, expiresAt, out, publicKey } = cmdSign({ ...values, stdout: false });
    const live = doctl(['apps', 'spec', 'get', app.id, '--format', 'json']);
    const specFile = path.join(SECRETS_DIR, 'app-spec.json');
    writeSecret(specFile, JSON.stringify(patchDoSpec(JSON.parse(live), tokens), null, 2) + '\n');

    if (values['dry-run']) {
        console.error(`\nDry run: nothing deployed. New spec is in ${path.relative(process.cwd(), specFile)}.`);
        return;
    }

    // 3. Deploy
    if (!values.yes) {
        const ok = await confirm(`\nThis redeploys ${name}, which ends any game in progress and logs everyone out.\n` +
            `Deploy ${Object.keys(tokens).length} new tokens (valid until ${expiresAt.slice(0, 16).replace('T', ' ')} UTC)? [y/N] `);
        if (!ok) {
            console.error(`Stopped. Nothing deployed. The new tokens are in ${path.relative(process.cwd(), out)} if you want them.`);
            return;
        }
    }
    console.error(`\nUpdating ${name}${values['no-wait'] ? '' : ' and waiting for the deploy (a few minutes)'}...`);
    doctl(['apps', 'update', app.id, '--spec', specFile, ...(values['no-wait'] ? [] : ['--wait'])], { inherit: true });

    // 4. Confirm it took
    console.error('');
    cmdCheck({ publicKeyObject: publicKey }, out);
    if (url && !values['no-wait']) {
        try {
            const res = await fetch(new URL('/api/health', url));
            console.error(`\n${url}/api/health → ${res.status}`);
        } catch (err) {
            console.error(`\nCould not reach ${url}/api/health: ${err.message}`);
        }
    }
    console.error(`\nDone. Next rotation due before ${expiresAt.slice(0, 10)}. Open the video drawer once to confirm.`);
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
    const publicKey = values.publicKeyObject ||
        (values['public-key'] ? crypto.createPublicKey(fs.readFileSync(values['public-key'])) : null);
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

/**
 * `npm run jaas:rotate --dry-run` (no `--`) hands the flag to npm, not to us:
 * npm turns it into npm_config_dry_run=true. Pick those up so both spellings
 * work, for the flags rotate cares about.
 */
function adoptNpmFlags(values, positionals) {
    if (!process.env.npm_lifecycle_event) return;
    const npm = (name) => process.env[`npm_config_${name}`];
    const isTrue = (v) => v === 'true' || v === '1';
    const adopted = [];
    if (!values['dry-run'] && isTrue(npm('dry_run'))) { values['dry-run'] = true; adopted.push('--dry-run'); }
    if (!values.yes && isTrue(npm('yes'))) { values.yes = true; adopted.push('--yes'); }
    if (!values['no-wait'] && (isTrue(npm('no_wait')) || npm('wait') === 'false')) { values['no-wait'] = true; adopted.push('--no-wait'); }
    const exp = npm('expires');
    if (!values.expires && exp) {
        // "--expires 14d" reaches npm as expires=true with 14d as a separate argument
        const value = isTrue(exp) ? positionals.find((p, i) => i > 0 && /^\d|^\d{4}-/.test(p)) : exp;
        if (value) { values.expires = value; adopted.push(`--expires ${value}`); }
    }
    if (adopted.length) console.error(`Using ${adopted.join(' ')} (passed to npm; "npm run jaas:rotate -- ${adopted.join(' ')}" is the usual spelling)`);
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
            yes: { type: 'boolean', short: 'y' },
            'dry-run': { type: 'boolean' },
            'no-wait': { type: 'boolean' },
            help: { type: 'boolean', short: 'h' }
        }
    });
    const [command = 'help', arg] = positionals;
    adoptNpmFlags(values, positionals);
    if (values.help || command === 'help') return console.log(HELP.trim());
    if (command === 'keygen') return cmdKeygen(values);
    if (command === 'sign') return cmdSign(values);
    if (command === 'check') return cmdCheck(values, arg);
    if (command === 'rotate') return cmdRotate(values);
    fail(`Unknown command "${command}". Try: npm run jaas -- help`);
}

if (require.main === module) {
    Promise.resolve()
        .then(main)
        .catch((err) => fail(err.message));
}

module.exports = { buildClaims, signJwt, decodeJwt, parseExpiry, patchDoSpec };
