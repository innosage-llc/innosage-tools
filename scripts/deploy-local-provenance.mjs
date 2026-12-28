// Pure cryptographic contracts for the separately trusted local release service.
// Never load trust anchors, private keys or replay state from a candidate checkout.
// The host service authenticates the signer/approval roles, snapshots inputs and
// atomically reserves approvals in its protected store before an upload.
import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const REPOSITORY = 'innosage-llc/innosage-tools';
const PROJECT = 'innosage-tools';
const STAGING_KIND = 'innosage.tools.local-staging/v1';
const APPROVAL_KIND = 'innosage.tools.founder-production-approval/v1';
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const MAX_APPROVAL_TTL = 24 * 60 * 60 * 1000;
const MAX_DOCUMENT_BYTES = 64 * 1024;
const IDENTITY_FIELDS = ['sourceRevision', 'version', 'configHash', 'buildHash', 'assetManifestSha256', 'stagingTag', 'builtAt'];
const RECEIPT_FIELDS = [...IDENTITY_FIELDS, 'project', 'environment', 'providerEnvironment', 'branch', 'deploymentId',
  'url', 'deployedAt', 'tag', 'verified', 'checks', 'previousProductionDeploymentId'];
const STAGING_FIELDS = ['kind', 'repository', 'project', 'environment', 'sourceRevision', 'sourceTree', 'version',
  'configHash', 'buildHash', 'assetManifestSha256', 'releaseRecordSha256', 'artifactTreeSha256', 'gateReceiptSha256', 'hostedEvidenceSha256', 'stagingTag', 'stagingDeploymentId',
  'stagingUrl', 'stagingReceiptSha256', 'issuedAt'];
const APPROVAL_FIELDS = ['kind', 'repository', 'project', 'environment', 'decision', 'provenanceSha256',
  'sourceRevision', 'sourceTree', 'mainRevision', 'mainTree', 'previousProductionDeploymentId', 'nonce', 'issuedAt', 'expiresAt'];

function fail(message) { throw new Error(`Local provenance: ${message}`); }
function record(value) {
  if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    fail('expected a plain JSON object.');
  }
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !Object.getOwnPropertyDescriptor(value, key).enumerable ||
      !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) fail('non-JSON object property.');
  return value;
}
function exact(value, fields, label) {
  record(value);
  if (Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) fail(`invalid ${label} schema.`);
}
function stringMatch(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`invalid ${label}.`);
}
function date(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) fail(`invalid ${label}.`);
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== value) fail(`invalid ${label}.`);
  return instant;
}
function clock(now) {
  if (!Number.isSafeInteger(now) || now < 0) fail('invalid verification time.');
  return now;
}
function hash(value) { return createHash('sha256').update(value).digest('hex'); }

// Existing releases retain their historical buildHash for compatibility. Local
// attestations additionally bind *all* exported files, including release.json,
// with explicit type/path/content lengths so an embedded NUL cannot create an
// ambiguous alternative tree. This runs only on a service-owned immutable
// snapshot. lstat/fstat and O_NOFOLLOW are defense-in-depth, not an OS sandbox.
export function framedArtifactSha256(directory) {
  const digest = createHash('sha256').update('InnoSage Tools framed artifact tree v1\0');
  const buffer = Buffer.alloc(1024 * 1024);
  function length64(length) {
    if (!Number.isSafeInteger(length) || length < 0) fail('invalid artifact entry length.');
    const out = Buffer.alloc(8);
    out.writeBigUInt64BE(BigInt(length));
    return out;
  }
  function entry(type, relative) {
    const bytes = Buffer.from(relative, 'utf8');
    digest.update(type).update(length64(bytes.length)).update(bytes);
  }
  function same(before, after) {
    return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key => before[key] === after[key]);
  }
  function visit(relative = '') {
    const path = relative ? join(directory, relative) : directory;
    const before = lstatSync(path);
    if (!before.isDirectory()) fail('artifact root or directory is not a regular directory.');
    const names = readdirSync(path, { encoding: 'buffer' }).sort(Buffer.compare);
    for (const raw of names) {
      const name = raw.toString('utf8');
      if (!name || name === '.' || name === '..' || name.includes('\\') || !Buffer.from(name, 'utf8').equals(raw)) fail('invalid artifact entry name.');
      const child = relative ? `${relative}/${name}` : name;
      const full = join(directory, child);
      const stats = lstatSync(full);
      if (stats.isDirectory()) {
        entry('D', child);
        visit(child);
        if (!same(stats, lstatSync(full))) fail('artifact directory changed during hashing.');
        continue;
      }
      if (!stats.isFile() || stats.nlink !== 1) fail('artifact entries must be regular, unaliased files or directories.');
      if (!Number.isInteger(constants.O_NOFOLLOW)) fail('safe local artifact opening is unavailable.');
      const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!same(stats, fstatSync(fd))) fail('artifact file changed during opening.');
        entry('F', child);
        digest.update(length64(stats.size));
        let offset = 0;
        while (offset < stats.size) {
          const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, stats.size - offset), offset);
          if (!bytes) fail('artifact file truncated during hashing.');
          digest.update(buffer.subarray(0, bytes));
          offset += bytes;
        }
        if (!same(stats, fstatSync(fd)) || !same(stats, lstatSync(full))) fail('artifact file changed during hashing.');
      } finally { closeSync(fd); }
    }
    if (!same(before, lstatSync(path))) fail('artifact directory changed during hashing.');
  }
  visit();
  return digest.digest('hex');
}


// Strict JSON subset with sorted object properties and no unsupported/coercible
// values. A canonical byte encoding means duplicate JSON keys, malformed UTF-8,
// hidden properties and alternate encodings are rejected when loading envelopes.
export function canonicalJson(value) {
  function encode(item, depth) {
    if (depth > 32) fail('JSON nesting exceeds limit.');
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isSafeInteger(item) && !Object.is(item, -0)) return JSON.stringify(item);
    if (Array.isArray(item)) {
      if (Object.getPrototypeOf(item) !== Array.prototype || Reflect.ownKeys(item).length !== item.length + 1) fail('non-JSON array.');
      for (let i = 0; i < item.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('non-JSON array.');
      }
      return `[${item.map(entry => encode(entry, depth + 1)).join(',')}]`;
    }
    record(item);
    return `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${encode(item[key], depth + 1)}`).join(',')}}`;
  }
  const encoded = encode(value, 0);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_DOCUMENT_BYTES) fail('JSON document exceeds limit.');
  return encoded;
}

export function parseLocalEnvelope(input) {
  // Strictly canonical UTF-8, optionally terminated by one file newline.
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_DOCUMENT_BYTES + 1) fail('invalid envelope bytes.');
  let decoded;
  let value;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(decoded);
  } catch { fail('invalid envelope JSON.'); }
  const canonical = canonicalJson(value);
  if (decoded !== canonical && decoded !== `${canonical}\n`) fail('envelope JSON must be canonical.');
  validateEnvelope(value);
  return value;
}

function deployment(id, url) {
  stringMatch(id, UUID, 'deployment ID');
  if (url !== `https://${id.slice(0, 8)}.${PROJECT}.pages.dev`) fail('staging URL must identify the immutable provider deployment.');
}

function stagingTag(tag, version, revision) {
  if (typeof tag !== 'string') fail('invalid staging tag.');
  const suffix = `/v${version}-${revision.slice(0, 7)}`;
  if (!tag.startsWith('deploy/staging/') || !tag.endsWith(suffix)) fail('invalid staging tag.');
  const branch = tag.slice('deploy/staging/'.length, -suffix.length);
  if (!branch || branch.split('/').some(part => !/^[\w-][\w.-]*$/.test(part) || part.endsWith('.') || part.includes('..') || part.endsWith('.lock'))) fail('invalid staging tag.');
}

function validateStaging(payload) {
  exact(payload, STAGING_FIELDS, 'staging provenance');
  if (payload.kind !== STAGING_KIND || payload.repository !== REPOSITORY || payload.project !== PROJECT || payload.environment !== 'staging') fail('wrong staging identity.');
  for (const name of ['sourceRevision', 'sourceTree']) stringMatch(payload[name], SHA1, name);
  for (const name of ['configHash', 'buildHash', 'assetManifestSha256', 'releaseRecordSha256', 'artifactTreeSha256', 'gateReceiptSha256', 'hostedEvidenceSha256', 'stagingReceiptSha256']) stringMatch(payload[name], SHA256, name);
  stringMatch(payload.version, VERSION, 'version');
  stagingTag(payload.stagingTag, payload.version, payload.sourceRevision);
  deployment(payload.stagingDeploymentId, payload.stagingUrl);
  date(payload.issuedAt, 'staging issuance time');
}
function validateApproval(payload) {
  exact(payload, APPROVAL_FIELDS, 'Founder approval');
  if (payload.kind !== APPROVAL_KIND || payload.repository !== REPOSITORY || payload.project !== PROJECT ||
      payload.environment !== 'production' || payload.decision !== 'approved') fail('wrong Founder production approval identity.');
  stringMatch(payload.provenanceSha256, SHA256, 'provenance digest');
  stringMatch(payload.nonce, SHA256, 'approval nonce');
  for (const name of ['sourceRevision', 'sourceTree', 'mainRevision', 'mainTree']) stringMatch(payload[name], SHA1, name);
  if (payload.mainTree !== payload.sourceTree) fail('approved main tree does not match the staging source tree.');
  stringMatch(payload.previousProductionDeploymentId, UUID, 'previous production deployment ID');
  const issuedAt = date(payload.issuedAt, 'approval issuance time');
  const expiresAt = date(payload.expiresAt, 'approval expiry');
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_APPROVAL_TTL) fail('approval expiry exceeds its bounded lifetime.');
}
function validatePayload(payload) {
  record(payload);
  if (payload.kind === STAGING_KIND) validateStaging(payload);
  else if (payload.kind === APPROVAL_KIND) validateApproval(payload);
  else fail('unknown signed payload kind.');
}
function validateEnvelope(envelope) {
  exact(envelope, ['payload', 'signerKeyId', 'signature'], 'signature envelope');
  validatePayload(envelope.payload);
  stringMatch(envelope.signerKeyId, SHA256, 'signer key ID');
  if (typeof envelope.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature) ||
      Buffer.from(envelope.signature, 'base64url').length !== 64 ||
      Buffer.from(envelope.signature, 'base64url').toString('base64url') !== envelope.signature) fail('invalid Ed25519 signature encoding.');
}

function publicKeyOf(key) {
  // A private key is never a verifier trust input. Require an externally pinned
  // public KeyObject, or an SPKI PEM public key, not certificate or raw secret.
  if (key instanceof KeyObject) {
    if (key.type !== 'public') fail('pinned verifier key must be public.');
  } else {
    if (typeof key !== 'string' || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(key)) fail('pinned verifier key must be SPKI PEM.');
    try { key = createPublicKey(key); } catch { fail('invalid pinned verifier key.'); }
  }
  if (key.asymmetricKeyType !== 'ed25519') fail('pinned verifier key must be Ed25519.');
  return key;
}
function keyId(publicKey) { return hash(publicKey.export({ type: 'spki', format: 'der' })); }
function message(payload, signerKeyId) {
  return Buffer.from(`InnoSage Tools local release signature v1\0${canonicalJson({ payload, signerKeyId })}`);
}
export function signLocalEnvelope(payload, privateKey) {
  validatePayload(payload);
  let key;
  try { key = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey); }
  catch { fail('invalid signing key.'); }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') fail('signing key must be Ed25519.');
  const signerKeyId = keyId(createPublicKey(key));
  // Snapshot the payload before signing; the caller cannot mutate a signed copy.
  const copy = JSON.parse(canonicalJson(payload));
  const signature = sign(null, message(copy, signerKeyId), key).toString('base64url');
  return { payload: copy, signerKeyId, signature };
}
function verifyEnvelope(envelope, key) {
  validateEnvelope(envelope);
  const publicKey = publicKeyOf(key);
  if (keyId(publicKey) !== envelope.signerKeyId || !verify(null, message(envelope.payload, envelope.signerKeyId), publicKey,
    Buffer.from(envelope.signature, 'base64url'))) fail('signature does not match the pinned signer.');
}
export function localEnvelopeDigest(envelope) {
  validateEnvelope(envelope);
  return hash(canonicalJson(envelope));
}

export function makeStagingPayload({ identity, receipt, sourceTree, releaseRecordSha256, artifactTreeSha256, gateReceiptSha256, hostedEvidenceSha256, issuedAt }) {
  exact(identity, IDENTITY_FIELDS, 'release record');
  exact(receipt, RECEIPT_FIELDS, 'staging receipt');
  if (IDENTITY_FIELDS.some(name => !Object.hasOwn(receipt, name) || receipt[name] !== identity[name])) fail('staging receipt and release record differ.');
  if (receipt.project !== PROJECT || receipt.environment !== 'staging' || receipt.providerEnvironment !== 'preview' ||
      receipt.branch !== 'staging' || receipt.verified !== true || receipt.tag !== identity.stagingTag) fail('staging receipt is not a verified preview.');
  if (receipt.previousProductionDeploymentId !== null) stringMatch(receipt.previousProductionDeploymentId, UUID, 'staging previous production deployment ID');
  if (receipt.previousProductionDeploymentId === receipt.deploymentId) fail('staging deployment cannot be the previous production deployment.');
  const checks = receipt.checks;
  exact(checks, ['routes', 'assets', 'releaseIdentity', 'assetManifestSha256'], 'staging checks');
  if (checks.releaseIdentity !== 'PASS' || checks.assetManifestSha256 !== identity.assetManifestSha256 ||
      !Number.isSafeInteger(checks.routes) || checks.routes < 1 || !Number.isSafeInteger(checks.assets) || checks.assets < 1) fail('staging receipt lacks complete asset verification.');
  // Provider timestamps sometimes omit milliseconds. For the receipt, accept
  // ISO UTC with zero to three fractional digits, but reject normalized bad dates.
  date(identity.builtAt, 'build time');
  if (typeof receipt.deployedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(receipt.deployedAt)) fail('invalid provider deployment time.');
  const deploymentTime = new Date(receipt.deployedAt);
  if (!Number.isFinite(deploymentTime.getTime()) || deploymentTime.toISOString().slice(0, 19) !== receipt.deployedAt.slice(0, 19)) fail('invalid provider deployment time.');
  const time = date(issuedAt, 'staging issuance time');
  if (time < deploymentTime.getTime() || deploymentTime.getTime() < date(identity.builtAt, 'build time')) fail('staging issuance precedes deployment or build.');
  const payload = { kind: STAGING_KIND, repository: REPOSITORY, project: PROJECT, environment: 'staging',
    sourceRevision: identity.sourceRevision, sourceTree, version: identity.version, configHash: identity.configHash,
    buildHash: identity.buildHash, assetManifestSha256: identity.assetManifestSha256, releaseRecordSha256, artifactTreeSha256, gateReceiptSha256, hostedEvidenceSha256,
    stagingTag: identity.stagingTag, stagingDeploymentId: receipt.deploymentId, stagingUrl: receipt.url,
    stagingReceiptSha256: hash(canonicalJson(receipt)), issuedAt };
  validateStaging(payload);
  return payload;
}

export function verifyStagingProvenance({ envelope, publicKey, identity, receipt, sourceTree, releaseRecordSha256, artifactTreeSha256, gateReceiptSha256, hostedEvidenceSha256, now = Date.now() }) {
  verifyEnvelope(envelope, publicKey);
  validateStaging(envelope.payload);
  const expected = makeStagingPayload({ identity, receipt, sourceTree, releaseRecordSha256, artifactTreeSha256, gateReceiptSha256, hostedEvidenceSha256, issuedAt: envelope.payload.issuedAt });
  if (canonicalJson(expected) !== canonicalJson(envelope.payload)) fail('staging provenance does not match the exact candidate.');
  if (date(expected.issuedAt, 'staging issuance time') > clock(now)) fail('staging provenance is from the future.');
  return localEnvelopeDigest(envelope);
}

export function makeApprovalPayload({ provenance, mainRevision, mainTree, previousProductionDeploymentId, nonce, issuedAt, expiresAt }) {
  validateEnvelope(provenance);
  validateStaging(provenance.payload);
  if (date(issuedAt, 'approval issuance time') < date(provenance.payload.issuedAt, 'staging issuance time')) fail('approval predates the staging provenance.');
  const payload = { kind: APPROVAL_KIND, repository: REPOSITORY, project: PROJECT, environment: 'production', decision: 'approved',
    provenanceSha256: localEnvelopeDigest(provenance), sourceRevision: provenance.payload.sourceRevision, sourceTree: provenance.payload.sourceTree,
    mainRevision, mainTree, previousProductionDeploymentId, nonce, issuedAt, expiresAt };
  validateApproval(payload);
  return payload;
}

// Verification and replay reservation are distinct. Host service must never
// promote using inspection alone. A protected atomic nonce store, not a file in
// the mutable candidate checkout, is required. A reserved-but-uncertain upload
// must be reconciled with the provider; publication resume cannot re-upload.
export function inspectProductionApproval({ provenance, approval, provenancePublicKey, approvalPublicKey, identity,
  receipt, sourceTree, releaseRecordSha256, artifactTreeSha256, gateReceiptSha256, hostedEvidenceSha256, mainRevision, mainTree, previousProductionDeploymentId, now = Date.now() }) {
  if (keyId(publicKeyOf(provenancePublicKey)) === keyId(publicKeyOf(approvalPublicKey))) fail('staging and Founder approval require distinct pinned keys.');
  const provenanceSha256 = verifyStagingProvenance({ envelope: provenance, publicKey: provenancePublicKey, identity, receipt, sourceTree, releaseRecordSha256, artifactTreeSha256, gateReceiptSha256, hostedEvidenceSha256, now });
  verifyEnvelope(approval, approvalPublicKey);
  validateApproval(approval.payload);
  const expected = makeApprovalPayload({ provenance, mainRevision, mainTree, previousProductionDeploymentId,
    nonce: approval.payload.nonce, issuedAt: approval.payload.issuedAt, expiresAt: approval.payload.expiresAt });
  if (canonicalJson(expected) !== canonicalJson(approval.payload)) fail('Founder approval does not match the current reviewed main, deployment and provenance.');
  if (date(expected.issuedAt, 'approval issuance time') > clock(now) || date(expected.expiresAt, 'approval expiry') <= now) fail('Founder approval is expired or not yet effective.');
  return { nonce: expected.nonce, approvalSha256: localEnvelopeDigest(approval), provenanceSha256 };
}

export function verifyProductionApproval({ consumeNonce, ...input }) {
  const verified = inspectProductionApproval(input);
  if (typeof consumeNonce !== 'function') fail('protected atomic approval reservation is required.');
  let reserved;
  try { reserved = consumeNonce(Object.freeze({ ...verified })); } catch { fail('protected approval reservation failed.'); }
  if (reserved !== true) fail('approval nonce already consumed or reservation not confirmed.');
  return verified;
}

// Resume is only for publishing an already-uploaded and verified production
// deployment. The caller must read back that active provider deployment and
// serve-byte identity, and pass its ID plus a protected ledger resolver here.
// Current main and prior provider identity may have advanced since upload;
// input mainRevision/mainTree/previousProductionDeploymentId in this call must
// be the trusted reserved snapshots, not a mutable artifact receipt.
export function verifyResumeApproval({ productionDeploymentId, readConsumedNonce, now = Date.now(), ...input }) {
  stringMatch(productionDeploymentId, UUID, 'resumed production deployment ID');
  validateEnvelope(input.approval);
  validateApproval(input.approval.payload);
  if (typeof readConsumedNonce !== 'function') fail('protected consumed-approval ledger is required for resume.');
  let reserved;
  try { reserved = readConsumedNonce(input.approval.payload.nonce); } catch { fail('protected consumed-approval ledger read failed.'); }
  exact(reserved, ['nonce', 'approvalSha256', 'provenanceSha256', 'reservedAt', 'productionDeploymentId'], 'consumed approval ledger entry');
  const reservedAt = clock(reserved.reservedAt);
  if (reservedAt > clock(now)) fail('approval reservation is from the future.');
  const verified = inspectProductionApproval({ ...input, now: reservedAt });
  if (Object.keys(verified).some(name => reserved[name] !== verified[name]) ||
      reserved.productionDeploymentId !== productionDeploymentId || productionDeploymentId === input.previousProductionDeploymentId ||
      productionDeploymentId === input.provenance.payload.stagingDeploymentId) {
    fail('resume does not match the protected consumed approval and active production deployment.');
  }
  return verified;
}

// Public verification deliberately requires the independently pinned key and
// exact downloaded record bytes; it cannot load any key from the release.
// This proves the publisher's signed staging identity and the two released
// records, not every hosted asset, private evidence receipt, owner approval or
// production deployment. Those still require separate retained evidence.
export function verifyPublishedLocalProvenance({ envelopeBytes, publicKey, releaseRecordBytes,
  assetManifestBytes, now = Date.now() }) {
  const envelope = parseLocalEnvelope(envelopeBytes);
  verifyEnvelope(envelope, publicKey);
  const payload = envelope.payload;
  validateStaging(payload);
  if (date(payload.issuedAt, 'staging issuance time') > clock(now)) fail('staging provenance is from the future.');
  for (const [bytes, expected, label] of [[releaseRecordBytes, payload.releaseRecordSha256, 'release record'],
    [assetManifestBytes, payload.assetManifestSha256, 'asset manifest']]) {
    if (!Buffer.isBuffer(bytes) || bytes.length > 4 * 1024 * 1024 || hash(bytes) !== expected) fail(`published ${label} bytes differ from the signed digest.`);
  }
  function decode(bytes, label) {
    let source, parsed;
    try {
      source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      parsed = JSON.parse(source);
    } catch { fail(`invalid published ${label} JSON.`); }
    // Adapter-emitted records are JSON.stringify(value, null, 2) + newline.
    // Accept compact JSON.stringify too, but no duplicate keys, normalized
    // values, alternate escaped spellings or other ambiguous record encoding.
    record(parsed);
    const compact = JSON.stringify(parsed), pretty = JSON.stringify(parsed, null, 2);
    if (![compact, `${compact}\n`, pretty, `${pretty}\n`].includes(source)) fail(`published ${label} JSON is not an unambiguous generated record.`);
    return parsed;
  }
  const release = decode(releaseRecordBytes, 'release record');
  exact(release, IDENTITY_FIELDS, 'published release record');
  for (const name of ['sourceRevision', 'version', 'configHash', 'buildHash', 'assetManifestSha256', 'stagingTag']) {
    if (release[name] !== payload[name]) fail('published release identity does not match signed staging provenance.');
  }
  if (date(release.builtAt, 'published build time') > date(payload.issuedAt, 'staging issuance time')) fail('published build time is later than the staging provenance.');
  const manifest = decode(assetManifestBytes, 'asset manifest');
  exact(manifest, ['sourceRevision', 'version', 'files'], 'published asset manifest');
  if (manifest.sourceRevision !== payload.sourceRevision || manifest.version !== payload.version) fail('published asset manifest identity does not match signed staging provenance.');
  const files = record(manifest.files);
  const paths = Object.keys(files);
  if (!paths.length || paths.some(path => !/^\/tools\/[\w./-]*$/.test(path) ||
      path.split('/').slice(2).some(part => part === '.' || part === '..' || !part && path !== '/tools/') ||
      typeof files[path] !== 'string' || !SHA256.test(files[path]))) fail('invalid published asset manifest entries.');
  return { status: 'PASS', scope: 'signed-published-records-only', signerKeyId: envelope.signerKeyId,
    provenanceSha256: localEnvelopeDigest(envelope), sourceRevision: payload.sourceRevision, sourceTree: payload.sourceTree,
    version: payload.version, stagingDeploymentId: payload.stagingDeploymentId, stagingUrl: payload.stagingUrl,
    releaseRecordSha256: payload.releaseRecordSha256, assetManifestSha256: payload.assetManifestSha256,
    artifactTreeSha256: payload.artifactTreeSha256, listedAssetCount: paths.length };
}
