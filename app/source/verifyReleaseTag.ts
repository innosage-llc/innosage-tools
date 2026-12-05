export const repository = 'https://github.com/innosage-llc/innosage-tools';
const api = 'https://api.github.com/repos/innosage-llc/innosage-tools';
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

type GitObject = { type?: string; sha?: string };

export async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export type Release = {
  version: string;
  sourceRevision: string;
  stagingTag?: string;
  buildHash?: string;
  assetManifestSha256?: string;
  metadataSha256?: string;
};

export function readRelease(json: string): Release {
  const data = JSON.parse(json);
  if (typeof data?.sourceRevision !== 'string' || !commitPattern.test(data.sourceRevision) ||
      typeof data.version !== 'string' || !versionPattern.test(data.version)) {
    throw new Error('Invalid release metadata');
  }
  return {
    version: data.version,
    sourceRevision: data.sourceRevision,
    stagingTag: typeof data.stagingTag === 'string' ? data.stagingTag : undefined,
    buildHash: typeof data.buildHash === 'string' && digestPattern.test(data.buildHash) ? data.buildHash : undefined,
    assetManifestSha256: typeof data.assetManifestSha256 === 'string' &&
      digestPattern.test(data.assetManifestSha256) ? data.assetManifestSha256 : undefined,
  };
}

export function releaseTag(release: Release, production: boolean) {
  if (production) return `deploy/production/main/v${release.version}`;
  const suffix = `/v${release.version}-${release.sourceRevision.slice(0, 7)}`;
  const tag = release.stagingTag;
  if (tag?.startsWith('deploy/staging/') && tag.endsWith(suffix)) {
    const branch = tag.slice('deploy/staging/'.length, -suffix.length);
    if (/^[\w-][\w./-]*$/.test(branch) && !branch.includes('..') && !branch.includes('//')) return tag;
  }
}

type TagCheck =
  | { state: 'verified'; url: string }
  | { state: 'no-tag' | 'source-mismatch' | 'no-release' | 'build-mismatch' };

export async function verifyReleaseTag(release: Release, tag: string, production: boolean,
  request: typeof fetch = fetch): Promise<TagCheck> {
  async function get(path: string) {
    const response = await request(api + path, {
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('GitHub release check unavailable');
    return response.json();
  }
  const encodedTag = encodeURIComponent(tag);
  const ref: { ref?: string; object?: GitObject } | null = await get(`/git/ref/tags/${encodedTag}`);
  if (!ref) return { state: 'no-tag' };
  if (ref.ref !== `refs/tags/${tag}` || ref.object?.type !== 'tag' ||
      !commitPattern.test(ref.object.sha ?? '')) return { state: 'source-mismatch' };
  const target: { tag?: string; object?: GitObject } | null = await get(`/git/tags/${ref.object.sha}`);
  if (target?.tag !== tag || target.object?.type !== 'commit' ||
      target.object.sha !== release.sourceRevision) return { state: 'source-mismatch' };
  const published: { tag_name?: string; draft?: boolean; prerelease?: boolean;
    assets?: { name?: string; digest?: string }[] } | null = await get(`/releases/tags/${encodedTag}`);
  if (published?.tag_name !== tag || published.draft !== false || published.prerelease !== !production) {
    return { state: 'no-release' };
  }
  const assets = published.assets ?? [];
  if (!release.metadataSha256 || !release.assetManifestSha256 ||
      !assets.some(asset => asset.name === 'release.json' && asset.digest === `sha256:${release.metadataSha256}`) ||
      !assets.some(asset => asset.name === 'release-assets.json' && asset.digest === `sha256:${release.assetManifestSha256}`)) {
    return { state: 'build-mismatch' };
  }
  return { state: 'verified', url: `${repository}/releases/tag/${tag}` };
}
