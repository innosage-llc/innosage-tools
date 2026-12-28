import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { sha256 } from './tools-export.mjs';
import { localEnvelopeDigest, parseLocalEnvelope, verifyPublishedLocalProvenance } from './deploy-local-provenance.mjs';

const REPO = 'innosage-llc/innosage-tools';
const WORKFLOW = REPO + '/.github/workflows/deploy-tools.yml';
const ASSETS = ['release.json', 'release-assets.json'];

export function annotatedTag(run, tag, sha) {
  const ref = `refs/tags/${tag}`;
  const lines = run('git', ['ls-remote', '--tags', 'origin', ref, `${ref}^{}`], true).split('\n');
  if (!lines.some(Boolean)) return false;
  if (!lines.includes(`${sha}\t${ref}^{}`)) {
    throw new Error('The remote release tag must be annotated and point to the exact candidate commit.');
  }
  return true;
}

export function releaseRecords(artifact, identity) {
  const bytes = new Map(ASSETS.map(name => [name, readFileSync(join(artifact, name))]));
  const release = JSON.parse(bytes.get('release.json'));
  for (const field of ['sourceRevision', 'version', 'buildHash', 'configHash', 'stagingTag', 'assetManifestSha256']) {
    if (!release[field] || release[field] !== identity[field]) throw new Error(`Retained release record differs at ${field}.`);
  }
  if (sha256(bytes.get('release-assets.json')) !== identity.assetManifestSha256) {
    throw new Error('Retained asset manifest digest differs from the verified receipt.');
  }
  return bytes;
}

export function createReleasePublisher(run, request = fetch, localProof) {
  const provenanceName = 'release-provenance.json';
  let proofBytes;
  let localEnvelope;
  if (localProof !== undefined) {
    if (!Buffer.isBuffer(localProof?.bytes)) throw new Error('Verified local provenance bytes are required.');
    proofBytes = Buffer.from(localProof.bytes);
    localEnvelope = parseLocalEnvelope(proofBytes);
    if (localEnvelopeDigest(localEnvelope) !== localProof.digest) throw new Error('Local provenance digest differs.');
  }
  function recordsFor(artifact, identity) {
    const records = releaseRecords(artifact, identity);
    if (localEnvelope) {
      const p = localEnvelope.payload;
      if (p.kind !== 'innosage.tools.local-staging/v1' ||
          ['sourceRevision', 'version', 'buildHash', 'configHash', 'stagingTag', 'assetManifestSha256'].some(field => p[field] !== identity[field]) ||
          p.releaseRecordSha256 !== sha256(records.get('release.json'))) throw new Error('Local provenance does not match retained records.');
      verifyPublishedLocalProvenance({envelopeBytes:proofBytes,publicKey:localProof.publicKey,releaseRecordBytes:records.get('release.json'),assetManifestBytes:records.get('release-assets.json')});
      records.set(provenanceName, proofBytes);
    }
    return records;
  }
  const gh = (...args) => run('gh', [...args, '--repo', REPO]);
  const api = (...args) => run('gh', ['api', ...args], true);
  const attest = (artifact, sha) => gh('attestation', 'verify', join(artifact, 'release-assets.json'),
    '--signer-workflow', WORKFLOW, '--source-digest', sha, '--deny-self-hosted-runners');
  const find = tag => {
    const result = api('--paginate', `repos/${REPO}/releases?per_page=100`,
      '--jq', `.[] | select(.tag_name == ${JSON.stringify(tag)})`);
    return result ? JSON.parse(result) : null;
  };
  function checkAssets(release, records, prerelease, tag) {
    if (release.tag_name !== tag || release.prerelease !== prerelease) {
      throw new Error('GitHub release tag or prerelease status differs from the verified deployment.');
    }
    for (const asset of release.assets) {
      if (!records.has(asset.name)) continue;
      if (asset.state !== 'uploaded' || asset.digest !== `sha256:${sha256(records.get(asset.name))}`) {
        throw new Error(`GitHub release asset ${asset.name} differs from the retained artifact.`);
      }
    }
    return [...records.keys()].filter(name => !release.assets.some(asset => asset.name === name));
  }
  return {
    preflight({ artifact, identity, tag, prerelease = false }) {
      const records = recordsFor(artifact, identity);
      if (localEnvelope) { if (prerelease) throw new Error('Local signed production provenance is not a legacy staging prerelease.'); }
      else attest(artifact, identity.sourceRevision);
      if (api(`repos/${REPO}`, '--jq', '.permissions.push') !== 'true') {
        throw new Error('GitHub release publication requires write access to innosage-tools.');
      }
      if (annotatedTag(run, tag, identity.sourceRevision)) {
        const existing = find(tag);
        if (existing && checkAssets(existing, records, prerelease, tag).length && !existing.draft) {
          throw new Error('The published GitHub Release is missing verified assets.');
        }
      }
    },

    async publish({ artifact, receipt, origins, assertActive = async () => {} }) {
      const { tag, sourceRevision, version, deploymentId, url } = receipt;
      const prerelease = receipt.environment === 'staging';
      const records = recordsFor(artifact, receipt);
      if (localEnvelope && receipt.localProvenance !== localProof.digest) throw new Error('Local release receipt does not bind its signed provenance.');
      for (const origin of origins) {
        for (const [name, bytes] of records) {
          // Local proof is generated after staging readback, outside immutable public out/.
          if (name === provenanceName) continue;
          const response = await request(new URL(`/tools/${name}`, origin), {
            signal: AbortSignal.timeout(30_000), cache: 'no-store',
          });
          if (!response.ok || !bytes.equals(Buffer.from(await response.arrayBuffer()))) {
            throw new Error(`Served ${name} does not match the retained release at ${origin}.`);
          }
        }
      }
      await assertActive();
      if (!annotatedTag(run, tag, sourceRevision)) {
        if (prerelease) throw new Error('Staging publication requires the existing verified staging tag.');
        if (run('git', ['tag', '--list', tag], true)) {
          if (run('git', ['cat-file', '-t', `refs/tags/${tag}`], true) !== 'tag' ||
              run('git', ['rev-parse', `refs/tags/${tag}^{commit}`], true) !== sourceRevision) {
            throw new Error('The local release tag must be annotated and point to the exact candidate commit.');
          }
        } else {
          run('git', ['tag', '-a', tag, '-m', `Verified production deployment ${deploymentId}`, sourceRevision]);
        }
        run('git', ['push', 'origin', `refs/tags/${tag}`]);
        if (!annotatedTag(run, tag, sourceRevision)) throw new Error('The pushed release tag could not be verified.');
      }

      let release = find(tag);
      if (!release) {
        const directory = mkdtempSync(join(tmpdir(), 'tools-github-release-'));
        try {
          const notes = join(directory, 'notes.md');
          writeFileSync(notes, [
            `Verified ${receipt.environment} deployment of InnoSage Tools v${version}.`,
            '', `- Source commit: \`${sourceRevision}\``, `- Build SHA-256: \`${receipt.buildHash}\``,
            `- Signed asset manifest SHA-256: \`${receipt.assetManifestSha256}\``,
            `- [Deployed release record](${url}/tools/release.json)`,
            localEnvelope ? `- Local Ed25519 staging provenance (release-provenance.json): \`${localProof.digest}\`. Verify with the independently pinned InnoSage release signer key.`
              : `- [GitHub artifact attestation (JSON)](https://api.github.com/repos/${REPO}/attestations/sha256:${receipt.assetManifestSha256})`,
            `- [Verify this build](https://github.com/${REPO}/blob/${sourceRevision}/docs/runbooks/tools-deployment.md#verify-the-build)`, '',
          ].join('\n'));
          gh('release', 'create', tag, '--verify-tag', '--draft', '--latest=false',
            ...(prerelease ? ['--prerelease'] : []),
            '--title', `InnoSage Tools v${version}${prerelease ? ' (staging)' : ''}`, '--notes-file', notes);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
        release = find(tag);
        if (!release) throw new Error('The GitHub Release draft could not be read back.');
      }

      const missing = checkAssets(release, records, prerelease, tag);
      if (release.draft) {
        if (missing.length) {
          const temporary = proofBytes && missing.includes(provenanceName) ? mkdtempSync(join(tmpdir(), 'tools-local-provenance-')) : null;
          try {
            if (temporary) writeFileSync(join(temporary, provenanceName), proofBytes, { mode: 0o600 });
            gh('release', 'upload', tag, ...missing.map(name => join(name === provenanceName ? temporary : artifact, name)));
          } finally { if (temporary) rmSync(temporary, { recursive: true, force: true }); }
        }
        release = find(tag);
        if (!release || checkAssets(release, records, prerelease, tag).length) {
          throw new Error('The GitHub Release draft is missing verified assets.');
        }
        await assertActive();
        if (release.draft) gh('release', 'edit', tag, '--draft=false', `--latest=${!prerelease}`);
      } else if (missing.length) {
        throw new Error('The published GitHub Release is missing verified assets.');
      }

      const expectedUrl = `https://github.com/${REPO}/releases/tag/${tag}`;
      const endpoint = `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await setTimeout(attempt * 1000);
        const response = await request(endpoint, { signal: AbortSignal.timeout(30_000), cache: 'no-store' });
        if (!response.ok) continue;
        const publicRelease = await response.json();
        if (publicRelease.draft === false && publicRelease.html_url === expectedUrl &&
            !checkAssets(publicRelease, records, prerelease, tag).length) {
          return { status: 'published', url: expectedUrl };
        }
      }
      throw new Error('The verified release could not be confirmed in the public GitHub API.');
    },
  };
}
