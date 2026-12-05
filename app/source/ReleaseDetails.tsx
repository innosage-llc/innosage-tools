'use client';

import { useEffect, useState } from 'react';
import { digest, readRelease, releaseTag, repository, verifyReleaseTag, type Release } from './verifyReleaseTag';

const linkClass = 'text-zinc-900 underline underline-offset-4 hover:text-orange-700';
const checkCopy = {
  'no-tag': 'GitHub has no tag for this build yet.',
  'source-mismatch': 'The GitHub tag does not resolve to the commit shown here.',
  'no-release': 'The tag matches this commit. A GitHub release for this build is pending.',
  'build-mismatch': 'The tag matches this commit. The GitHub build records could not be matched.',
  unavailable: 'GitHub could not be reached. You can retry or open the source commit.',
};

export default function ReleaseDetails() {
  const [release, setRelease] = useState<Release | null | undefined>();
  const [production, setProduction] = useState(false);
  const [check, setCheck] = useState<Awaited<ReturnType<typeof verifyReleaseTag>> | { state: 'checking' | 'unavailable' }>();

  useEffect(() => {
    const controller = new AbortController();
    setProduction(['innosage.co', 'innosage-tools.pages.dev'].includes(window.location.hostname));
    async function loadRelease() {
      try {
        const response = await fetch('/tools/release.json', { signal: controller.signal, cache: 'no-store', credentials: 'omit' });
        if (!response.ok) throw new Error('Release metadata unavailable');
        const bytes = await response.arrayBuffer();
        const data = readRelease(new TextDecoder().decode(bytes));
        if (globalThis.crypto?.subtle) data.metadataSha256 = await digest(bytes);
        if (!controller.signal.aborted) setRelease(data);
      } catch {
        if (!controller.signal.aborted) setRelease(null);
      }
    }
    void loadRelease();
    return () => controller.abort();
  }, []);

  const tag = release && releaseTag(release, production);
  async function checkGitHub() {
    if (!release || !tag) return;
    setCheck({ state: 'checking' });
    try {
      const result = await verifyReleaseTag(release, tag, production);
      if (result.state !== 'verified') {
        setCheck(result);
        return;
      }
      const manifest = await fetch('/tools/release-assets.json', { cache: 'no-store', credentials: 'omit',
        signal: AbortSignal.timeout(8000) });
      const matches = manifest.ok && await digest(await manifest.arrayBuffer()) === release.assetManifestSha256;
      setCheck(matches ? result : { state: 'build-mismatch' });
    } catch {
      setCheck({ state: 'unavailable' });
    }
  }

  return (
    <section className="space-y-3 border-t border-zinc-200 pt-6" aria-labelledby="release-heading">
      <h2 id="release-heading" className="text-xl font-semibold">This release</h2>
      {release ? (
        <>
          <p className="font-medium">Version {release.version}</p>
          <a className={`${linkClass} block break-all font-mono text-sm`} href={`${repository}/commit/${release.sourceRevision}`} aria-label="View exact release source on GitHub">{release.sourceRevision}</a>
          <div className="space-y-2">
            {tag ? (
              <>
                <p className="break-all font-mono text-sm">{tag}</p>
                {!production && <p className="text-sm text-zinc-700">This page checks the staging tag for this build.</p>}
                <button type="button" onClick={checkGitHub} disabled={check?.state === 'checking'}
                  className="rounded-md border border-zinc-300 px-3 py-2 text-sm font-medium hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
                  aria-describedby="github-check-info">
                  Check GitHub release
                </button>
                <p id="github-check-info" className="text-sm text-zinc-700">This contacts GitHub to check the displayed tag and release records.</p>
                <div role="status" className="text-sm text-zinc-700">
                  {check?.state === 'checking' && 'Checking GitHub…'}
                  {check?.state === 'verified' && (
                    <>
                      <p>The GitHub tag resolves to this commit and both release record digests match.</p>
                      <a className={linkClass} href={check.url}>{production ? 'View verified GitHub Release' : 'View verified staging prerelease'}</a>
                    </>
                  )}
                  {check && check.state !== 'checking' && check.state !== 'verified' && checkCopy[check.state]}
                </div>
              </>
            ) : <p className="text-sm text-zinc-700">A staging tag is unavailable for this build.</p>}
          </div>
          {release.assetManifestSha256 && (
            <div className="space-y-2 pt-2">
              <a className={`${linkClass} block`} href="/tools/release-assets.json" download>Download the asset manifest</a>
              <a className={`${linkClass} block`} href={`${repository}/blob/${release.sourceRevision}/docs/runbooks/tools-deployment.md#verify-the-build`}>Check build provenance with GitHub</a>
            </div>
          )}
          {release.buildHash && release.assetManifestSha256 && (
            <details className="text-sm text-zinc-700">
              <summary className="cursor-pointer font-medium">Build digests</summary>
              <dl className="space-y-2 pt-2">
                <div><dt>Build SHA-256</dt><dd className="break-all font-mono">{release.buildHash}</dd></div>
                <div><dt>Signed asset manifest SHA-256</dt><dd className="break-all font-mono">{release.assetManifestSha256}</dd></div>
              </dl>
            </details>
          )}
        </>
      ) : (
        <p className="text-zinc-700" role="status">{release === null ? 'Release information is unavailable.' : 'Loading release information…'} <a className={linkClass} href={repository}>Browse the source on GitHub.</a></p>
      )}
    </section>
  );
}
