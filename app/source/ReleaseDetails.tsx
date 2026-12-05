'use client';

import { useEffect, useState } from 'react';

const repository = 'https://github.com/innosage-llc/innosage-tools';
const linkClass = 'text-zinc-900 underline underline-offset-4 hover:text-orange-700';

type Release = { version: string; sourceRevision: string; assetManifestSha256?: string };

export default function ReleaseDetails() {
  const [release, setRelease] = useState<Release | null | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    async function loadRelease() {
      try {
        const response = await fetch('/tools/release.json', { signal: controller.signal, cache: 'no-store', credentials: 'omit' });
        if (!response.ok) throw new Error('Release metadata unavailable');
        const data = await response.json();
        if (typeof data?.sourceRevision !== 'string' || !/^[a-f0-9]{40}$/.test(data.sourceRevision) ||
            typeof data.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(data.version)) {
          throw new Error('Invalid release metadata');
        }
        setRelease({
          version: data.version,
          sourceRevision: data.sourceRevision,
          assetManifestSha256: /^[a-f0-9]{64}$/.test(data.assetManifestSha256 ?? '') ? data.assetManifestSha256 : undefined,
        });
      } catch {
        if (!controller.signal.aborted) setRelease(null);
      }
    }
    void loadRelease();
    return () => controller.abort();
  }, []);

  return (
    <section className="space-y-3 border-t border-zinc-200 pt-6" aria-labelledby="release-heading">
      <h2 id="release-heading" className="text-xl font-semibold">This release</h2>
      {release ? (
        <>
          <p className="font-medium">Version {release.version}</p>
          <a className={`${linkClass} block break-all font-mono text-sm`} href={`${repository}/commit/${release.sourceRevision}`} aria-label="View exact release source on GitHub">{release.sourceRevision}</a>
          {release.assetManifestSha256 && (
            <div className="space-y-2 pt-2">
              <a className={`${linkClass} block`} href="/tools/release-assets.json" download>Download the asset manifest</a>
              <a className={`${linkClass} block`} href={`${repository}/blob/${release.sourceRevision}/docs/runbooks/tools-deployment.md#verify-the-build`}>Check build provenance with GitHub</a>
            </div>
          )}
        </>
      ) : (
        <p className="text-zinc-700" role="status">{release === null ? 'Release information is unavailable.' : 'Loading release information…'} <a className={linkClass} href={repository}>Browse the source on GitHub.</a></p>
      )}
    </section>
  );
}
