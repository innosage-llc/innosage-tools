#!/usr/bin/env node
// Tools' Pages adapter. npm entrypoints and successful-deploy tags follow Draft;
// no Firebase deployment code or private agentic-core dependency is required.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { annotatedTag, createReleasePublisher } from './deploy-github-release.mjs';
import { makeAssetManifest, sha256, sideSendBundles, photoRestoreAssets } from './tools-export.mjs';

export const PROJECT = 'innosage-tools';
export const TARGETS = Object.freeze({
  staging: { branch: 'staging', providerEnvironment: 'preview' },
  production: { branch: 'main', providerEnvironment: 'production' },
});

export function targetFor(environment, project = PROJECT) {
  if (!Object.hasOwn(TARGETS, environment) || project !== PROJECT) {
    throw new Error('Use staging or production on the existing innosage-tools Pages project.');
  }
  return TARGETS[environment];
}

export function deploymentTag(environment, version, branch, sha) {
  targetFor(environment);
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('Invalid release version or source revision.');
  }
  const name = branch.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/\.\.+/g, '-')
    .split('/').map(part => part.replace(/^[.-]+|[.-]+$/g, '')).filter(Boolean).join('/') || 'detached';
  return `deploy/${environment}/${environment === 'production' ? 'main' : name}/v${version}${environment === 'staging' ? `-${sha.slice(0, 7)}` : ''}`;
}

export function treeHash(directory) {
  const hash = createHash('sha256');
  function visit(relative = '') {
    for (const entry of readdirSync(join(directory, relative)).sort()) {
      const path = relative ? `${relative}/${entry}` : entry;
      if (path === 'release.json') continue;
      const full = join(directory, path);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error('Release artifacts must not contain symlinks.');
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) hash.update(path).update('\0').update(readFileSync(full)).update('\0');
      else throw new Error('Release artifacts must contain only regular files.');
    }
  }
  visit();
  return hash.digest('hex');
}

export function configHash(root) {
  const hash = createHash('sha256');
  for (const name of ['next.config.ts', 'wrangler.toml', 'public/_redirects']) {
    hash.update(name).update('\0').update(readFileSync(join(root, name))).update('\0');
  }
  hash.update(JSON.stringify(TARGETS));
  return hash.digest('hex');
}

export function assertProviderTarget(project, target) {
  if (project.name !== PROJECT || project.production_branch !== TARGETS.production.branch ||
      target.branch === project.production_branch && target.providerEnvironment !== 'production') {
    throw new Error('Pages project/production branch does not match the reviewed deployment contract.');
  }
  if (project.source && project.source.config?.production_deployments_enabled !== false) {
    throw new Error('Git-connected automatic production deployment must be disabled before this release flow is used.');
  }
}

export function assertPromotion(receipt, identity) {
  if (receipt.environment !== 'staging' || receipt.project !== PROJECT || receipt.verified !== true ||
      receipt.providerEnvironment !== 'preview' || receipt.branch !== 'staging' || !receipt.deploymentId ||
      receipt.sourceRevision !== identity.sourceRevision || receipt.version !== identity.version ||
      receipt.buildHash !== identity.buildHash || receipt.configHash !== identity.configHash ||
      receipt.assetManifestSha256 !== identity.assetManifestSha256 || receipt.stagingTag !== identity.stagingTag) {
    throw new Error('Production requires the exact verified staging receipt and retained artifact; stage and accept any changed candidate first.');
  }
}

export function selectDeployment(deployments, target, sha) {
  return deployments.find(item => item.environment === target.providerEnvironment &&
    item.deployment_trigger?.metadata?.branch === target.branch &&
    item.deployment_trigger?.metadata?.commit_hash === sha &&
    item.deployment_trigger?.metadata?.commit_dirty === false && item.latest_stage?.status === 'success');
}

function command(root, executable, args, capture = false) {
  const result = spawnSync(executable, args, { cwd: root, encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (result.error || result.status !== 0) throw new Error(`${executable} ${args.slice(0, 2).join(' ')} failed.`);
  return capture ? result.stdout.trim() : '';
}

export function cloudflareClient(env = process.env, request = fetch) {
  if (!env.CLOUDFLARE_API_TOKEN || !/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID || '')) {
    throw new Error('The selected secret context must provide Cloudflare Pages credentials.');
  }
  return async (suffix = '', method = 'GET', body) => {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/pages/projects/${PROJECT}${suffix}`, {
      method, headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    const payload = await response.json();
    if (!response.ok || payload.success !== true) throw new Error(`Cloudflare Pages request failed (${response.status}); check the selected operator permissions.`);
    return payload.result;
  };
}

function writeJson(path, value, durable=false) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  if (durable) {
    const fd=openSync(temporary,'wx',0o600);
    try { writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);fsyncSync(fd); } finally { closeSync(fd); }
  } else writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
  if (durable) { const fd=openSync(dirname(path),'r');try { fsyncSync(fd); } finally { closeSync(fd); } }
}

export async function verifyRelease(origin, identity, request = fetch) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/') {
    throw new Error('Use the HTTPS deployment origin, without a path or credentials.');
  }
  const get = async path => {
    const response = await request(new URL(path, base), { signal: AbortSignal.timeout(30_000), cache: 'no-store' });
    if (!response.ok) throw new Error(`Release verification failed for ${path} (HTTP ${response.status}).`);
    return response;
  };
  const manifest = await (await get('/tools/release.json')).json();
  for (const field of ['sourceRevision', 'version', 'buildHash', 'configHash', 'stagingTag']) {
    if (manifest[field] !== identity[field]) throw new Error(`Deployed release ${field} does not match the candidate.`);
  }
  if (identity.assetManifestSha256) {
    if (manifest.assetManifestSha256 !== identity.assetManifestSha256) throw new Error('Release asset manifest digest does not match the candidate.');
    const bytes = Buffer.from(await (await get('/tools/release-assets.json')).arrayBuffer());
    if (sha256(bytes) !== identity.assetManifestSha256) throw new Error('Served asset manifest bytes do not match the candidate.');
    const attested = JSON.parse(bytes.toString('utf8'));
    if (attested.sourceRevision !== identity.sourceRevision || attested.version !== identity.version) {
      throw new Error('Asset manifest source does not match the release.');
    }
    const sideSendBridge = '/tools/sidesend-link/bridge-sw.js';
    if (attested.files['/tools/sidesend']) {
      for (const bundle of sideSendBundles) {
        if (!(('/tools/' + bundle) in attested.files)) throw new Error('Missing current SideSend bundle.');
      }
      if (!(sideSendBridge in attested.files)) throw new Error('Missing SideSend link bridge.');
    }
    if(attested.files["/tools/photo-restore"]){
      for(const asset of photoRestoreAssets)if(!attested.files["/tools/"+asset])throw new Error("Missing verified Photo Restore runtime asset");
    }
    const checks = [];
    for (const [path, digest] of Object.entries(attested.files)) {
      const asset = (path.startsWith('/tools/') && photoRestoreAssets.has(path.slice(7))) || path === sideSendBridge || path.startsWith('/tools/') && sideSendBundles.has(path.slice(7)) || /^\/tools\/(?:_next\/static|video-scissors\/ffmpeg)\/[\w./-]+$/.test(path);
      const document = /^\/tools\/[a-z0-9-]*$/.test(path);
      if ((!asset && !document) || path.split('/').includes('..') || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new Error('Asset manifest contains an invalid entry.');
      }
      // Canonical HTML can include edge changes governed by the hosted privacy check.
      if (document && base.hostname === 'innosage.co') continue;
      checks.push({ path, digest, document });
    }
    if (!checks.some(check => !check.document)) throw new Error('No application assets in the release manifest.');
    for (let i = 0; i < checks.length; i += 8) {
      await Promise.all(checks.slice(i, i + 8).map(async ({ path, digest }) => {
        const asset = await get(path);
        if (sha256(Buffer.from(await asset.arrayBuffer())) !== digest) throw new Error(`Served bytes differ from the release asset manifest at ${path}.`);
      }));
    }
    const routes = checks.filter(check => check.document).length;
    return { routes, assets: checks.length - routes, releaseIdentity: 'PASS', assetManifestSha256: identity.assetManifestSha256 };
  }
  let checkedAssets = 0;
  for (const path of ['/tools', '/tools/recorder']) {
    const response = await get(path);
    if (!response.headers.get('content-type')?.includes('text/html')) throw new Error(`Expected HTML at ${path}.`);
    const html = await response.text();
    const assets = [...new Set([...html.matchAll(/(?:src|href)="([^"?#]+\.(?:js|css|woff2?))(?:[?#][^"]*)?"/g)].map(match => match[1]))];
    if (!assets.length) throw new Error(`No application assets found at ${path}.`);
    for (const asset of assets) {
      if (!asset.startsWith('/tools/_next/')) continue;
      const assetResponse = await get(asset);
      if (assetResponse.headers.get('content-type')?.includes('text/html')) throw new Error(`HTML fallback returned instead of ${asset}.`);
      await assetResponse.arrayBuffer();
      checkedAssets++;
    }
  }
  if (!checkedAssets) throw new Error('No prefixed Next.js application assets were verified.');
  return { routes: 2, assets: checkedAssets, releaseIdentity: 'PASS' };
}

// Credential-free preparation. The protected local release service accepts only
// a retained export that has already passed its independent native gate.
export function prepareStagingArtifact({ root = process.cwd(), run = (executable, args, capture) => command(root, executable, args, capture) } = {}) {
  const git = args => run('git', args, true);
  if (git(['status', '--porcelain'])) throw new Error('Commit product changes before preparing; dirty-source releases are not permitted.');
  const sha = git(['rev-parse', 'HEAD']);
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const branch = git(['branch', '--show-current']) || 'detached';
  const artifact = join(root, '.deploy', 'releases', sha, 'out');
  const manifestPath = join(artifact, 'release.json');
  if (!existsSync(manifestPath)) {
    run('npm', ['run', 'build']);
    run('npm', ['run', 'test:seo']);
    if (git(['status', '--porcelain'])) throw new Error('Build changed product source; commit and revalidate it first.');
    if (existsSync(artifact)) throw new Error('An incomplete retained export exists; reconcile it before preparation.');
    mkdirSync(dirname(artifact), { recursive: true });
    cpSync(join(root, 'out'), artifact, { recursive: true });
    const assetManifestPath = join(artifact, 'release-assets.json');
    writeJson(assetManifestPath, makeAssetManifest(artifact, { sourceRevision: sha, version }));
    writeJson(manifestPath, { sourceRevision: sha, version, stagingTag: deploymentTag('staging', version, branch, sha),
      buildHash: treeHash(artifact), configHash: configHash(root), assetManifestSha256: sha256(readFileSync(assetManifestPath)), builtAt: new Date().toISOString() });
  }
  const identity = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (identity.sourceRevision !== sha || identity.version !== version || identity.configHash !== configHash(root) ||
      identity.buildHash !== treeHash(artifact) || identity.assetManifestSha256 !== sha256(readFileSync(join(artifact, 'release-assets.json')))) {
    throw new Error('Retained release artifact/source/config identity changed.');
  }
  return identity;
}

export async function deploy(environment, options = {}) {
  const root = options.root || process.cwd();
  const run = options.run || ((executable, args, capture) => command(root, executable, args, capture));
  const git = args => run('git', args, true);
  const target = targetFor(environment, (options.env || process.env).CLOUDFLARE_PAGES_PROJECT || PROJECT);
  if (git(['status', '--porcelain'])) throw new Error('Commit product changes before deploying; dirty-source releases are not permitted.');
  const sha = git(['rev-parse', 'HEAD']);
  const branch = git(['branch', '--show-current']) || 'detached';
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const artifact = join(root, '.deploy', 'releases', sha, 'out');
  const manifestPath = join(artifact, 'release.json');
  const retained = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  const stagingTag = retained?.stagingTag ?? deploymentTag('staging', version, branch, sha);
  const stagingPrefix = 'deploy/staging/';
  const stagingBranch = typeof stagingTag === 'string' && stagingTag.slice(stagingPrefix.length, stagingTag.lastIndexOf('/'));
  if (!stagingBranch || !stagingTag.startsWith(stagingPrefix) ||
      stagingTag !== deploymentTag('staging', version, stagingBranch, sha)) {
    throw new Error('Retained staging tag does not match the release version and source.');
  }
  const tag = environment === 'staging' ? stagingTag : deploymentTag(environment, version, branch, sha);
  const localTag = git(['tag', '--list', tag]);
  if (localTag && git(['rev-parse', `${tag}^{commit}`]) !== sha) {
    throw new Error('Local deployment version tag belongs to another source revision.');
  }
  const remoteTag = annotatedTag(run, tag, sha);
  const api = options.api || cloudflareClient(options.env || process.env);
  const project = await api();
  assertProviderTarget(project, target);
  if (environment === 'staging' && !existsSync(manifestPath)) {
    if (options.localRelease) throw new Error('Local release staging requires a sealed credential-free export; never build with deploy credentials.');
    prepareStagingArtifact({ root, run });
  }
  if (!existsSync(manifestPath)) throw new Error('Retained staging artifact is missing. Restore the accepted artifact or stage and accept a new candidate.');
  const identity = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const assetManifestPath = join(artifact, 'release-assets.json');
  if (identity.sourceRevision !== sha || identity.version !== version || identity.configHash !== configHash(root) ||
      identity.buildHash !== treeHash(artifact) || !existsSync(assetManifestPath) ||
      identity.assetManifestSha256 !== sha256(readFileSync(assetManifestPath))) {
    throw new Error('Retained release artifact/source/config identity changed; do not promote it.');
  }
  const receiptPath = join(root, '.deploy', `latest-${environment}.json`);
  const previousProduction = project.canonical_deployment?.id || null;
  if (environment === 'production' && !previousProduction) throw new Error('A known-good production rollback target is required.');
  const verify = options.verify || verifyRelease;
  let localPromotion;
  let localStaging;
  let publisher;
  if (environment === 'production') {
    if (existsSync(join(dirname(artifact), 'production-receipt.json'))) {
      throw new Error(`Production receipt already exists. Run npm run release:production:resume -- ${sha}.`);
    }
    const staged = JSON.parse(readFileSync(join(root, '.deploy', 'latest-staging.json'), 'utf8'));
    assertPromotion(staged, identity);
    if (!remoteTag && localTag && git(['cat-file', '-t', `refs/tags/${tag}`]) !== 'tag') {
      throw new Error('The local production release tag must be annotated.');
    }
    if (options.localRelease) {
      // The signer anchors and nonce store belong to the independently installed
      // protected release service, not the checkout or an agent-provided flag.
      localPromotion = await options.localRelease.preflightPromotion({ root, artifact, identity, staged,
        previousProductionDeploymentId: previousProduction, api, verify });
      if (!localPromotion?.proof || typeof localPromotion.reserve !== 'function' || typeof localPromotion.recordDeployment !== 'function') {
        throw new Error('Missing verified local provenance/reservation; never fall back to legacy verification.');
      }
    }
    publisher = options.publisher || createReleasePublisher(run, options.request || fetch, localPromotion?.proof);
    publisher.preflight({ artifact, identity, tag });
  } else if (options.localRelease) {
    localStaging = await options.localRelease.verifyStagingCandidate({ root, artifact, identity });
    if (typeof localStaging?.reserve !== 'function') throw new Error('Missing protected staging reservation.');
  }
  const rollback = { capturedAt: new Date().toISOString(), project: PROJECT, previousProductionDeploymentId: previousProduction };
  writeJson(join(root, '.deploy', 'rollback-before-latest.json'), rollback);
  const deploymentListPath = `/deployments?env=${target.providerEnvironment}&per_page=20`;
  const priorDeployments = options.localRelease ? new Set((await api(deploymentListPath)).map(item=>item.id)) : null;
  if (localPromotion) {
    // Revalidate active previous production after all preflight work, reserve
    // once in the protected store BEFORE upload, and retain ambiguity on failure.
    await assertActiveProduction(api, previousProduction);
    await localPromotion.reserve();
  }
  if (localStaging) await localStaging.reserve();
  const uploadStartedAt = Date.now();
  run('npx', ['--no-install', 'wrangler', 'pages', 'deploy', artifact,
    '--project-name', PROJECT, '--branch', target.branch, '--commit-hash', sha, '--commit-dirty=false']);
  const deployments = await api(deploymentListPath);
  let candidates = deployments.filter(item => item.id !== previousProduction);
  if (priorDeployments) {
    candidates = candidates.filter(item=>!priorDeployments.has(item.id) && Number.isFinite(Date.parse(item.created_on)) && Date.parse(item.created_on)>=uploadStartedAt-5_000);
    if (candidates.filter(item=>selectDeployment([item],target,sha)).length!==1) {
      throw new Error('Local upload has no unique new provider deployment; reconcile its protected attempt before retry.');
    }
  }
  const deployed = selectDeployment(candidates, target, sha);
  if (!deployed) throw new Error('No successful deployment matches the exact source and target; no success tag created.');
  if (options.localRelease) previewOrigin({deploymentId:deployed.id,url:deployed.url});
  const checks = await verify(deployed.url, identity);
  if (environment === 'production') {
    await assertActiveProduction(api, deployed.id);
    await verify(PRODUCTION_ORIGIN, identity);
    await assertActiveProduction(api, deployed.id);
  }
  const receipt = { ...identity, project: PROJECT, environment, providerEnvironment: target.providerEnvironment,
    branch: target.branch, deploymentId: deployed.id, url: deployed.url, deployedAt: deployed.created_on,
    tag, verified: true, checks, previousProductionDeploymentId: previousProduction };
  if (environment === 'production') {
    if (localPromotion) {
      receipt.localProvenance = localPromotion.proof.digest;
      // Before clearing the global pending marker, durably persist the exact
      // verified provider result. A crash before ledger completion remains
      // fail-closed; after completion resume can publish without another upload.
      const pending={...receipt,publication:{status:'pending'}};
      writeJson(join(dirname(artifact),'production-receipt.json'),pending,true);
      writeJson(join(root,'.deploy/latest-production.json'),pending,true);
      await localPromotion.recordDeployment(receipt.deploymentId);
    }
    return publishProduction({ root, artifact, receipt, publisher, api });
  }
  writeJson(receiptPath, receipt);
  writeJson(join(dirname(artifact), `${environment}-receipt.json`), receipt);
  if (!remoteTag) {
    if (!localTag) run('git', ['tag', '-a', tag, '-m', `Verified ${environment} deployment ${deployed.id}`, sha]);
    run('git', ['push', 'origin', `refs/tags/${tag}`]);
  }
  return receipt;
}

const PRODUCTION_ORIGIN = 'https://innosage.co';

function previewOrigin(receipt) {
  if (!/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(receipt.deploymentId) ||
      receipt.url !== `https://${receipt.deploymentId.slice(0, 8)}.${PROJECT}.pages.dev`) {
    throw new Error('The receipt must identify the immutable Tools Pages deployment URL.');
  }
  return receipt.url;
}

async function assertActiveProduction(api, id) {
  const project = await api();
  assertProviderTarget(project, TARGETS.production);
  if (project.canonical_deployment?.id !== id) {
    throw new Error('The receipt no longer identifies the active production deployment.');
  }
}

async function publishProduction({ root, artifact, receipt, publisher, api }) {
  const save = publication => {
    const result = { ...receipt, publication };
    writeJson(join(dirname(artifact), 'production-receipt.json'), result, Boolean(receipt.localProvenance));
    writeJson(join(root, '.deploy/latest-production.json'), result, Boolean(receipt.localProvenance));
    return result;
  };
  if (receipt.publication?.status !== 'published') save({ status: 'pending' });
  try {
    const assertActive = () => assertActiveProduction(api, receipt.deploymentId);
    const publication = await publisher.publish({ artifact, receipt,
      origins: [previewOrigin(receipt), PRODUCTION_ORIGIN], assertActive });
    await assertActive();
    return save(publication);
  } catch (error) {
    throw new Error(`Pages deployment ${receipt.deploymentId} passed verification. GitHub publication was not confirmed: ${error.message} Run npm run release:production:resume -- ${receipt.sourceRevision} to retry publication without another upload.`);
  }
}

export async function resumeProduction(sha, options = {}) {
  if (!/^[a-f0-9]{40}$/.test(sha || '')) throw new Error('Resume requires the full source SHA from the production receipt.');
  const root = options.root || process.cwd();
  const folder = join(root, '.deploy/releases', sha);
  const artifact = join(folder, 'out');
  const receipt = JSON.parse(readFileSync(join(folder, 'production-receipt.json'), 'utf8'));
  if (receipt.project !== PROJECT || receipt.environment !== 'production' || receipt.branch !== 'main' ||
      receipt.providerEnvironment !== 'production' || receipt.sourceRevision !== sha || receipt.verified !== true ||
      receipt.tag !== deploymentTag('production', receipt.version, 'main', sha) || treeHash(artifact) !== receipt.buildHash) {
    throw new Error('Production receipt and retained artifact must match the verified deployment.');
  }
  const api = options.api || cloudflareClient(options.env || process.env);
  const verify = options.verify || verifyRelease;
  await assertActiveProduction(api, receipt.deploymentId);
  await verify(previewOrigin(receipt), receipt);
  await verify(PRODUCTION_ORIGIN, receipt);
  const run = options.run || ((executable, args, capture) => command(root, executable, args, capture));
  let proof;
  if (receipt.localProvenance || options.localRelease) {
    if (!receipt.localProvenance || !options.localRelease) throw new Error('Local production receipt requires the protected service; no legacy fallback.');
    proof = await options.localRelease.preflightResume({ root, artifact, receipt, api, verify });
    if (!proof || proof.digest !== receipt.localProvenance) throw new Error('Local resume provenance differs from the verified production receipt.');
  }
  const publisher = options.publisher || createReleasePublisher(run, options.request || fetch, proof);
  publisher.preflight({ artifact, identity: receipt, tag: receipt.tag });
  return publishProduction({ root, artifact, receipt, publisher, api });
}

async function publishStaging(candidateDirectory) {
  if (!candidateDirectory) throw new Error('Provide the retained staging candidate directory.');
  const directory = resolve(candidateDirectory);
  const receipt = JSON.parse(readFileSync(join(directory, 'latest-staging.json'), 'utf8'));
  const branch = typeof receipt.tag === 'string' && receipt.tag.split('/').slice(2, -1).join('/');
  if (!branch || receipt.tag !== receipt.stagingTag ||
      receipt.tag !== deploymentTag('staging', receipt.version, branch, receipt.sourceRevision)) {
    throw new Error('The staging success tag does not match the verified source.');
  }
  const artifact = join(directory, 'releases', receipt.sourceRevision, 'out');
  const identity = JSON.parse(readFileSync(join(artifact, 'release.json'), 'utf8'));
  assertPromotion(receipt, identity);
  if (treeHash(artifact) !== receipt.buildHash) throw new Error('Retained staging artifact has changed.');
  const origin = previewOrigin(receipt);
  await verifyRelease(origin, receipt);
  const publisher = createReleasePublisher((executable, args, capture) => command(process.cwd(), executable, args, capture));
  publisher.preflight({ artifact, identity: receipt, tag: receipt.tag, prerelease: true });
  const publication = await publisher.publish({ artifact, receipt, origins: [origin] });
  return { ...receipt, publication };
}

async function main() {
  const [mode, origin] = process.argv.slice(2);
  if (mode === 'prepare-staging') {
    process.stdout.write(`${JSON.stringify(prepareStagingArtifact(), null, 2)}\n`);
  } else if (mode === 'verify-staging') {
    const receipt = JSON.parse(readFileSync('.deploy/latest-staging.json', 'utf8'));
    targetFor(receipt.environment, receipt.project);
    if (receipt.environment !== 'staging') throw new Error('Expected a staging receipt.');
    process.stdout.write(`${JSON.stringify(await verifyRelease(origin || receipt.url, receipt), null, 2)}\n`);
  } else {
    const result = mode === 'resume-production' ? await resumeProduction(origin)
      : mode === 'publish-staging' ? await publishStaging(origin)
      : await deploy(mode);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`Deployment failed: ${error.message}\n`); process.exitCode = 1; });
}
