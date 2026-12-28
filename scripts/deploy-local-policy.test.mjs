import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deploy, prepareStagingArtifact, resumeProduction } from './deploy-pages.mjs';
import { createLocalReleasePolicy, createNonceLedger } from './deploy-local-policy.mjs';
import { canonicalJson, framedArtifactSha256, makeApprovalPayload, parseLocalEnvelope, signLocalEnvelope } from './deploy-local-provenance.mjs';
import { assertProtectedAncestry, createLocalReleaseService, createServiceRunner, currentMain } from './deploy-local-service.mjs';

import { sha256 } from './tools-export.mjs';

const sha='a'.repeat(40),tree='b'.repeat(40),main='c'.repeat(40),h='d'.repeat(64);
const old='11223344-0000-0000-0000-000000000000',stage='22334455-0000-0000-0000-000000000000',prod='33445566-0000-0000-0000-000000000000';
const url=id=>`https://${id.slice(0,8)}.innosage-tools.pages.dev`;
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'tools-local-policy-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'source'),ledgerDirectory=join(dir,'ledger');
  mkdirSync(root,{mode:0o700});mkdirSync(ledgerDirectory,{mode:0o700});
  mkdirSync(join(root,'public')); mkdirSync(join(root,'out'));mkdirSync(join(root,'out/_next/static'),{recursive:true});writeFileSync(join(root,'out/_next/static/a.js'),'synthetic javascript');
  for(const [name,contents] of Object.entries({'package.json':'{"version":"0.1.1"}','next.config.ts':'basePath=/tools','wrangler.toml':'name="innosage-tools"','public/_redirects':'/tools/* /:splat 200','out/index.html':'fixture','out/unlisted.bin':'a'}))writeFileSync(join(root,name),contents);
  const calls=[];let active=old;let stageUploaded=false;let remoteMain={mainRevision:main,mainTree:tree};
  const run=(cmd,args)=>{
    calls.push([cmd,...args]);
    if(cmd==='git'&&args[0]==='rev-parse')return args[1]==='HEAD^{tree}'?tree:sha;
    if(cmd==='git'&&args[0]==='branch')return 'candidate';
    if(cmd==='npx'&&args.includes('main'))active=prod;
    if(cmd==='npx'&&args.includes('staging'))stageUploaded=true;
    return '';
  };
  const identity=prepareStagingArtifact({root,run});
  const folder=join(root,'.deploy/releases',sha),artifact=join(folder,'out');
  const clock=Date.parse(identity.builtAt); let now=clock;
  const record=(id,env,branch)=>({id,url:url(id),environment:env,created_on:new Date(clock).toISOString(),latest_stage:{status:'success'},deployment_trigger:{metadata:{branch,commit_hash:sha,commit_dirty:false}}});
  const staged=record(stage,'preview','staging'),production=record(prod,'production','main');
  const api=async suffix=>{
    if(suffix===`/deployments/${stage}`)return staged;
    if(suffix?.includes('env=preview'))return stageUploaded?[staged]:[];
    if(suffix?.includes('env=production'))return active===prod?[production]:[];
    if(suffix)throw Error('unexpected provider call');
    return {name:'innosage-tools',production_branch:'main',canonical_deployment:{id:active}};
  };
  const verify=async()=>({releaseIdentity:'PASS',assetManifestSha256:identity.assetManifestSha256,routes:1,assets:1});
  const request=async address=>{
    assert.equal(address.hostname,new URL(url(stage)).hostname);
    return new Response(readFileSync(join(artifact,'release.json')));
  };
  const gate={kind:'innosage.tools.local-gate/v1',sourceRevision:sha,sourceTree:tree,configHash:identity.configHash,buildHash:identity.buildHash,assetManifestSha256:identity.assetManifestSha256,artifactTreeSha256:framedArtifactSha256(artifact),nativeGate:'PASS',independentReview:'PASS',reportSha256:h};
  const write=(name,data)=>writeFileSync(join(folder,name),canonicalJson(data),{mode:0o600});
  write('local-gate-receipt.json',gate);
  const stagingKey=generateKeyPairSync('ed25519'),approvalKey=generateKeyPairSync('ed25519');
  const trust={provenancePublicKey:stagingKey.publicKey,approvalPublicKey:approvalKey.publicKey};
  const ledger=createNonceLedger(ledgerDirectory,{now:()=>now});
  const policy=createLocalReleasePolicy({root,sourceRevision:sha,run,trust,ledger,readCurrentMain:()=>typeof remoteMain==='function'?remoteMain():remoteMain,request,now:()=>now,signStaging:value=>signLocalEnvelope(value,stagingKey.privateKey)});
  const publisher={preflight:()=>calls.push(['publication-preflight']),publish:async()=>{calls.push(['publish']);return {status:'published'};}};
  const options={root,run,api,verify,request,localRelease:policy,publisher};
  async function stageAndApprove(){
    assert.equal(await policy.authorizeCandidate({operation:'staging',sourceRevision:sha}),true);
    const stageReceipt=await deploy('staging',options);
    assert.equal(stageReceipt.deploymentId,stage);
    write('local-hosted-evidence.json',{kind:'innosage.tools.local-hosted/v1',sourceRevision:sha,sourceTree:tree,deploymentId:stage,assetManifestSha256:identity.assetManifestSha256,browserPrivacy:'PASS',productAcceptance:'PASS',reportSha256:h});
    await policy.attestStaging({api,verify});
    const provenance=parseLocalEnvelope(readFileSync(join(folder,'release-provenance.json')));
    const approval=signLocalEnvelope(makeApprovalPayload({provenance,mainRevision:main,mainTree:tree,previousProductionDeploymentId:old,nonce:'e'.repeat(64),issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60_000).toISOString()}),approvalKey.privateKey);
    write('production-approval.json',approval);
    calls.length=0;
    return {provenance,approval};
  }
  return {root,folder,artifact,calls,identity,ledger,ledgerDirectory,write,gate,policy,options,publisher,trust,stageAndApprove,setNow:x=>now=x,setMain:x=>remoteMain=x,setActive:x=>active=x,clock};
}

test('sealed stage -> independent evidence -> signature -> exact approved upload -> one protected publication',async t=>{
  const f=fixture(t); await f.stageAndApprove();
  assert.equal(await f.policy.authorizeCandidate({operation:'production',sourceRevision:sha}),true);
  const receipt=await deploy('production',f.options);
  assert.equal(receipt.deploymentId,prod);assert.match(receipt.localProvenance,/^[a-f0-9]{64}$/);
  assert.equal(receipt.publication.status,'published');assert.equal(f.calls.filter(c=>c[0]==='npx').length,1);
  assert.ok(!f.calls.some(c=>c[0]==='npm'));
  assert.equal(f.ledger.readConsumed('e'.repeat(64)).productionDeploymentId,prod);
  await assert.rejects(f.policy.authorizeCandidate({operation:'production',sourceRevision:sha}),/reserved|consumed/);
  await assert.rejects(deploy('production',f.options),/receipt already exists/);
  assert.equal(f.calls.filter(c=>c[0]==='npx').length,1);
});
test('missing GO, wrong source, stale/changed main, mutated artifact, and changed stage bytes never upload',async t=>{
  const f=fixture(t);await assert.rejects(f.policy.authorizeCandidate({operation:'production',sourceRevision:sha}));
  await f.stageAndApprove();
  await assert.rejects(f.policy.authorizeCandidate({operation:'production',sourceRevision:'f'.repeat(40)}));
  f.setMain({mainRevision:'1'.repeat(40),mainTree:tree}); await assert.rejects(deploy('production',f.options),/approval/);
  f.setMain({mainRevision:main,mainTree:'2'.repeat(40)}); await assert.rejects(deploy('production',f.options),/main tree/);
  f.setMain({mainRevision:main,mainTree:tree});
  f.setActive('deadbeef-0000-0000-0000-000000000000');await assert.rejects(deploy('production',f.options),/approval/);f.setActive(old);
  const p=join(f.artifact,'unlisted.bin');writeFileSync(p,'b');await assert.rejects(deploy('production',f.options),/identity changed|changed/);writeFileSync(p,'a');
  f.options.verify=async()=>({releaseIdentity:'FAIL'});await assert.rejects(deploy('production',f.options),/staging bytes/);
  assert.ok(!f.calls.some(c=>c[0]==='npx'));
});
test('a failed upload leaves protected reservation and blocks even a fresh nonce',async t=>{
  const f=fixture(t);await f.stageAndApprove(); const oldRun=f.options.run;
  f.options.run=(cmd,args)=>{if(cmd==='npx')throw Error('ambiguous upload');return oldRun(cmd,args);};
  await assert.rejects(deploy('production',f.options),/ambiguous upload/);
  assert.equal(f.ledger.has('e'.repeat(64)),true);assert.equal(f.ledger.has('f'.repeat(64)),true);
  assert.throws(()=>f.ledger.readConsumed('e'.repeat(64)),/uncertain/);
  f.options.run=oldRun;await assert.rejects(deploy('production',f.options),/reserved|consumed/);
  assert.ok(!f.calls.some(c=>c[0]==='npx'));
});
test('expired GO cannot upload; publication-only resume after successful upload is valid and cannot re-upload',async t=>{
  const f=fixture(t);await f.stageAndApprove();f.setNow(f.clock+61_000);
  await assert.rejects(deploy('production',f.options),/expired/);f.setNow(f.clock);
  const publish=f.publisher.publish;f.publisher.publish=async()=>{throw Error('synthetic publication outage');};
  await assert.rejects(deploy('production',f.options),/publication outage/);
  f.setNow(f.clock+61_000);f.publisher.publish=publish;
  assert.equal(await f.policy.authorizeCandidate({operation:'resume-production',sourceRevision:sha}),true);
  assert.equal((await resumeProduction(sha,f.options)).publication.status,'published');
  assert.equal(f.calls.filter(c=>c[0]==='npx').length,1);
  await assert.rejects(resumeProduction(sha,{...f.options,localRelease:undefined}),/protected service/);
  f.setActive(old);await assert.rejects(resumeProduction(sha,f.options),/no longer identifies/);
});
test('protected nonce ledger refuses shared directory and enforces atomic reservations',t=>{
  const f=fixture(t);const v={nonce:'8'.repeat(64),approvalSha256:'9'.repeat(64),provenanceSha256:'c'.repeat(64)};
  assert.equal(f.ledger.reserve(v),true);assert.equal(f.ledger.reserve(v),false);
  assert.equal(existsSync(join(f.ledgerDirectory,'pending-production.json')),true);
  f.ledger.record(v,prod);assert.equal(existsSync(join(f.ledgerDirectory,'pending-production.json')),false);
  chmodSync(f.ledgerDirectory,0o755);assert.throws(()=>createNonceLedger(f.ledgerDirectory),/private/);
});
test('service runner sends only two credentials to exact fixed Wrangler upload; rejects npm/paths/target; verifies remote main',t=>{
  const f=fixture(t),bin=join(f.root,'bin');mkdirSync(bin);
  const binaries={};for(const n of ['git','gh','wrangler']){binaries[n]=join(bin,n);writeFileSync(binaries[n],'synthetic',{mode:0o700});}
  const observed=[];const credential='synthetic-never-reveal';
  const runner=createServiceRunner({root:f.root,sourceRevision:sha,environment:'prod',binaries,serviceEnv:{HOME:f.root,PATH:bin,CLOUDFLARE_API_TOKEN:'ignored',NODE_OPTIONS:'ignored'},credentials:{CLOUDFLARE_API_TOKEN:credential,CLOUDFLARE_ACCOUNT_ID:'1'.repeat(32)},execute:(program,args,opts)=>{
    observed.push({program,args,env:{...opts.env},stdio:opts.stdio});
    const stdout=args[0]==='remote'?'https://github.com/innosage-llc/innosage-tools.git':args[0]==='ls-remote'?`${main}\trefs/heads/main`:tree;
    return {status:0,stdout};
  }});
  assert.deepEqual(currentMain(runner),{mainRevision:main,mainTree:tree});
  const args=['--no-install','wrangler','pages','deploy',f.artifact,'--project-name','innosage-tools','--branch','main','--commit-hash',sha,'--commit-dirty=false'];
  runner('npx',args);assert.equal(observed.at(-1).env.CLOUDFLARE_API_TOKEN,credential);assert.equal(observed.at(-1).program,binaries.wrangler);
  assert.deepEqual(observed.at(-1).stdio,['ignore','ignore','ignore']);
  assert.ok(observed.slice(0,-1).every(c=>!('CLOUDFLARE_API_TOKEN' in c.env)&&!('NODE_OPTIONS' in c.env)));
  assert.throws(()=>runner('npm',['run','build']),/unapproved executable/);
  assert.throws(()=>runner('npx',args.map(x=>x==='main'?'staging':x)),/unapproved upload/);
  assert.throws(()=>runner('npx',args.map(x=>x===f.artifact?'/tmp/untrusted':x)),/unapproved upload/);
});


test('GO that expires during current main/provider re-read cannot reserve or deploy',async t=>{
  const f=fixture(t);await f.stageAndApprove();let reads=0;
  f.setMain(()=>{if(++reads>=2)f.setNow(f.clock+61000);return {mainRevision:main,mainTree:tree};});
  await assert.rejects(deploy('production',f.options),/expired/);
  assert.equal(f.ledger.has('e'.repeat(64)),false);assert.ok(!f.calls.some(c=>c[0]==='npx'));
});


test('existing verified stage or uncertain staging attempt cannot be replaced by a repeated upload',async t=>{
  const f=fixture(t);const r=await deploy('staging',f.options);assert.equal(r.deploymentId,stage);
  await assert.rejects(f.policy.authorizeCandidate({operation:'staging',sourceRevision:sha}),/already attempted/);
  await assert.rejects(deploy('staging',f.options),/already attempted/);
  assert.equal(f.calls.filter(c=>c[0]==='npx').length,1);
  const g=fixture(t),original=g.options.run;g.options.run=(cmd,args)=>{if(cmd==='npx')throw Error('ambiguous preview upload');return original(cmd,args);};
  await assert.rejects(deploy('staging',g.options),/ambiguous preview upload/);assert.equal(existsSync(join(g.folder,'local-staging-attempt.json')),true);
  await assert.rejects(g.policy.authorizeCandidate({operation:'staging',sourceRevision:sha}),/already attempted/);
  g.options.run=original;await assert.rejects(deploy('staging',g.options),/already attempted/);
  assert.equal(g.calls.filter(c=>c[0]==='npx').length,0);
});


test('post-upload historical same-source preview cannot become new verified receipt',async t=>{
 const f=fixture(t),original=f.options.api;
 const oldStage={id:stage,url:url(stage),environment:'preview',created_on:new Date(f.clock-1000).toISOString(),latest_stage:{status:'success'},deployment_trigger:{metadata:{branch:'staging',commit_hash:sha,commit_dirty:false}}};
 f.options.api=async suffix=>suffix?.includes('env=preview')?[oldStage]:original(suffix);
 await assert.rejects(deploy('staging',f.options),/no unique new provider/);
 assert.equal(existsSync(join(f.folder,'staging-receipt.json')),false);assert.equal(existsSync(join(f.folder,'local-staging-attempt.json')),true);
});


test('private leaf under writable ancestor is rejected by service path guard',t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'tools-ancestry-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const parent=join(dir,'writable'),child=join(parent,'private');mkdirSync(parent);mkdirSync(child,{mode:0o700});chmodSync(parent,0o777);
 assert.throws(()=>assertProtectedAncestry(child,process.getuid()),/ancestor/);chmodSync(parent,0o700);
 assert.doesNotThrow(()=>assertProtectedAncestry(child,process.getuid()));
});


test('crash before ledger completion retains durable provider receipt and global pending marker',async t=>{
 const f=fixture(t);await f.stageAndApprove();
 f.options.localRelease={...f.policy,preflightPromotion:async args=>{const p=await f.policy.preflightPromotion(args);return {...p,recordDeployment:()=>{throw Error('synthetic ledger completion loss');}};}};
 await assert.rejects(deploy('production',f.options),/completion loss/);
 const receipt=JSON.parse(readFileSync(join(f.folder,'production-receipt.json')));assert.equal(receipt.deploymentId,prod);assert.equal(receipt.publication.status,'pending');
 assert.equal(f.ledger.has('f'.repeat(64)),true);assert.throws(()=>f.ledger.readConsumed('e'.repeat(64)),/uncertain/);
 await assert.rejects(resumeProduction(sha,{...f.options,localRelease:f.policy}),/ledger read failed/);
 assert.equal(f.calls.filter(c=>c[0]==='npx').length,1);
});


test('composed protected broker: mock vault → exact adapter → real publisher contract → no-upload publication resume',async t=>{
 const f=fixture(t);await f.stageAndApprove();
 const bin=join(f.root,'bin');mkdirSync(bin);const binaries={};for(const n of ['git','gh','wrangler']){binaries[n]=join(bin,n);writeFileSync(binaries[n],'mock',{mode:0o700});}
 const project='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222',account='1'.repeat(32),secret='SYNTHETIC-BOOTSTRAP-not-secret',token='SYNTHETIC-CLOUDFLARE-not-secret',access='SYNTHETIC-ACCESS-not-secret';
 const versionTag='deploy/production/main/v0.1.1',htmlUrl='https://github.com/innosage-llc/innosage-tools/releases/tag/'+versionTag;
 let tagPushed=false,release,uploads=0,bootstraps=0;const events=[];
 const executor=(program,args,opts)=>{
  const name=program.split('/').at(-1);events.push(name);
  if(name!=='wrangler'){assert.equal(opts.env.CLOUDFLARE_API_TOKEN,undefined);assert.equal(opts.env.CLOUDFLARE_ACCOUNT_ID,undefined);}
  assert.ok(!args.some(a=>a.includes(secret)||a.includes(access)||a.includes(token)));
  let stdout='';
  if(name==='wrangler'){uploads++;assert.equal(opts.env.CLOUDFLARE_API_TOKEN,token);assert.equal(opts.env.CLOUDFLARE_ACCOUNT_ID,account);assert.deepEqual(opts.stdio,['ignore','ignore','ignore']);f.setActive(prod);}
  else if(name==='git'){
    if(args[0]==='remote')stdout='https://github.com/innosage-llc/innosage-tools.git';
    else if(args[0]==='ls-remote')stdout=args.includes('refs/heads/main')?`${main}\trefs/heads/main`:tagPushed?`${'9'.repeat(40)}\trefs/tags/${versionTag}\n${sha}\trefs/tags/${versionTag}^{}`:'';
    else if(args[0]==='rev-parse')stdout=args[1].endsWith('^{tree}')?tree:sha;
    else if(args[0]==='branch')stdout='candidate';
    else if(args[0]==='tag'&&args[1]==='--list')stdout=tagPushed?versionTag:'';
    else if(args[0]==='push')tagPushed=true;
  }else if(name==='gh'){
    assert.notEqual(args[0],'attestation','local signed route must not invoke GH attestation');
    if(args[0]==='api')stdout=args[1]==='--paginate'?(release?JSON.stringify(release):''):'true';
    else if(args[0]==='release'&&args[1]==='create')release={tag_name:versionTag,draft:true,prerelease:false,html_url:htmlUrl,assets:[]};
    else if(args[0]==='release'&&args[1]==='upload')for(const path of args.slice(3,-2)){
      release.assets.push({name:path.split('/').at(-1),state:'uploaded',digest:'sha256:'+sha256(readFileSync(path))});
    }else if(args[0]==='release'&&args[1]==='edit')release.draft=false;
  }
  return {status:0,stdout};
 };
 const request=async (address,init={})=>{
  const u=new URL(address);
  if(u.hostname==='vault.example.invalid'){
    if(u.pathname.endsWith('/login'))return Response.json({tokenType:'Bearer',accessToken:access,expiresIn:900,accessTokenMaxTTL:1800});
    const key=u.pathname.split('/').at(-1);return Response.json({secret:{secretKey:key,secretValue:key==='CLOUDFLARE_API_TOKEN'?token:account,workspace:project,environment:'prod',secretPath:'/release-only',type:'shared'}});
  }
  if(u.hostname==='api.cloudflare.com'){
    assert.equal(init.headers.Authorization,'Bearer '+token);const prefix=`/client/v4/accounts/${account}/pages/projects/innosage-tools`;assert.ok(u.pathname.startsWith(prefix));
    const result=await f.options.api(u.pathname.slice(prefix.length)+u.search);return Response.json({success:true,result});
  }
  if(u.hostname==='api.github.com')return Response.json(release);
  assert.ok([new URL(url(stage)).hostname,new URL(url(prod)).hostname,'innosage.co'].includes(u.hostname));assert.equal(init.headers?.Authorization,undefined);
  const rel=u.pathname==='/tools/'?'index.html':u.pathname.slice('/tools/'.length);return new Response(readFileSync(join(f.artifact,rel)));
 };
 const service=createLocalReleaseService({root:f.root,ledgerDirectory:f.ledgerDirectory,sourceRevision:sha,serviceUid:process.getuid(),agentUid:process.getuid()+1,binaries,serviceEnv:{HOME:f.root,PATH:bin},authConfig:{infisicalOrigin:'https://vault.example.invalid',projectId:project,clientId:client,secretPath:'/release-only',environment:'prod',expectedAccountId:account},trust:f.trust,readBootstrap:()=>{bootstraps++;return secret;},verifyHostIsolation:()=>true,request,execute:executor,verify:async origin=>{
  const {verifyRelease}=await import('./deploy-pages.mjs');return verifyRelease(origin,f.identity,request);
 }});
 assert.deepEqual(await service.submit({operation:'production',sourceRevision:sha}),{status:'OK'});
 assert.equal(uploads,1);assert.equal(release.draft,false);assert.deepEqual(release.assets.map(x=>x.name).sort(),['release-assets.json','release-provenance.json','release.json']);
 assert.equal(f.ledger.readConsumed('e'.repeat(64)).productionDeploymentId,prod);
 await assert.rejects(service.submit({operation:'production',sourceRevision:sha}),/not authorized/);
 assert.deepEqual(await service.submit({operation:'resume-production',sourceRevision:sha}),{status:'OK'});
 assert.equal(uploads,1);assert.equal(bootstraps,2);
});
