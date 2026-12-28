import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cpSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, framedArtifactSha256, parseLocalEnvelope, makeStagingPayload, signLocalEnvelope, localEnvelopeDigest,
  verifyStagingProvenance, makeApprovalPayload, inspectProductionApproval, verifyProductionApproval,
  verifyResumeApproval, verifyPublishedLocalProvenance } from './deploy-local-provenance.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const sha1 = ch => ch.repeat(40);
const sha256 = ch => ch.repeat(64);
const sourceRevision = sha1('a');
const sourceTree = sha1('b');
const currentMain = sha1('c'); // squash merge is allowed only for an identical tree
const previousProductionDeploymentId = '024e9694-7f32-452a-a148-1a7790c8e444';
const stageId = 'a71ab2f8-b2cb-4fbf-b4c2-124a9160dd3e';
const productionDeploymentId = '1a5a09d6-a360-42d9-aa78-f1dd8f46b576';
const issuedAt = '2026-12-28T00:03:00.000Z';
const approvalIssuedAt = '2026-12-28T00:04:00.000Z';
const expiresAt = '2026-12-28T02:04:00.000Z';
const now = Date.parse('2026-12-28T00:05:00.000Z');
const stageKey = generateKeyPairSync('ed25519');
const ownerKey = generateKeyPairSync('ed25519');
const attackerKey = generateKeyPairSync('ed25519');
const deepCopy = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const identity = { sourceRevision, version: '0.1.28', buildHash: sha256('1'), configHash: sha256('2'),
    assetManifestSha256: sha256('3'), stagingTag: 'deploy/staging/research/local-release/v0.1.28-aaaaaaa', builtAt: '2026-12-28T00:00:00.000Z' };
  const receipt = { ...identity, project: 'innosage-tools', environment: 'staging', providerEnvironment: 'preview',
    branch: 'staging', deploymentId: stageId, url: `https://${stageId.slice(0, 8)}.innosage-tools.pages.dev`,
    deployedAt: '2026-12-28T00:01:00.111111Z', tag: identity.stagingTag, verified: true, checks: { releaseIdentity: 'PASS',
      routes: 16, assets: 82, assetManifestSha256: identity.assetManifestSha256 }, previousProductionDeploymentId };
  const evidence = { identity, receipt, sourceTree, releaseRecordSha256: hash(JSON.stringify(identity)),
    artifactTreeSha256: sha256('7'), gateReceiptSha256: sha256('4'), hostedEvidenceSha256: sha256('5') };
  const payload = makeStagingPayload({ ...evidence, issuedAt });
  const provenance = signLocalEnvelope(payload, stageKey.privateKey);
  const approval = signLocalEnvelope(makeApprovalPayload({ provenance, mainRevision: currentMain, mainTree: sourceTree,
    previousProductionDeploymentId, nonce: sha256('6'), issuedAt: approvalIssuedAt, expiresAt }), ownerKey.privateKey);
  return { ...evidence, provenance, approval, provenancePublicKey: stageKey.publicKey, approvalPublicKey: ownerKey.publicKey,
    mainRevision: currentMain, mainTree: sourceTree, previousProductionDeploymentId, now };
}

function stageArgs(f) { return { ...f, envelope: f.provenance, publicKey: stageKey.publicKey }; }
function reapproval(f, change = {}, signer = ownerKey.privateKey) {
  return signLocalEnvelope(makeApprovalPayload({ provenance: f.provenance, mainRevision: f.mainRevision, mainTree: f.mainTree,
    previousProductionDeploymentId: f.previousProductionDeploymentId, nonce: sha256('6'), issuedAt: approvalIssuedAt, expiresAt, ...change }), signer);
}

test('strict canonical JSON encoding is insensitive to insertion order, rejects coercion and non-JSON values', () => {
  assert.equal(canonicalJson({ z: [1, 'text'], a: { b: true, a: null } }), '{"a":{"a":null,"b":true},"z":[1,"text"]}');
  assert.equal(canonicalJson({ b: 2, a: 1 }), canonicalJson({ a: 1, b: 2 }));
  const accessor = { get leak() { throw Error('must not execute'); } };
  const hidden = Object.defineProperty({}, 'x', { value: 'hidden' });
  const arrayExtra = Object.assign([1], { extra: true });
  const sparse = []; sparse[1] = 2;
  const symbol = { [Symbol('x')]: 1 };
  const cycle = {}; cycle.self = cycle;
  for (const value of [undefined, NaN, Infinity, -0, 0.5, 1n, new Date(), new Map(), accessor, hidden,
    arrayExtra, sparse, symbol, Object.create({ private: true }), cycle, 'x'.repeat(65_537)]) {
    assert.throws(() => canonicalJson(value), /Local provenance:/);
  }
});

test('on-disk envelopes must be exact canonical UTF-8 JSON; duplicate keys and alternate spellings rejected', () => {
  const { provenance } = fixture();
  const canonical = canonicalJson(provenance);
  assert.deepEqual(parseLocalEnvelope(canonical), provenance);
  assert.deepEqual(parseLocalEnvelope(Buffer.from(`${canonical}\n`)), provenance);
  for (const input of [JSON.stringify(provenance, null, 2), ` ${canonical}`, `${canonical}\n\n`, `\uFEFF${canonical}`,
    canonical.replace('"payload":', '"payload":{},"payload":'), canonical.replace('"kind":', '"kind":"ignored","kind":'),
    Buffer.from([0xff]), Buffer.alloc(65_538), 'null', '{}']) {
    assert.throws(() => parseLocalEnvelope(input), /Local provenance:/);
  }
});

test('valid exact staging and independently signed Founder authorization pass; source tree may equal squash main tree', () => {
  const f = fixture();
  assert.equal(verifyStagingProvenance(stageArgs(f)), localEnvelopeDigest(f.provenance));
  const expected = { nonce: sha256('6'), approvalSha256: localEnvelopeDigest(f.approval), provenanceSha256: localEnvelopeDigest(f.provenance) };
  assert.deepEqual(inspectProductionApproval(f), expected);
  let reserved;
  assert.deepEqual(verifyProductionApproval({ ...f, consumeNonce: value => { reserved = value; return true; } }), expected);
  assert.deepEqual(reserved, expected);
  assert(Object.isFrozen(reserved));
  assert.notEqual(f.mainRevision, f.identity.sourceRevision);
  // Pinned SPKI PEM is also supported, without accepting a private key.
  assert.deepEqual(inspectProductionApproval({ ...f, provenancePublicKey: stageKey.publicKey.export({ format: 'pem', type: 'spki' }),
    approvalPublicKey: ownerKey.publicKey.export({ format: 'pem', type: 'spki' }) }), expected);
});

test('framed artifact digest distinguishes old path-NUL ambiguities, every file and directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'tools-framed-artifact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'first'), second = join(root, 'second'), clone = join(root, 'clone');
  mkdirSync(first); mkdirSync(second);
  writeFileSync(join(first, 'a'), 'x\0b\0y');
  writeFileSync(join(second, 'a'), 'x'); writeFileSync(join(second, 'b'), 'y');
  // The historical tree formula frames only by NUL, so both byte streams
  // were identical despite the changed artifact contents and file set.
  assert.equal(hash('a\0' + 'x\0b\0y' + '\0'), hash('a\0x\0' + 'b\0y\0'));
  assert.notEqual(framedArtifactSha256(first), framedArtifactSha256(second));
  cpSync(second, clone, { recursive: true });
  const expected = framedArtifactSha256(second);
  assert.equal(framedArtifactSha256(clone), expected);
  writeFileSync(join(clone, 'release.json'), '{}');
  assert.notEqual(framedArtifactSha256(clone), expected);
  const before = framedArtifactSha256(clone);
  writeFileSync(join(clone, 'release.json'), '{ }');
  assert.notEqual(framedArtifactSha256(clone), before);
  rmSync(join(clone, 'release.json'));
  mkdirSync(join(clone, 'empty'));
  assert.notEqual(framedArtifactSha256(clone), expected);
});

test('framed artifact digest rejects linked files/directories, aliased hardlinks and malformed names', t => {
  const root = mkdtempSync(join(tmpdir(), 'tools-framed-unsafe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifact = join(root, 'artifact'); mkdirSync(artifact);
  const external = join(root, 'external'); writeFileSync(external, 'only synthetic bytes');
  const bad = join(artifact, 'bad');
  symlinkSync(external, bad);
  assert.throws(() => framedArtifactSha256(artifact), /unaliased/);
  rmSync(bad); linkSync(external, bad);
  assert.throws(() => framedArtifactSha256(artifact), /unaliased/);
  rmSync(bad); symlinkSync(root, bad);
  assert.throws(() => framedArtifactSha256(artifact), /unaliased/);
  assert.throws(() => framedArtifactSha256(bad), /not a regular directory/);
  rmSync(bad); writeFileSync(join(artifact, 'back\\slash'), 'synthetic');
  assert.throws(() => framedArtifactSha256(artifact), /invalid artifact entry name/);
});

test('all exact candidate fields and evidence digests are bound, including raw release.json hash', () => {
  for (const change of [{ sourceTree: sha1('d') }, { releaseRecordSha256: sha256('d') }, { gateReceiptSha256: sha256('d') }, { artifactTreeSha256: sha256('d') },
    { hostedEvidenceSha256: sha256('d') }]) {
    const f = fixture();
    assert.throws(() => verifyStagingProvenance({ ...stageArgs(f), ...change }), /exact candidate/);
  }
  for (const field of ['sourceRevision', 'version', 'configHash', 'buildHash', 'assetManifestSha256', 'stagingTag', 'builtAt']) {
    const f = fixture();
    // Even a coordinated rewrite of retained identity + receipt can't match the signature.
    const value = { sourceRevision: sha1('d'), version: '0.1.29', configHash: sha256('d'), buildHash: sha256('d'),
      assetManifestSha256: sha256('d'), stagingTag: 'deploy/staging/another/v0.1.28-aaaaaaa', builtAt: '2026-12-27T00:00:00.000Z' }[field];
    f.identity[field] = value; f.receipt[field] = value;
    f.receipt.tag = f.identity.stagingTag;
    f.receipt.checks.assetManifestSha256 = f.identity.assetManifestSha256;
    assert.throws(() => verifyStagingProvenance(stageArgs(f)), /Local provenance:/, field);
  }
});

test('staging receipt metadata cannot be exchanged for another immutable preview or changed evidence', () => {
  for (const mutate of [r => { r.deploymentId = 'f'.repeat(8) + '-b2cb-4fbf-b4c2-124a9160dd3e'; r.url = 'https://ffffffff.innosage-tools.pages.dev'; },
    r => { r.deployedAt = '2026-12-28T00:01:01Z'; }, r => { r.checks.routes++; }, r => { r.checks.assets++; },
    r => { r.previousProductionDeploymentId = productionDeploymentId; }]) {
    const f = fixture(); mutate(f.receipt);
    assert.throws(() => verifyStagingProvenance(stageArgs(f)), /exact candidate/);
  }
});

test('unverified/wrong-scope staging receipts and malformed URLs fail before signing', () => {
  for (const change of [{ project: 'other' }, { environment: 'production' }, { providerEnvironment: 'production' },
    { branch: 'main' }, { verified: false }, { tag: 'wrong' }, { url: 'https://staging.innosage-tools.pages.dev' },
    { url: 'https://a71ab2f8.innosage-tools.pages.dev/' }, { url: 'https://a71ab2f8.innosage-tools.pages.dev.evil.test' },
    { deploymentId: '????????' }, { previousProductionDeploymentId: stageId }, { deployedAt: '2026-12-28T00:00:00+01:00' },
    { deployedAt: '2026-02-31T00:01:00Z' }, { deployedAt: '2026-12-29T00:01:00Z' }, { extra: true }]) {
    const f = fixture();
    assert.throws(() => makeStagingPayload({ ...f, receipt: { ...f.receipt, ...change }, issuedAt }), /Local provenance:/);
  }
  for (const change of [{ releaseIdentity: 'FAIL' }, { assets: 0 }, { routes: 0 }, { assets: 3.5 }, { assetManifestSha256: sha256('d') }, { extra: true }]) {
    const f = fixture();
    assert.throws(() => makeStagingPayload({ ...f, receipt: { ...f.receipt, checks: { ...f.receipt.checks, ...change } }, issuedAt }), /Local provenance:/);
  }
});

test('tampering with signed claims, signatures, or role keys is refused', () => {
  const f = fixture();
  for (const change of [p => { p.buildHash = sha256('f'); }, p => { p.repository = 'evil/tools'; },
    p => { p.kind = 'other'; }, p => { p.issuedAt = '2026-12-27T00:00:00.000Z'; }, p => { p.extra = true; }]) {
    const provenance = deepCopy(f.provenance); change(provenance.payload);
    assert.throws(() => verifyStagingProvenance({ ...stageArgs(f), envelope: provenance }), /Local provenance:/);
  }
  for (const envelope of [{ ...f.provenance, signerKeyId: sha256('f') }, { ...f.provenance, signature: 'A'.repeat(86) },
    { ...f.provenance, signature: `${f.provenance.signature}=` }, { ...f.provenance, publicKey: 'injected' }]) {
    assert.throws(() => verifyStagingProvenance({ ...stageArgs(f), envelope }), /Local provenance:/);
  }
  assert.throws(() => verifyStagingProvenance({ ...stageArgs(f), publicKey: attackerKey.publicKey }), /pinned signer/);
  assert.throws(() => verifyStagingProvenance({ ...stageArgs(f), publicKey: stageKey.privateKey }), /must be public/);
  assert.throws(() => verifyStagingProvenance({ ...stageArgs(f), publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey }), /must be Ed25519/);
  assert.throws(() => inspectProductionApproval({ ...f, approval: reapproval(f, {}, attackerKey.privateKey) }), /pinned signer/);
  assert.throws(() => inspectProductionApproval({ ...f, approvalPublicKey: stageKey.publicKey }), /distinct pinned keys/);
  assert.throws(() => inspectProductionApproval({ ...f, approval: reapproval(f, {}, stageKey.privateKey) }), /pinned signer/);
  assert.throws(() => signLocalEnvelope(f.provenance.payload, stageKey.publicKey), /signing key must be Ed25519/);
});

test('Founder approval binds exact signed provenance, current reviewed main and live previous deployment', () => {
  const f = fixture();
  for (const change of [{ mainRevision: sha1('d') }, { mainTree: sha1('d') }, { previousProductionDeploymentId: productionDeploymentId }]) {
    assert.throws(() => inspectProductionApproval({ ...f, ...change }), /Local provenance:/);
  }
  const newer = signLocalEnvelope({ ...f.provenance.payload, issuedAt: '2026-12-28T00:03:01.000Z' }, stageKey.privateKey);
  assert.notEqual(localEnvelopeDigest(newer), localEnvelopeDigest(f.provenance));
  assert.throws(() => inspectProductionApproval({ ...f, provenance: newer }), /does not match/);
  const approval = deepCopy(f.approval); approval.payload.decision = 'pending';
  assert.throws(() => inspectProductionApproval({ ...f, approval }), /wrong Founder/);
});

test('approval lifetime must be bounded, after provenance, and effective at trusted verification clock', () => {
  const f = fixture();
  for (const change of [{ issuedAt: '2026-12-28T00:02:00.000Z' }, { expiresAt: approvalIssuedAt },
    { expiresAt: '2026-12-29T00:04:00.001Z' }, { expiresAt: '2026-12-29T00:04:00Z' }, { nonce: '../injected' }]) {
    assert.throws(() => reapproval(f, change), /Local provenance:/);
  }
  for (const time of [Date.parse(expiresAt), Date.parse(expiresAt) + 1, Date.parse(issuedAt) - 1, Date.parse(approvalIssuedAt) - 1, NaN]) {
    assert.throws(() => inspectProductionApproval({ ...f, now: time }), /Local provenance:/);
  }
});

test('promotion must reserve once in protected store; replay and unacknowledged reservation fail closed', () => {
  const f = fixture(); const consumed = new Set();
  const consumeNonce = ({ nonce }) => {
    if (consumed.has(nonce)) return false;
    consumed.add(nonce); return true;
  };
  verifyProductionApproval({ ...f, consumeNonce });
  assert.throws(() => verifyProductionApproval({ ...f, consumeNonce }), /already consumed/);
  assert.throws(() => verifyProductionApproval(f), /atomic approval reservation/);
  for (const callback of [() => undefined, () => 1, () => Promise.resolve(true)]) {
    assert.throws(() => verifyProductionApproval({ ...f, consumeNonce: callback }), /reservation not confirmed/);
  }
  assert.throws(() => verifyProductionApproval({ ...f, consumeNonce: () => { throw Error('SYNTHETIC_PRIVATE_ERROR'); } }),
    error => /reservation failed/.test(error.message) && !error.message.includes('SYNTHETIC_PRIVATE_ERROR'));
  let called = false;
  assert.throws(() => verifyProductionApproval({ ...f, mainRevision: sha1('f'), consumeNonce: () => { called = true; return true; } }));
  assert.equal(called, false);
});

test('expired approval is resumable only for the exact protected already-uploaded active deployment', () => {
  const f = fixture(); const reserved = { ...inspectProductionApproval(f), reservedAt: now, productionDeploymentId };
  const lookup = nonce => nonce === reserved.nonce ? reserved : null;
  const resume = { ...f, productionDeploymentId, readConsumedNonce: lookup, now: Date.parse(expiresAt) + 1 };
  assert.throws(() => inspectProductionApproval({ ...f, now: resume.now }), /expired/);
  assert.deepEqual(verifyResumeApproval(resume), inspectProductionApproval(f));
  for (const change of [{ approvalSha256: sha256('f') }, { provenanceSha256: sha256('f') }, { nonce: sha256('f') },
    { reservedAt: Date.parse(expiresAt) }, { reservedAt: Date.parse(approvalIssuedAt) - 1 },
    { reservedAt: resume.now + 1 }, { productionDeploymentId: previousProductionDeploymentId }, { productionDeploymentId: stageId }, { extra: true }]) {
    assert.throws(() => verifyResumeApproval({ ...resume, readConsumedNonce: () => ({ ...reserved, ...change }) }), /Local provenance:/);
  }
  assert.throws(() => verifyResumeApproval({ ...resume, productionDeploymentId: previousProductionDeploymentId }), /Local provenance:/);
  assert.throws(() => verifyResumeApproval({ ...resume, readConsumedNonce: () => null }), /Local provenance:/);
  assert.throws(() => verifyResumeApproval({ ...resume, readConsumedNonce: undefined }), /protected consumed-approval ledger/);
});


function publishedFixture() {
  const f = fixture();
  const manifest = { sourceRevision, version: f.identity.version, files: { '/tools/': sha256('1'), '/tools/_next/static/a.js': sha256('2') } };
  const assetManifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  f.identity.assetManifestSha256 = hash(assetManifestBytes);
  f.receipt.assetManifestSha256 = f.identity.assetManifestSha256;
  f.receipt.checks.assetManifestSha256 = f.identity.assetManifestSha256;
  const releaseRecordBytes = Buffer.from(JSON.stringify(f.identity, null, 2) + '\n');
  f.releaseRecordSha256 = hash(releaseRecordBytes);
  const provenance = signLocalEnvelope(makeStagingPayload({ ...f, issuedAt }), stageKey.privateKey);
  return { provenance, envelopeBytes: Buffer.from(canonicalJson(provenance) + '\n'), releaseRecordBytes, assetManifestBytes,
    publicKey: stageKey.publicKey, now };
}

test('public verifier authenticates exact signed released records with externally pinned signer and explicitly limited scope', () => {
  const f = publishedFixture();
  const result = verifyPublishedLocalProvenance(f);
  assert.equal(result.scope, 'signed-published-records-only');
  assert.equal(result.status, 'PASS');
  assert.equal(result.sourceRevision, sourceRevision);
  assert.equal(result.sourceTree, sourceTree);
  assert.equal(result.provenanceSha256, localEnvelopeDigest(f.provenance));
  assert.equal(result.listedAssetCount, 2);
  assert.equal(result.artifactTreeSha256, f.provenance.payload.artifactTreeSha256);
  for (const change of [{ publicKey: attackerKey.publicKey }, { publicKey: stageKey.privateKey },
    { now: Date.parse(issuedAt) - 1 }, { envelopeBytes: Buffer.from(JSON.stringify(f.provenance, null, 2)) },
    { releaseRecordBytes: Buffer.concat([f.releaseRecordBytes, Buffer.from(' ')]) },
    { assetManifestBytes: Buffer.concat([f.assetManifestBytes, Buffer.from(' ')]) }]) {
    assert.throws(() => verifyPublishedLocalProvenance({ ...f, ...change }), /Local provenance:/);
  }
});

test('public verifier refuses inconsistent, malformed or ambiguous records even if raw digest was signed', () => {
  const f = publishedFixture();
  const resign = ({ releaseRecordBytes = f.releaseRecordBytes, assetManifestBytes = f.assetManifestBytes, sourceRevision = f.provenance.payload.sourceRevision }) => {
    const provenance = signLocalEnvelope({ ...f.provenance.payload, sourceRevision,
      assetManifestSha256: hash(assetManifestBytes), releaseRecordSha256: hash(releaseRecordBytes) }, stageKey.privateKey);
    return { ...f, provenance, envelopeBytes: Buffer.from(canonicalJson(provenance)), releaseRecordBytes, assetManifestBytes };
  };
  const originalRelease = JSON.parse(f.releaseRecordBytes), originalManifest = JSON.parse(f.assetManifestBytes);
  const bytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  assert.throws(() => verifyPublishedLocalProvenance(resign({ releaseRecordBytes: bytes({ ...originalRelease, version: '0.1.29' }) })), /release identity/);
  assert.throws(() => verifyPublishedLocalProvenance(resign({ releaseRecordBytes: bytes({ ...originalRelease, extra: 'unknown' }) })), /record schema/);
  assert.throws(() => verifyPublishedLocalProvenance(resign({ releaseRecordBytes: Buffer.from('not JSON') })), /record JSON/);
  assert.throws(() => verifyPublishedLocalProvenance(resign({ releaseRecordBytes: Buffer.from(f.releaseRecordBytes.toString().replace('"version":', '"version":"ignored","version":')) })), /unambiguous/);
  for (const manifest of [{ ...originalManifest, version: '0.1.29' }, { ...originalManifest, sourceRevision: sha1('d') },
    { ...originalManifest, files: { '/tools/../unsafe': sha256('1') } }, { ...originalManifest, files: { '/tools/a': 'not-hash' } },
    { ...originalManifest, files: {} }, { ...originalManifest, extra: true }]) {
    const assetManifestBytes = bytes(manifest);
    const releaseRecordBytes = bytes({ ...originalRelease, assetManifestSha256: hash(assetManifestBytes) });
    assert.throws(() => verifyPublishedLocalProvenance(resign({ assetManifestBytes, releaseRecordBytes })), /Local provenance:/);
  }
});

test('offline public CLI produces limited PASS or nonzero on wrong pinned key and record drift', t => {
  const root = mkdtempSync(join(tmpdir(), 'tools-public-provenance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const f = publishedFixture();
  // Public CLI intentionally has no caller-supplied clock. Use a historical
  // synthetic signature so the positive assertion runs on every test host.
  const earlyRelease = { ...JSON.parse(f.releaseRecordBytes), builtAt: '2020-01-01T00:00:00.000Z' };
  f.releaseRecordBytes = Buffer.from(JSON.stringify(earlyRelease, null, 2) + '\n');
  f.provenance = signLocalEnvelope({ ...f.provenance.payload, issuedAt: '2020-01-01T00:05:00.000Z',
    releaseRecordSha256: hash(f.releaseRecordBytes) }, stageKey.privateKey);
  f.envelopeBytes = Buffer.from(canonicalJson(f.provenance) + '\n');
  const paths = ['pinned.pem', 'provenance.json', 'release.json', 'release-assets.json'].map(name => join(root, name));
  writeFileSync(paths[0], stageKey.publicKey.export({ format: 'pem', type: 'spki' }));
  writeFileSync(paths[1], f.envelopeBytes); writeFileSync(paths[2], f.releaseRecordBytes); writeFileSync(paths[3], f.assetManifestBytes);
  const cli = fileURLToPath(new URL('./deploy-local-verify.mjs', import.meta.url));
  const invoke = () => spawnSync(process.execPath, [cli, ...paths], { encoding: 'utf8' });
  const pass = invoke(); assert.equal(pass.status, 0, pass.stderr);
  assert.equal(JSON.parse(pass.stdout).scope, 'signed-published-records-only');
  assert.match(pass.stderr, /require additional retained evidence/);
  writeFileSync(paths[0], attackerKey.publicKey.export({ format: 'pem', type: 'spki' }));
  const wrong = invoke(); assert.equal(wrong.status, 1); assert.match(wrong.stderr, /pinned signer/); assert.equal(wrong.stdout, '');
  writeFileSync(paths[0], stageKey.publicKey.export({ format: 'pem', type: 'spki' }));
  writeFileSync(paths[2], Buffer.concat([f.releaseRecordBytes, Buffer.from(' ')]));
  const drift = invoke(); assert.equal(drift.status, 1); assert.equal(drift.stdout, '');
});
