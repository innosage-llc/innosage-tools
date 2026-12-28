// Service-side authentication only. This module is NOT an agent-facing CLI or
// security boundary when imported from an agent-writable checkout. A separately
// installed, protected release broker owns the startup config, hooks, and the
// verified checkout; callers can submit only the two-field release request.
const ALLOWED_KEYS = Object.freeze(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_TTL_SECONDS = 3600;
const EXPIRY_MARGIN_MS = 30_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHA = /^[a-f0-9]{40}$/;
const SECRET_PATH = /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,16384}$/;
const CF_TOKEN = /^[A-Za-z0-9_-]{16,512}$/;

export class LocalReleaseAuthError extends Error {
  constructor(code) {
    // Fixed messages only: third-party response, command output, and exception
    // objects can contain credentials. Never attach a cause or request body.
    const messages = {
      CONFIG: 'Trusted local release service configuration is invalid.',
      REQUEST: 'Invalid local release request.',
      BUSY: 'Local release service is busy; reconcile the existing operation.',
      APPROVAL: 'Local release candidate is not authorized.',
      BOOTSTRAP: 'Protected release identity is unavailable.',
      AUTH: 'Local release identity authentication failed.',
      EXPIRY: 'Local release access token is outside its approved lifetime or has expired.',
      SCOPE: 'Required release credential is unavailable or out of scope.',
      DEPLOY: 'Local release operation did not complete. Reconcile its protected receipt before retrying.',
    };
    super(messages[code] || 'Local release service failed.');
    this.name = 'LocalReleaseAuthError';
    this.code = code;
  }
}
const fail = code => { throw new LocalReleaseAuthError(code); };

function snapshot(value, keys, code) {
  // Accept only data records (e.g. parsed JSON), not inherited keys, getters,
  // extra caller-supplied options, or symbol-bearing records.
  try {
    if (!value || typeof value !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(code);
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length || !keys.every(key => own.includes(key))) fail(code);
    const result = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail(code);
      result[key] = descriptor.value;
    }
    return Object.freeze(result);
  } catch { fail(code); }
}

function validateConfig(value) {
  const config = snapshot(value, ['infisicalOrigin', 'projectId', 'secretPath', 'clientId', 'environment', 'expectedAccountId'], 'CONFIG');
  const { infisicalOrigin, projectId, secretPath, clientId, environment, expectedAccountId } = config;
  let origin;
  try {
    if (typeof infisicalOrigin !== 'string' || infisicalOrigin.length > 512) fail('CONFIG');
    origin = new URL(infisicalOrigin);
    if (origin.protocol !== 'https:' || origin.username || origin.password ||
        origin.pathname !== '/' || origin.search || origin.hash || origin.origin !== infisicalOrigin) fail('CONFIG');
  } catch { fail('CONFIG'); }
  if (!['prod', 'staging'].includes(environment) ||
      typeof expectedAccountId !== 'string' || !/^[a-f0-9]{32}$/.test(expectedAccountId) ||
      typeof projectId !== 'string' || !UUID.test(projectId) ||
      typeof clientId !== 'string' || !UUID.test(clientId) ||
      typeof secretPath !== 'string' || secretPath.length > 512 || !SECRET_PATH.test(secretPath)) fail('CONFIG');
  return config;
}

function validateRequest(value, environment) {
  const request = snapshot(value, ['operation', 'sourceRevision'], 'REQUEST');
  const operations = environment === 'prod' ? ['production', 'resume-production'] : ['staging'];
  if (!operations.includes(request.operation) ||
      typeof request.sourceRevision !== 'string' || !SHA.test(request.sourceRevision)) fail('REQUEST');
  return request;
}

async function fixedJson(fetcher, url, init, errorCode) {
  // No redirects (including same-host), ambient credentials, cookie, cache, or
  // request-selected host. Read a bounded body and do not retain error payloads.
  try {
    const response = await fetcher(url, {
      ...init, redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200 || response.redirected ||
        response.url && response.url !== url.href ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '') ||
        !response.body) {
      await response.body?.cancel().catch(() => {});
      fail(errorCode);
    }
    const size = response.headers.get('content-length');
    if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_RESPONSE_BYTES)) {
      await response.body.cancel().catch(() => {});
      fail(errorCode);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let count = 0;
    let body = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        count += value.byteLength;
        if (count > MAX_RESPONSE_BYTES) fail(errorCode);
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
      return JSON.parse(body);
    } finally {
      body = '';
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch { fail(errorCode); }
}

/**
 * Construct once inside a service-owned, approved installation. All functions
 * and config supplied here are privileged startup dependencies, never request
 * fields. `authorizeCandidate` checks signed exact candidate/GO/receipt/ledger
 * and returns true only if the protected operation may proceed. The registered
 * `deploy` callback must reverify and reserve approval immediately before the
 * provider mutation; for staging the callback deploys a previously built,
 * sealed artifact only, never runs npm/build/lint with credentials; it must use the sealed service checkout and fixed adapter.
 * For resume it may reconcile/publicize the verified prior deployment only.
 * `readBootstrap` returns the dedicated Universal Auth client secret from a
 * service-controlled OS vault. No implementation reads the owner's login or
 * Keychain directly; provisioning and ACL verification are separate steps.
 *
 * The service owns the process/runtime. The broker never exposes this factory,
 * arbitrary callbacks, credentials, response bodies, or arbitrary shell exec
 * to an agent. No credential is placed in process.env. A trusted adapter may
 * inject only the two supplied keys into its fixed deploy child; discard stdout
 * and stderr rather than trying to redact arbitrary provider output.
 */
export function createLocalReleaseAuthenticator({ config: startupConfig, readBootstrap, authorizeCandidate,
  deploy, request = fetch, now = Date.now } = {}) {
  const config = validateConfig(startupConfig);
  if (![readBootstrap, authorizeCandidate, deploy, request, now].every(fn => typeof fn === 'function')) fail('CONFIG');
  let busy = false;

  async function readCredentials() {
    const credentials = Object.create(null);
    let clientSecret;
    let accessToken;
    let response;
    try {
      try { clientSecret = await readBootstrap(); } catch { fail('BOOTSTRAP'); }
      if (typeof clientSecret !== 'string' || !TOKEN.test(clientSecret)) fail('BOOTSTRAP');
      const commencedAt = now();
      if (!Number.isSafeInteger(commencedAt)) fail('EXPIRY');
      response = await fixedJson(request, new URL('/api/v1/auth/universal-auth/login', config.infisicalOrigin), {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ clientId: config.clientId, clientSecret }),
      }, 'AUTH');
      clientSecret = undefined;
      if (!response || response.tokenType !== 'Bearer' || typeof response.accessToken !== 'string' ||
          !TOKEN.test(response.accessToken)) fail('AUTH');
      if (!Number.isSafeInteger(response.expiresIn) || response.expiresIn <= EXPIRY_MARGIN_MS / 1000 ||
          response.expiresIn > MAX_TOKEN_TTL_SECONDS ||
          !Number.isSafeInteger(response.accessTokenMaxTTL) || response.accessTokenMaxTTL < response.expiresIn ||
          response.accessTokenMaxTTL > MAX_TOKEN_TTL_SECONDS) fail('EXPIRY');
      accessToken = response.accessToken;
      const expiresAt = commencedAt + response.expiresIn * 1000;
      response = undefined;
      const assertFresh = () => {
        const current = now();
        if (!Number.isSafeInteger(current) || current < commencedAt || current + EXPIRY_MARGIN_MS >= expiresAt) fail('EXPIRY');
      };
      for (const key of ALLOWED_KEYS) {
        assertFresh();
        const url = new URL(`/api/v4/secrets/${key}`, config.infisicalOrigin);
        url.search = new URLSearchParams({ projectId: config.projectId, environment: config.environment,
          secretPath: config.secretPath, type: 'shared', includeImports: 'false',
          expandSecretReferences: 'false', viewSecretValue: 'true' });
        response = await fixedJson(request, url, {
          method: 'GET', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        }, 'SCOPE');
        assertFresh();
        const secret = response?.secret;
        if (!secret || secret.secretKey !== key || secret.environment !== config.environment ||
            secret.secretPath !== config.secretPath || secret.type !== 'shared' ||
            (Object.hasOwn(secret, 'workspace') && secret.workspace !== config.projectId) ||
            (Object.hasOwn(secret, 'projectId') && secret.projectId !== config.projectId) ||
            secret.secretValueHidden === true || typeof secret.secretValue !== 'string' ||
            (key === 'CLOUDFLARE_ACCOUNT_ID' ? secret.secretValue !== config.expectedAccountId : !CF_TOKEN.test(secret.secretValue))) fail('SCOPE');
        credentials[key] = secret.secretValue;
        response = undefined;
      }
      assertFresh();
      return credentials;
    } catch (error) {
      for (const key of ALLOWED_KEYS) delete credentials[key];
      if (error instanceof LocalReleaseAuthError) throw error;
      fail('AUTH');
    } finally {
      clientSecret = undefined;
      accessToken = undefined;
      response = undefined;
    }
  }

  return async function handleLocalRelease(rawRequest) {
    const candidate = validateRequest(rawRequest, config.environment);
    if (busy) fail('BUSY');
    busy = true;
    let credentials;
    try {
      let permitted = false;
      try { permitted = await authorizeCandidate(candidate); } catch { fail('APPROVAL'); }
      if (permitted !== true) fail('APPROVAL');
      credentials = await readCredentials();
      // Fixed, startup-owned adapter only. The caller never sees its output or
      // any original exception; protected receipts provide recovery evidence.
      try { await deploy(candidate, credentials); } catch { fail('DEPLOY'); }
      return { status: 'OK' };
    } finally {
      if (credentials) for (const key of ALLOWED_KEYS) delete credentials[key];
      busy = false;
    }
  };
}
