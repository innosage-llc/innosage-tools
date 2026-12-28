import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalReleaseAuthenticator, LocalReleaseAuthError } from './local-release-auth.mjs';

// These are conspicuously synthetic fixtures. No real auth, keychain, deployment,
// process environment mutations, file persistence, or network requests occur.
const ORIGIN = 'https://vault.example.invalid';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';
const PATH = '/release-only';
const BOOTSTRAP = 'SYNTHETIC-BOOTSTRAP-not-a-secret';
const ACCESS = 'SYNTHETIC-ACCESS-not-a-secret';
const CLOUDFLARE = 'SYNTHETIC-CLOUDFLARE-not-a-secret';
const ACCOUNT = 'a'.repeat(32);
const SHA = 'b'.repeat(40);
const PROD = Object.freeze({ operation: 'production', sourceRevision: SHA });
const STAGE = Object.freeze({ operation: 'staging', sourceRevision: SHA });
const RESUME = Object.freeze({ operation: 'resume-production', sourceRevision: SHA });
const config = Object.freeze({ infisicalOrigin: ORIGIN, projectId: PROJECT, clientId: CLIENT,
  secretPath: PATH, environment: 'prod', expectedAccountId: ACCOUNT });
const login = Object.freeze({ tokenType: 'Bearer', accessToken: ACCESS, expiresIn: 900, accessTokenMaxTTL: 1800 });
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', ...headers },
});
const secret = (secretKey, secretValue, environment = 'prod') => ({ secretKey, secretValue,
  workspace: PROJECT, environment, secretPath: PATH, type: 'shared', secretValueHidden: false });

function fixture(overrides = {}) {
  const events = [];
  const calls = [];
  let epoch = 1_800_000_000_000;
  let given;
  let credentialCopy;
  let givenCandidate;
  const options = {
    config: { ...config },
    now: () => epoch,
    readBootstrap: async () => { events.push('bootstrap'); return BOOTSTRAP; },
    authorizeCandidate: async () => { events.push('authorize'); return true; },
    deploy: async (candidate, credentials) => {
      events.push('deploy');
      given = credentials;
      givenCandidate = { ...candidate };
      credentialCopy = { ...credentials };
      return { private: CLOUDFLARE }; // MUST NOT be returned to caller.
    },
    request: async (url, init) => {
      calls.push({ url: url.href, init });
      if (url.pathname.endsWith('/login')) return json(login);
      const name = url.pathname.split('/').at(-1);
      return json({ secret: secret(name, name === 'CLOUDFLARE_API_TOKEN' ? CLOUDFLARE : ACCOUNT,
        url.searchParams.get('environment')) });
    },
    ...overrides,
  };
  return { options, calls, events, tick: ms => { epoch += ms; }, get given() { return given; },
    get credentialCopy() { return credentialCopy; }, get givenCandidate() { return givenCandidate; },
    create: () => createLocalReleaseAuthenticator(options) };
}
function code(expected) {
  return error => {
    assert.ok(error instanceof LocalReleaseAuthError);
    assert.equal(error.code, expected);
    assert.equal(error.cause, undefined);
    const output = String(error) + error.stack + JSON.stringify(error);
    for (const value of [BOOTSTRAP, ACCESS, CLOUDFLARE]) assert.equal(output.includes(value), false);
    return true;
  };
}

test('only approved exact production candidate gets the two allowlisted keys; output and environment do not leak', async () => {
  const f = fixture();
  // Record presence only; never inspect any actual host credential value.
  const envBefore = [Object.hasOwn(process.env, 'CLOUDFLARE_API_TOKEN'),
    Object.hasOwn(process.env, 'INFISICAL_TOKEN')];
  assert.deepEqual(await f.create()(PROD), { status: 'OK' });
  assert.deepEqual(f.events, ['authorize', 'bootstrap', 'deploy']);
  assert.deepEqual(f.givenCandidate, PROD);
  assert.deepEqual(f.credentialCopy, { CLOUDFLARE_API_TOKEN: CLOUDFLARE, CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
  assert.deepEqual(Object.keys(f.given), []); // reference dropped/scrubbed after completion.
  assert.deepEqual([Object.hasOwn(process.env, 'CLOUDFLARE_API_TOKEN'),
    Object.hasOwn(process.env, 'INFISICAL_TOKEN')], envBefore);
  assert.equal(f.calls.length, 3);
  const [auth, ...reads] = f.calls;
  assert.equal(auth.url, `${ORIGIN}/api/v1/auth/universal-auth/login`);
  assert.equal(auth.init.method, 'POST');
  assert.equal(auth.init.body.get('clientId'), CLIENT);
  assert.equal(auth.init.body.get('clientSecret'), BOOTSTRAP);
  assert.equal(auth.init.headers.Authorization, undefined);
  for (const [i, read] of reads.entries()) {
    const u = new URL(read.url);
    assert.equal(u.origin, ORIGIN);
    assert.equal(u.pathname, `/api/v4/secrets/${['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'][i]}`);
    assert.deepEqual(Object.fromEntries(u.searchParams), { projectId: PROJECT, environment: 'prod', secretPath: PATH,
      type: 'shared', includeImports: 'false', expandSecretReferences: 'false', viewSecretValue: 'true' });
    assert.equal(read.init.method, 'GET');
    assert.equal(read.init.headers.Authorization, `Bearer ${ACCESS}`);
    assert.equal(read.init.body, undefined);
  }
  for (const call of f.calls) {
    assert.equal(call.init.redirect, 'error'); assert.equal(call.init.credentials, 'omit');
    assert.equal(call.init.cache, 'no-store'); assert.ok(call.init.signal instanceof AbortSignal);
    assert.equal(call.url.includes(ACCESS) || call.url.includes(BOOTSTRAP), false);
  }
});

test('configuration is copied at construction and can never be changed by request or later mutation', async () => {
  const f = fixture(); const run = f.create();
  f.options.config.infisicalOrigin = 'https://attacker.example.invalid';
  f.options.config.projectId = '33333333-3333-4333-8333-333333333333';
  f.options.config.secretPath = '/other';
  f.options.config.environment = 'staging';
  f.options.config.clientId = '44444444-4444-4444-8444-444444444444';
  await run(PROD);
  assert.ok(f.calls.every(call => new URL(call.url).origin === ORIGIN));
  assert.equal(new URL(f.calls[1].url).searchParams.get('projectId'), PROJECT);
  assert.equal(f.calls[0].init.body.get('clientId'), CLIENT);
  assert.equal(new URL(f.calls[1].url).searchParams.get('secretPath'), PATH);
});

test('stage credential profile is independent of production and mutually refuses operations', async () => {
  const f = fixture({ config: { ...config, environment: 'staging' } }); const stage = f.create();
  await assert.rejects(stage(PROD), code('REQUEST'));
  await assert.rejects(stage(RESUME), code('REQUEST'));
  assert.equal(f.calls.length, 0);
  await stage(STAGE);
  assert.equal(f.givenCandidate.operation, 'staging');
  assert.ok(f.calls.slice(1).every(call => new URL(call.url).searchParams.get('environment') === 'staging'));
  const p = fixture(); await assert.rejects(p.create()(STAGE), code('REQUEST'));
  assert.equal(p.calls.length, 0);
});

test('resume is explicit and delegates only resume operation to protected adapter', async () => {
  const f = fixture(); assert.deepEqual(await f.create()(RESUME), { status: 'OK' });
  assert.deepEqual(f.givenCandidate, RESUME);
});

for (const [label, input] of [
  ['different target', { ...PROD, operation: 'rollback' }], ['short sha', { ...PROD, sourceRevision: 'b'.repeat(39) }],
  ['shell syntax', { ...PROD, sourceRevision: `${SHA};sh` }], ['arbitrary command', { ...PROD, command: 'sh' }],
  ['cwd override', { ...PROD, cwd: '/tmp' }], ['host override', { ...PROD, infisicalOrigin: 'https://evil.invalid' }],
  ['env override', { ...PROD, environment: 'dev' }], ['project override', { ...PROD, projectId: 'other' }],
  ['extra prototype', Object.assign(Object.create({ env: {} }), PROD)], ['missing source', { operation: 'production' }],
  ['getter', { operation: 'production', get sourceRevision() { throw new Error(BOOTSTRAP); } }],
  ['trailing newline', { ...PROD, sourceRevision: `${SHA}\n` }],
]) {
  test(`reject invalid request: ${label} before authorization or credential read`, async () => {
    const f = fixture(); await assert.rejects(f.create()(input), code('REQUEST'));
    assert.deepEqual(f.events, []); assert.deepEqual(f.calls, []);
  });
}

for (const [label, patch] of [
  ['insecure origin', { infisicalOrigin: 'http://vault.example.invalid' }],
  ['path origin', { infisicalOrigin: `${ORIGIN}/another` }],
  ['userinfo origin', { infisicalOrigin: 'https://a:b@vault.example.invalid' }],
  ['fragment', { infisicalOrigin: `${ORIGIN}#x` }], ['workspace invalid', { projectId: 'other' }],
  ['client invalid', { clientId: 'xxx' }], ['path traversal', { secretPath: '/release/../other' }],
  ['wrong environment', { environment: 'dev' }], ['pinned account invalid', { expectedAccountId: 'missing' }], ['extra config', { auth: 'untrusted' }],
]) {
  test(`reject invalid privileged config: ${label}`, () => {
    const f = fixture({ config: { ...config, ...patch } });
    assert.throws(() => f.create(), code('CONFIG'));
    assert.deepEqual(f.events, []);
  });
}

test('no credential lookup for rejected or throwing approval checks', async () => {
  for (const authorizeCandidate of [async () => false, async () => 'yes', async () => { throw new Error(CLOUDFLARE); }]) {
    const f = fixture({ authorizeCandidate });
    await assert.rejects(f.create()(PROD), code('APPROVAL'));
    assert.deepEqual(f.events, []); assert.deepEqual(f.calls, []);
  }
});

test('protected bootstrap unavailable is redacted and fails without request', async () => {
  for (const readBootstrap of [async () => { throw new Error(BOOTSTRAP); }, async () => '', async () => undefined]) {
    const f = fixture({ readBootstrap });
    await assert.rejects(f.create()(PROD), code('BOOTSTRAP'));
    assert.equal(f.calls.length, 0); assert.deepEqual(f.events, ['authorize']);
  }
});

for (const [label, response, wanted] of [
  ['401 denied', () => json({ message: BOOTSTRAP }, 401), 'AUTH'],
  ['403 denied', () => json({ message: BOOTSTRAP }, 403), 'AUTH'],
  ['429 denied', () => json({ message: BOOTSTRAP }, 429), 'AUTH'],
  ['network exception', () => { throw new Error(BOOTSTRAP); }, 'AUTH'],
  ['redirect', () => json({ message: BOOTSTRAP }, 302, { Location: 'https://evil.invalid' }), 'AUTH'],
  ['invalid content type', () => new Response(BOOTSTRAP), 'AUTH'],
  ['non-JSON body', () => new Response(BOOTSTRAP, { headers: { 'Content-Type': 'application/json' } }), 'AUTH'],
  ['declared oversized body', () => json(login, 200, { 'Content-Length': '9999999' }), 'AUTH'],
  ['actual oversized body', () => json({ ...login, other: 'z'.repeat(70_000) }), 'AUTH'],
  ['missing access token', () => json({ ...login, accessToken: undefined }), 'AUTH'],
  ['not bearer', () => json({ ...login, tokenType: 'Other' }), 'AUTH'],
  ['too long TTL', () => json({ ...login, expiresIn: 3601 }), 'EXPIRY'],
  ['too long max TTL', () => json({ ...login, accessTokenMaxTTL: 3601 }), 'EXPIRY'],
  ['expired token', () => json({ ...login, expiresIn: 0 }), 'EXPIRY'],
  ['not integer', () => json({ ...login, expiresIn: 61.5 }), 'EXPIRY'],
  ['near expiry token', () => json({ ...login, expiresIn: 30 }), 'EXPIRY'],
  ['missing TTL', () => json({ ...login, expiresIn: undefined }), 'EXPIRY'],
]) {
  test(`login failure: ${label} is closed, redacted and not retried`, async () => {
    let n = 0;
    const f = fixture({ request: async () => { n++; return response(); } });
    await assert.rejects(f.create()(PROD), code(wanted)); assert.equal(n, 1);
    assert.deepEqual(f.events, ['authorize', 'bootstrap']);
  });
}

for (const [label, response] of [
  ['401 mid-read', () => json({ message: ACCESS }, 401)],
  ['wrong key', () => json({ secret: secret('OTHER_SECRET', CLOUDFLARE) })],
  ['wrong workspace', () => json({ secret: { ...secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE), workspace: 'other' } })],
  ['wrong env', () => json({ secret: secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE, 'dev') })],
  ['wrong scope', () => json({ secret: { ...secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE), secretPath: '/untrusted' } })],
  ['personal override', () => json({ secret: { ...secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE), type: 'personal' } })],
  ['hidden value', () => json({ secret: { ...secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE), secretValueHidden: true } })],
  ['invalid token', () => json({ secret: secret('CLOUDFLARE_API_TOKEN', '${untrusted-reference}') })],
  ['missing value', () => json({ secret: secret('CLOUDFLARE_API_TOKEN', undefined) })],
]) {
  test(`secret read failure: ${label} cannot reach adapter or expose credentials`, async () => {
    let n = 0;
    const f = fixture({ request: async () => ++n === 1 ? json(login) : response() });
    await assert.rejects(f.create()(PROD), code('SCOPE')); assert.equal(n, 2);
    assert.deepEqual(f.events, ['authorize', 'bootstrap']);
  });
}

test('partial credentials (invalid account ID or late 401) never reach adapter', async () => {
  for (const third of [json({ secret: secret('CLOUDFLARE_ACCOUNT_ID', 'invalid') }),
    json({ secret: secret('CLOUDFLARE_ACCOUNT_ID', 'e'.repeat(32)) }), json({ note: ACCESS }, 401)]) {
    let n = 0;
    const f = fixture({ request: async () => [json(login), json({ secret: secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE) }), third][n++] });
    await assert.rejects(f.create()(PROD), code('SCOPE'));
    assert.equal(n, 3); assert.deepEqual(f.events, ['authorize', 'bootstrap']);
  }
});

test('token expiring while reading secrets or backward clock drift aborts before deploy', async () => {
  for (const elapsed of [899_000, -1000]) {
    const f = fixture(); let n = 0;
    f.options.request = async () => {
      n++;
      if (n === 1) return json(login);
      f.tick(elapsed);
      return json({ secret: secret('CLOUDFLARE_API_TOKEN', CLOUDFLARE) });
    };
    await assert.rejects(f.create()(PROD), code('EXPIRY'));
    assert.equal(n, 2); assert.deepEqual(f.events, ['authorize', 'bootstrap']);
  }
});

test('each authorized operation fetches fresh short-lived identity and secrets; no cache or stale token fallback', async () => {
  const f = fixture(); const run = f.create();
  await run(PROD); f.tick(1_800_000); await run(RESUME);
  assert.equal(f.calls.length, 6); assert.equal(f.events.filter(e => e === 'bootstrap').length, 2);
  assert.equal(f.calls.filter(c => c.url.endsWith('/login')).length, 2);
});

test('adapter failure yields fixed recovery error, scrubs credential object, no automatic mutation retry', async () => {
  let leakedRef;
  const f = fixture({ deploy: async (_candidate, credentials) => { leakedRef = credentials; throw new Error(CLOUDFLARE); } });
  await assert.rejects(f.create()(PROD), code('DEPLOY'));
  assert.deepEqual(Object.keys(leakedRef), []); assert.equal(f.calls.length, 3);
});

test('parallel requests fail busy before a second authorization/read; serial request after completion can proceed', async () => {
  let release;
  let started;
  const startedPromise = new Promise(r => { started = r; });
  const gate = new Promise(r => { release = r; });
  let count = 0;
  const f = fixture({ deploy: async () => { count++; started(); await gate; } });
  const run = f.create();
  const one = run(PROD); await startedPromise;
  await assert.rejects(run(RESUME), code('BUSY'));
  assert.equal(f.calls.length, 3);
  release(); await one; await run(RESUME);
  assert.equal(count, 2); assert.equal(f.calls.length, 6);
});
