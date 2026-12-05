import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseTag, verifyReleaseTag } from '../app/source/verifyReleaseTag.ts';

const sourceRevision = 'a'.repeat(40);
const tagObject = 'b'.repeat(40);
const release = {
  version: '0.1.19',
  sourceRevision,
  metadataSha256: 'c'.repeat(64),
  assetManifestSha256: 'd'.repeat(64),
  stagingTag: 'deploy/staging/detached/v0.1.19-aaaaaaa',
};
const productionTag = 'deploy/production/main/v0.1.19';

test('use a commit-specific staging tag and reject a stale tag', () => {
  assert.equal(releaseTag(release, true), productionTag);
  assert.equal(releaseTag(release, false), release.stagingTag);
  assert.equal(releaseTag({ ...release, sourceRevision: tagObject }, false), undefined);
  assert.equal(releaseTag({ ...release, stagingTag: undefined }, false), undefined);
});

function github(t, { tag = productionTag, prerelease = false, revision = sourceRevision, missing, wrongDigest = false } = {}) {
  const refPath = `/git/ref/tags/${encodeURIComponent(tag)}`;
  const objectPath = `/git/tags/${tagObject}`;
  const releasePath = `/releases/tags/${encodeURIComponent(tag)}`;
  const responses = {
    [refPath]: { ref: `refs/tags/${tag}`, object: { type: 'tag', sha: tagObject } },
    [objectPath]: { tag, object: { type: 'commit', sha: revision } },
    [releasePath]: { tag_name: tag, draft: false, prerelease, assets: [
      { name: 'release.json', digest: `sha256:${release.metadataSha256}` },
      { name: 'release-assets.json', digest: `sha256:${wrongDigest ? tagObject : release.assetManifestSha256}` },
    ] },
  };
  return t.mock.fn(async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.redirect, 'error');
    const path = url.replace('https://api.github.com/repos/innosage-llc/innosage-tools', '');
    assert.ok(Object.hasOwn(responses, path));
    if ((missing === 'tag' && path === refPath) || (missing === 'release' && path === releasePath)) {
      return new Response(null, { status: 404 });
    }
    return Response.json(responses[path]);
  });
}

test('resolve the annotated tag and require both exact release asset digests', async t => {
  assert.equal((await verifyReleaseTag(release, productionTag, true, github(t))).state, 'verified');
  const mismatch = github(t, { revision: tagObject });
  assert.equal((await verifyReleaseTag(release, productionTag, true, mismatch)).state, 'source-mismatch');
  assert.equal(mismatch.mock.callCount(), 2);
  assert.equal((await verifyReleaseTag(release, productionTag, true, github(t, { wrongDigest: true }))).state, 'build-mismatch');
});

test('keep missing records and staging prereleases distinct', async t => {
  for (const [missing, state] of [['tag', 'no-tag'], ['release', 'no-release']]) {
    assert.equal((await verifyReleaseTag(release, productionTag, true, github(t, { missing }))).state, state);
  }
  assert.equal((await verifyReleaseTag(release, productionTag, true, github(t, { prerelease: true }))).state, 'no-release');
  const tag = release.stagingTag;
  assert.equal((await verifyReleaseTag(release, tag, false, github(t, { tag, prerelease: true }))).state, 'verified');
});
