// Protected release worker composition. This file is intentionally not a CLI,
// launchd job, socket listener or Keychain provisioning script. Install the
// reviewed runtime under a separate authorized service identity before use.
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, unlinkSync, openSync, closeSync, fsyncSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { cloudflareClient, deploy, resumeProduction, verifyRelease } from './deploy-pages.mjs';
import { createLocalReleasePolicy, createNonceLedger } from './deploy-local-policy.mjs';
import { createLocalReleaseAuthenticator } from './local-release-auth.mjs';

const SHA = /^[0-9a-f]{40}$/;
const REMOTE = 'https://github.com/innosage-llc/innosage-tools.git';
const SSH_REMOTE = 'git@github.com:innosage-llc/innosage-tools.git';
const reject = message => { throw new Error(`Local release service: ${message}`); };
// POSIX protection is necessary but not sufficient on macOS: installation must
// separately verify ACL/IPC/process denial from the real agent UID. Reject
// writable parents as well as a safe-looking leaf (rename/swap attack).
export function assertProtectedAncestry(path, owner) {
  if (!isAbsolute(path)||realpathSync(path)!==path) reject('runtime path must be canonical.');
  for(let current=path;;current=dirname(current)){
    const info=lstatSync(current);
    if (![0,owner].includes(info.uid)||info.isSymbolicLink()||(info.mode&0o022)) reject('runtime ancestor is writable or owned by an untrusted principal.');
    if (dirname(current)===current) break;
  }
}
function protectedDirectory(path, owner) {
  assertProtectedAncestry(path,owner);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== owner || (stat.mode & 0o077)) reject('service directory must be service-owned/private.');
}
function validExecutable(path, owner) {
  if (typeof path!=='string') reject('executable must be a canonical installed path.');
  assertProtectedAncestry(path,owner);
  const stat=lstatSync(path);
  if (!stat.isFile() || ![0,owner].includes(stat.uid) || (stat.mode & 0o022)) reject('executable is not protected by the trusted owner.');
}

// Only the service-owned runtime can access this constructor. Non-secret base
// env is supplied from its fixed startup policy, not the calling agent shell.
// Git/gh never inherit Cloudflare credentials. Wrangler runs the exact adapter
// command directly, with no npm wrapper, package installation or arbitrary exec.
export function createServiceRunner({ root, sourceRevision, environment, binaries, serviceEnv, credentials, execute=spawnSync, owner=process.getuid?.() }) {
  if (!SHA.test(sourceRevision || '') || !['staging','prod'].includes(environment)) reject('invalid fixed runner context.');
  for (const binary of ['git','gh','wrangler']) validExecutable(binaries[binary],owner);
  const base=Object.create(null);
  for (const name of ['HOME','PATH','TMPDIR','LANG','LC_ALL','SSL_CERT_FILE','GH_CONFIG_DIR','GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM','SSH_AUTH_SOCK']) {
    if (serviceEnv[name] !== undefined) {
      if (typeof serviceEnv[name] !== 'string' || serviceEnv[name].includes('\0')) reject('invalid service environment.');
      base[name]=serviceEnv[name];
    }
  }
  if (!isAbsolute(base.HOME || '') || !base.PATH) reject('trusted HOME and PATH required.');
  protectedDirectory(base.HOME,owner);
  for(const path of base.PATH.split(':')) {
    assertProtectedAncestry(path,owner);
    if (!lstatSync(path).isDirectory()) reject('runtime PATH entry is not a protected directory.');
  }
  for(const name of ['TMPDIR','GH_CONFIG_DIR']) if (base[name]) protectedDirectory(base[name],owner);
  for(const name of ['SSL_CERT_FILE','GIT_CONFIG_GLOBAL','SSH_AUTH_SOCK']) if (base[name]) assertProtectedAncestry(base[name],owner);
  base.GIT_TERMINAL_PROMPT='0'; base.GH_PROMPT_DISABLED='1'; base.CI='true';
  return (executable, args, capture=false) => {
    if (!Array.isArray(args) || !args.every(x=>typeof x==='string'&&!x.includes('\0'))) reject('invalid fixed adapter command.');
    let childArgs=args, env={...base}, program;
    if (executable==='git'||executable==='gh') program=binaries[executable];
    else if (executable==='npx') {
      const expected=['--no-install','wrangler','pages','deploy',join(root,'.deploy','releases',sourceRevision,'out'),
        '--project-name','innosage-tools','--branch',environment==='prod'?'main':'staging','--commit-hash',sourceRevision,'--commit-dirty=false'];
      if (!credentials || capture || args.length!==expected.length || args.some((x,i)=>x!==expected[i])) reject('unapproved upload command.');
      program=binaries.wrangler; childArgs=args.slice(2);
      const {CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN}=credentials;
      if (!CLOUDFLARE_API_TOKEN || !/^[a-f0-9]{32}$/.test(CLOUDFLARE_ACCOUNT_ID || '')) reject('deployment credential absent.');
      env={...env,CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN};
    } else reject('unapproved executable; build without deployment credentials.');
    // No output from a credential-containing child process, even on failure.
    try {
      const result=execute(program,childArgs,{cwd:root,env,encoding:'utf8',timeout:120_000,
        stdio:capture?['ignore','pipe','ignore']:['ignore','ignore','ignore']});
      if (result.error||result.status!==0) reject('fixed adapter command failed; reconcile protected receipts.');
      return capture ? result.stdout.trim() : '';
    } catch { reject('fixed adapter command failed; reconcile protected receipts.'); }
    finally { delete env.CLOUDFLARE_ACCOUNT_ID; delete env.CLOUDFLARE_API_TOKEN; }
  };
}

export function currentMain(run) {
  const configured=run('git',['remote','get-url','origin'],true);
  if (![REMOTE,SSH_REMOTE].includes(configured)) reject('unexpected sealed checkout origin.');
  const line=run('git',['ls-remote','--exit-code','origin','refs/heads/main'],true);
  const [revision,ref,...extra]=line.split(/\s+/);
  if (extra.length || ref!=='refs/heads/main' || !SHA.test(revision||'')) reject('cannot verify current remote main.');
  const tree=run('git',['rev-parse',`${revision}^{tree}`],true);
  if (!SHA.test(tree||'')) reject('current main is not available in the sealed checkout; fetch it without credentials and revalidate.');
  return {mainRevision:revision,mainTree:tree};
}

// Cross-process service lock in the same protected release store. A crashed
// process leaves the lock behind, so an operator must reconcile rather than
// perform an ambiguous second upload. The nonce ledger survives normal unlock.
function withServiceLock(directory, fn) {
  return async raw => {
    const path=join(directory,'release-operation.lock');
    let fd;
    try { fd=openSync(path,'wx',0o600); } catch { reject('another release or uncertain prior operation holds the protected lock.'); }
    try {
      writeFileSync(fd,'active\n'); fsyncSync(fd);
      return await fn(raw);
    } finally { closeSync(fd); unlinkSync(path); }
  };
}

// Service-owned fixed configuration (not request fields). Sealed source is
// copied by authorized infrastructure into a private account inaccessible to
// the agent UID, verified before any credentials are retrieved. Protect all
// ancestor paths, binaries, libraries, HOME and trust anchors at installation.
// Only expose submit over an authenticated, restricted IPC endpoint after
// separate activation; no privileged daemon is started by this code.
export function createLocalReleaseService({ root, ledgerDirectory, sourceRevision, serviceUid, agentUid,
  binaries, serviceEnv, authConfig, trust, readBootstrap, signStaging, verifyHostIsolation,
  request=fetch, verify=verifyRelease, now=Date.now, execute=spawnSync }) {
  if (!Number.isSafeInteger(serviceUid)||!Number.isSafeInteger(agentUid)||serviceUid===agentUid||process.getuid?.()!==serviceUid) reject('separate approved service principal required.');
  if (!isAbsolute(root)||resolve(root)!==root||!SHA.test(sourceRevision||'')) reject('invalid service candidate.');
  protectedDirectory(root,serviceUid); protectedDirectory(ledgerDirectory,serviceUid);
  if (typeof verifyHostIsolation!=='function'||verifyHostIsolation({root,ledgerDirectory,serviceUid,agentUid,binaries,serviceEnv})!==true) reject('actual independent host ACL/IPC/process isolation verification required.');
  if (ledgerDirectory===root || ledgerDirectory.startsWith(root+'/')) reject('approval ledger must live outside candidate checkout.');
  const fixed={root,sourceRevision,environment:authConfig.environment,binaries,serviceEnv,owner:serviceUid,execute};
  const run=createServiceRunner(fixed);
  const ledger=createNonceLedger(ledgerDirectory,{uid:serviceUid,now});
  const policy=createLocalReleasePolicy({root,sourceRevision,run,trust,ledger,readCurrentMain:()=>currentMain(run),signStaging,request,now});
  const handle=createLocalReleaseAuthenticator({config:authConfig,readBootstrap,authorizeCandidate:policy.authorizeCandidate,request,now,
    deploy:async (candidate,credentials)=>{
      const credentialRun=createServiceRunner({...fixed,credentials});
      const options={root,run:credentialRun,env:credentials,api:cloudflareClient(credentials,request),verify,request,localRelease:policy};
      if (candidate.operation==='resume-production') return resumeProduction(sourceRevision,options);
      return deploy(candidate.operation,options);
    }});
  // Signing is available only to independently authorized host test operator,
  // not the agent request interface. The operator passes a dedicated read-only
  // Pages client and the verified gate/hosted evidence held by this service.
  return Object.freeze({submit:withServiceLock(ledgerDirectory,handle),attestStaging:({api})=>policy.attestStaging({api,verify})});
}
