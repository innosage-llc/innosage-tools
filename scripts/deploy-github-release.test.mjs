import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { annotatedTag, createReleasePublisher } from './deploy-github-release.mjs';
import { sha256 } from './tools-export.mjs';

const sha = 'a'.repeat(40);
const tag = 'deploy/production/main/v1.0.0';
const ref = 'refs/tags/' + tag;
const annotatedRef = 'b'.repeat(40) + '\t' + ref + '\n' + sha + '\t' + ref + '^{}';

test('release tag requires the peeled commit and rejects lightweight or conflicting tags', () => {
  assert.equal(annotatedTag(() => '', tag, sha), false);
  assert.equal(annotatedTag(() => annotatedRef, tag, sha), true);
  assert.throws(() => annotatedTag(() => sha + '\t' + ref, tag, sha), /must be annotated/);
  assert.throws(() => annotatedTag(() => annotatedRef, tag, 'c'.repeat(40)), /exact candidate/);
});

function fixture(t) {
  const artifact = mkdtempSync(join(tmpdir(), 'tools-release-test-'));
  t.after(() => rmSync(artifact, { recursive: true, force: true }));
  const receipt = { tag, sourceRevision: sha, version: '1.0.0', buildHash: 'b'.repeat(64),
    configHash: 'c'.repeat(64), stagingTag: 'deploy/staging/main/v1.0.0-aaaaaaa',
    assetManifestSha256: sha256('{}'), environment: 'production', deploymentId: 'test',
    url: 'https://test.innosage-tools.pages.dev' };
  const files = { 'release.json': JSON.stringify(receipt), 'release-assets.json': '{}' };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(artifact, name), bytes);
  const htmlUrl = 'https://github.com/innosage-llc/innosage-tools/releases/tag/' + tag;
  const release = { tag_name: tag, prerelease: false, draft: true, assets: [], html_url: htmlUrl };
  const mutations = [];
  let fail = true;
  const run = (cmd, args) => {
    if (cmd === 'git') return annotatedRef;
    if (args[0] === 'api') return args[1] === '--paginate' ? JSON.stringify(release) : 'true';
    if (args[0] === 'attestation') return '';
    mutations.push(args[1]);
    if (args[1] === 'upload') {
      for (const [name, bytes] of Object.entries(files).filter(([name]) => args.includes(join(artifact, name)))) {
        release.assets.push({ name, state: 'uploaded', digest: 'sha256:' + sha256(bytes) });
        if (fail) {
          fail = false;
          throw new Error('interrupted upload');
        }
      }
    }
    if (args[1] === 'edit') release.draft = false;
  };
  const request = async url => new URL(url).hostname === 'api.github.com'
    ? Response.json(release) : new Response(files[new URL(url).pathname.split('/').at(-1)]);
  const publisher = createReleasePublisher(run, request);
  return { publisher, artifact, receipt, release, mutations, htmlUrl, origins: [receipt.url] };
}

test('publication resumes a partially uploaded draft and safely reuses the public release', async t => {
  const f = fixture(t);
  f.publisher.preflight({ artifact: f.artifact, identity: f.receipt, tag });
  await assert.rejects(f.publisher.publish(f), /interrupted upload/);
  assert.equal(f.release.draft, true);
  assert.equal(f.release.assets.length, 1);
  assert.deepEqual(await f.publisher.publish(f), { status: 'published', url: f.htmlUrl });
  assert.deepEqual(await f.publisher.publish(f), { status: 'published', url: f.htmlUrl });
  assert.deepEqual(f.mutations, ['upload', 'upload', 'edit']);
  assert.equal(f.release.assets.length, 2);
});

test('a conflicting GitHub asset aborts preflight and publication without mutations', async t => {
  const f = fixture(t);
  f.release.assets = [{ name: 'release.json', state: 'uploaded', digest: 'sha256:wrong' }];
  assert.throws(() => f.publisher.preflight({ artifact: f.artifact, identity: f.receipt, tag }), /differs/);
  await assert.rejects(f.publisher.publish(f), /differs/);
  assert.deepEqual(f.mutations, []);
});
