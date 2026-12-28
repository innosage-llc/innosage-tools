// Service-side release policy. All startup hooks, sealed checkout, role keys and
// evidence are owned by a separately authorized release service. Not a CLI and
// deliberately no flag/env that enables the local signature path in an agent shell.
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { assertPromotion, assertProviderTarget, configHash, selectDeployment, TARGETS, treeHash } from './deploy-pages.mjs';
import { canonicalJson, framedArtifactSha256, inspectProductionApproval, localEnvelopeDigest, makeStagingPayload, parseLocalEnvelope,
  verifyProductionApproval, verifyResumeApproval, verifyStagingProvenance } from './deploy-local-provenance.mjs';
import { sha256 } from './tools-export.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_RECEIPT = 1024 * 1024;
const PROJECT = 'innosage-tools';
function reject(message) { throw new Error(`Local release policy: ${message}`); }
function exact(value, keys) {
  return value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function readRecord(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_RECEIPT) reject('invalid retained receipt file.');
  const bytes = readFileSync(path);
  let value;
  try { value = JSON.parse(bytes); } catch { reject('invalid retained JSON receipt.'); }
  // Evidence is required to be canonical (duplicate or alternate encoding is not
  // allowed), except legacy adapter release/staging JSON, whose exact bytes or
  // canonical semantic digest are bound by the signature.
  return { bytes, value };
}
function readCanonical(path) {
  const data = readRecord(path);
  const canonical = canonicalJson(data.value);
  if (data.bytes.toString('utf8') !== canonical && data.bytes.toString('utf8') !== canonical + '\n') reject('evidence must be canonical.');
  return data;
}
function writeOnce(path, value) {
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try { writeFileSync(fd, canonicalJson(value)); fsyncSync(fd); } finally { closeSync(fd); }
  const parent = openSync(dirname(path), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
  return true;
}

// Requires an existing private directory, created by the approved service
// owner (not this module). O_EXCL prevents replay across concurrent processes.
// A reserved nonce without a completed provider record is never auto-retried.
export function createNonceLedger(directory, { now = Date.now, uid = process.getuid?.() } = {}) {
  if (!isAbsolute(directory) || realpathSync(directory) !== directory) reject('ledger must be an existing canonical protected directory.');
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) reject('ledger must be private and owned by the service UID.');
  const pendingPath = join(directory, 'pending-production.json');
  const path = (nonce, suffix) => {
    if (!HASH.test(nonce || '')) reject('invalid approval nonce.');
    return join(directory, nonce + suffix);
  };
  const read = (nonce, suffix) => {
    const name = path(nonce, suffix);
    if (!existsSync(name)) return null;
    const info = lstatSync(name);
    if (info.uid !== uid || (info.mode & 0o077) || info.nlink !== 1) reject('ledger receipt is not service-private.');
    return readCanonical(name).value;
  };
  return Object.freeze({
    reserve(verified, reservedAt = now()) {
      if (!exact(verified, ['nonce','approvalSha256','provenanceSha256']) || !HASH.test(verified.approvalSha256 || '') || !HASH.test(verified.provenanceSha256 || '') || !Number.isSafeInteger(reservedAt)) reject('invalid verified approval reservation.');
      const entry={...verified,reservedAt};
      if (existsSync(path(verified.nonce,'.reserved.json')) || !writeOnce(pendingPath,entry)) return false;
      // If the second journal write fails, retain the global pending marker and
      // block every new production attempt until protected reconciliation.
      if (!writeOnce(path(verified.nonce, '.reserved.json'),entry)) reject('approval reservation state is uncertain.');
      return true;
    },
    has(nonce) { return existsSync(pendingPath) || existsSync(path(nonce, '.reserved.json')); },
    record(verified, productionDeploymentId) {
      const reserved = read(verified.nonce, '.reserved.json');
      if (!reserved || Object.keys(verified).some(k => reserved[k] !== verified[k]) || !UUID.test(productionDeploymentId || '')) reject('provider result has no matching protected reservation.');
      const completed = { ...reserved, productionDeploymentId };
      if (!writeOnce(path(verified.nonce, '.completed.json'), completed) && canonicalJson(read(verified.nonce, '.completed.json')) !== canonicalJson(completed)) reject('conflicting completed production deployment.');
      if (!existsSync(pendingPath) || canonicalJson(readCanonical(pendingPath).value)!==canonicalJson(reserved)) reject('protected pending production marker differs.');
      unlinkSync(pendingPath);
      const fd=openSync(directory,'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    },
    readConsumed(nonce) {
      const reserved = read(nonce, '.reserved.json');
      const completed = read(nonce, '.completed.json');
      if (!reserved || !completed || Object.keys(reserved).some(k => completed[k] !== reserved[k])) reject('reservation is absent or uncertain; reconcile provider before publication.');
      return completed;
    },
  });
}

function readCandidate(root, run, sourceRevision) {
  const git = args => run('git', args, true);
  if (!SHA.test(sourceRevision || '') || git(['status','--porcelain']) || git(['rev-parse','HEAD']) !== sourceRevision) reject('sealed clean checkout does not match requested source.');
  const sourceTree = git(['rev-parse','HEAD^{tree}']);
  if (!SHA.test(sourceTree)) reject('invalid Git source tree.');
  const folder = join(root, '.deploy/releases', sourceRevision);
  const artifact = join(folder, 'out');
  const record = readRecord(join(artifact, 'release.json'));
  const identity = record.value;
  const version = readRecord(join(root,'package.json')).value.version;
  if (identity.sourceRevision !== sourceRevision || identity.version !== version || identity.buildHash !== treeHash(artifact) ||
      identity.configHash !== configHash(root) || identity.assetManifestSha256 !== sha256(readFileSync(join(artifact,'release-assets.json')))) reject('sealed artifact, source, version or configuration changed.');
  const base = { root, folder, artifact, identity, sourceTree, releaseRecordSha256: sha256(record.bytes), artifactTreeSha256: framedArtifactSha256(artifact) };
  // Native gate and independent reviewer evidence is captured by the trusted
  // service (never synthesized by this module from a user-supplied PASS flag).
  const gate = readCanonical(join(folder,'local-gate-receipt.json'));
  const g = gate.value;
  if (!exact(g, ['kind','sourceRevision','sourceTree','configHash','buildHash','assetManifestSha256','artifactTreeSha256','nativeGate','independentReview','reportSha256']) ||
      g.kind !== 'innosage.tools.local-gate/v1' || g.sourceRevision !== sourceRevision || g.sourceTree !== sourceTree ||
      ['configHash','buildHash','assetManifestSha256'].some(k => g[k] !== identity[k]) || g.artifactTreeSha256 !== base.artifactTreeSha256 || g.nativeGate !== 'PASS' || g.independentReview !== 'PASS' || !HASH.test(g.reportSha256 || '')) reject('no exact native gate and independent review receipt.');
  return { ...base, gateReceiptSha256: sha256(gate.bytes) };
}
function stagedCandidate(data) {
  const { root, folder, identity } = data;
  const receipt = readRecord(join(folder,'staging-receipt.json')).value;
  assertPromotion(receipt, identity);
  const current = readRecord(join(root,'.deploy/latest-staging.json')).value;
  if (canonicalJson(receipt) !== canonicalJson(current)) reject('latest staging receipt does not identify the protected staged candidate.');
  const hosted = readCanonical(join(folder,'local-hosted-evidence.json'));
  const h = hosted.value;
  if (!exact(h,['kind','sourceRevision','sourceTree','deploymentId','assetManifestSha256','browserPrivacy','productAcceptance','reportSha256']) ||
      h.kind !== 'innosage.tools.local-hosted/v1' || h.sourceRevision !== identity.sourceRevision || h.sourceTree !== data.sourceTree ||
      h.deploymentId !== receipt.deploymentId || h.assetManifestSha256 !== identity.assetManifestSha256 || h.browserPrivacy !== 'PASS' || h.productAcceptance !== 'PASS' || !HASH.test(h.reportSha256 || '')) reject('no exact staged browser/functional acceptance evidence.');
  return { ...data, receipt, hostedEvidenceSha256: sha256(hosted.bytes) };
}
function loadSigned(data) {
  return { ...data, provenance: parseLocalEnvelope(readRecord(join(data.folder,'release-provenance.json')).bytes),
    approval: parseLocalEnvelope(readRecord(join(data.folder,'production-approval.json')).bytes) };
}
async function verifyHostedStaging(data, api, verify, request) {
  const { receipt, identity } = data;
  if (!UUID.test(receipt.deploymentId || '') || receipt.url !== `https://${receipt.deploymentId.slice(0,8)}.${PROJECT}.pages.dev`) reject('staging URL is not the immutable provider URL.');
  const item = await api(`/deployments/${receipt.deploymentId}`);
  if (item?.id !== receipt.deploymentId || item.url !== receipt.url || Date.parse(item.created_on)!==Date.parse(receipt.deployedAt) || !selectDeployment([item],TARGETS.staging,identity.sourceRevision)) reject('provider no longer confirms the accepted staging deployment.');
  const checks = await verify(receipt.url, identity);
  if (checks.releaseIdentity !== 'PASS' || checks.assetManifestSha256 !== identity.assetManifestSha256 ||
      checks.routes !== receipt.checks.routes || checks.assets !== receipt.checks.assets) reject('current staging bytes differ from the verified evidence.');
  const response = await request(new URL('/tools/release.json', receipt.url), { redirect:'error',cache:'no-store', signal:AbortSignal.timeout(30_000) });
  if (!response.ok || sha256(Buffer.from(await response.arrayBuffer())) !== data.releaseRecordSha256) reject('staging release record bytes changed.');
}
function productionInput(data, policy, main, previous, now) {
  if (!main || main.mainTree !== data.sourceTree || !SHA.test(main.mainRevision || '')) reject('current protected main tree differs from staged source.');
  return { provenance:data.provenance, approval:data.approval, provenancePublicKey:policy.provenancePublicKey, approvalPublicKey:policy.approvalPublicKey,
    identity:data.identity, receipt:data.receipt, sourceTree:data.sourceTree, releaseRecordSha256:data.releaseRecordSha256,
    gateReceiptSha256:data.gateReceiptSha256, hostedEvidenceSha256:data.hostedEvidenceSha256, artifactTreeSha256:data.artifactTreeSha256,
    mainRevision:main.mainRevision, mainTree:main.mainTree, previousProductionDeploymentId:previous, now };
}
function publicProof(data,trust) {
  return { bytes:Buffer.from(canonicalJson(data.provenance)), digest:localEnvelopeDigest(data.provenance), publicKey:trust.provenancePublicKey };
}

// This factory is service startup only. Dependencies are fixed/trusted, not
// parameters supplied by an agent request. Candidate is a service-owned snapshot
// with no mutable agent-controlled symlinks/binaries or writable ancestor.
export function createLocalReleasePolicy({ root, sourceRevision, run, trust, ledger, readCurrentMain, signStaging, request=fetch, now=Date.now }) {
  if (!isAbsolute(root) || resolve(root) !== root || typeof run !== 'function' || typeof readCurrentMain !== 'function' || !ledger) reject('protected service policy is incomplete.');
  const candidate = () => readCandidate(root,run,sourceRevision);
  const signed = () => loadSigned(stagedCandidate(candidate()));
  function unstaged() {
    const data=candidate();
    if (['local-staging-attempt.json','staging-receipt.json','release-provenance.json','production-approval.json'].some(name=>existsSync(join(data.folder,name)))) reject('staging already attempted or retained; reconcile exact provider receipt instead of reuploading.');
    return data;
  }
  function sameContext(args,data) {
    if (args.root !== root || args.artifact !== data.artifact || args.identity && canonicalJson(args.identity) !== canonicalJson(data.identity)) reject('adapter is not operating on the approved sealed checkout.');
  }
  function resumeData() {
    const data = signed();
    const productionReceipt = readRecord(join(data.folder,'production-receipt.json')).value;
    if (productionReceipt.sourceRevision !== sourceRevision || productionReceipt.localProvenance !== localEnvelopeDigest(data.provenance) ||
        productionReceipt.environment !== 'production' || !productionReceipt.verified || !UUID.test(productionReceipt.deploymentId || '')) reject('no exact protected prior production receipt.');
    const input = productionInput(data,trust,{ mainRevision:data.approval.payload.mainRevision,mainTree:data.approval.payload.mainTree },productionReceipt.previousProductionDeploymentId,now());
    verifyResumeApproval({ ...input, productionDeploymentId:productionReceipt.deploymentId, readConsumedNonce:nonce=>ledger.readConsumed(nonce) });
    return { data, productionReceipt };
  }
  return Object.freeze({
    async authorizeCandidate({ operation, sourceRevision: requested }) {
      if (requested !== sourceRevision) reject('requested source differs from fixed service policy.');
      if (operation === 'staging') {unstaged(); return true;}
      if (operation === 'resume-production') {resumeData(); return true;}
      if (operation !== 'production') reject('unknown operation.');
      const data=signed(); const input=productionInput(data,trust,await readCurrentMain(),data.approval.payload.previousProductionDeploymentId,now());
      const approval=inspectProductionApproval(input);
      if (ledger.has(approval.nonce)) reject('approval already reserved or consumed.');
      return true;
    },
    verifyStagingCandidate(args) {
      const data=unstaged(); sameContext(args,data);
      return Object.freeze({reserve(){
        const fresh=unstaged();sameContext(args,fresh);
        if (fresh.artifactTreeSha256!==data.artifactTreeSha256 || fresh.gateReceiptSha256!==data.gateReceiptSha256 ||
            !writeOnce(join(fresh.folder,'local-staging-attempt.json'),{sourceRevision,artifactTreeSha256:fresh.artifactTreeSha256,gateReceiptSha256:fresh.gateReceiptSha256,reservedAt:now()})) reject('staging attempt already reserved or changed.');
      }});
    },
    async attestStaging({api,verify}) {
      // Separate protected signer invocation AFTER the actual stage tests. No
      // signer/private key is supplied by the candidate or requested on demand.
      const data=stagedCandidate(candidate());
      await verifyHostedStaging(data,api,verify,request);
      const payload=makeStagingPayload({...data,issuedAt:new Date(now()).toISOString()});
      if (typeof signStaging !== 'function') reject('no protected staging signer configured.');
      const envelope=await signStaging(payload);
      verifyStagingProvenance({ ...data,envelope,publicKey:trust.provenancePublicKey,now:now() });
      if (!writeOnce(join(data.folder,'release-provenance.json'),envelope)) reject('existing signed provenance is immutable; reconcile before re-signing.');
      return publicProof({...data,provenance:envelope},trust);
    },
    async preflightPromotion(args) {
      const data=signed(); sameContext(args,data);
      if (canonicalJson(data.receipt)!==canonicalJson(args.staged)) reject('adapter staging receipt changed.');
      const verified=inspectProductionApproval(productionInput(data,trust,await readCurrentMain(),args.previousProductionDeploymentId,now()));
      if (ledger.has(verified.nonce)) reject('approval already reserved or consumed.');
      await verifyHostedStaging(data,args.api,args.verify,request);
      let reserved=false;
      return Object.freeze({ proof:publicProof(data,trust),
        async reserve() {
          const fresh=signed(); sameContext(args,fresh);
          const currentMain=await readCurrentMain();
          const live=await args.api();
          assertProviderTarget(live,TARGETS.production);
          if (live.canonical_deployment?.id!==args.previousProductionDeploymentId) reject('previous production changed before reservation.');
          const reservedAt=now();
          const input=productionInput(fresh,trust,currentMain,args.previousProductionDeploymentId,reservedAt);
          verifyProductionApproval({...input,consumeNonce:v=>canonicalJson(v)===canonicalJson(verified)&&ledger.reserve(v,reservedAt)});
          reserved=true;
        },
        recordDeployment(id) {
          if (!reserved || id===args.previousProductionDeploymentId || id===data.receipt.deploymentId) reject('upload was not reserved or provider deployment is not new production.');
          ledger.record(verified,id);
        },
      });
    },
    async preflightResume(args) {
      const {data,productionReceipt}=resumeData(); sameContext(args,data);
      if (canonicalJson(args.receipt)!==canonicalJson(productionReceipt)) reject('adapter publication receipt changed.');
      return publicProof(data,trust);
    },
  });
}
