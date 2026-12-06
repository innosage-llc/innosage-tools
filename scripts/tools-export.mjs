import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const toolDocuments = [
  'index', 'audio-splitter', 'image-joiner', 'lan-share', 'markdown-to-pdf', 'meeting-fixer', 'qrcode',
  'recorder', 'source', 'svg-to-image', 'url-to-qrcode', 'video-scissors', 'video-to-gif', 'visual-remix',
];

export function sha256(bytes, encoding = 'hex') {
  return createHash('sha256').update(bytes).digest(encoding);
}

export function documentPolicy(html, connectToGitHub = false, signal = "") {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes, body]) => body && !/\bsrc\s*=/i.test(attributes))
    .map(([, , body]) => `'sha256-${sha256(body, 'base64')}'`);
  return [
    "default-src 'none'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...new Set(scripts)].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob: data:",
    "font-src 'self'",
    `connect-src 'self' blob:${connectToGitHub ? ' https://api.github.com' : ''}${signal ? ` ${signal}` : ''}`,
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export function applyExportPolicy(directory) {
  const headers = ['https://tools-staging.innosage.co/*\n  X-Robots-Tag: noindex'];
  for (const document of toolDocuments) {
    const file = join(directory, `${document}.html`);
    const html = readFileSync(file, 'utf8');
    const signal = document === 'lan-share' ? (process.env.NEXT_PUBLIC_LAN_SHARE_SIGNAL || 'wss://innosage-tools-lan-share-staging.innosage-draft.workers.dev') : '';
    if (signal && !/^wss?:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(signal)) throw new Error('Invalid LAN Share signaling origin');
    const policy = documentPolicy(html, document === 'source', signal);
    if (!html.includes('<head>')) throw new Error(`Missing head in ${document}.html`);
    // The document retains its policy when a proxy does not preserve Pages headers.
    const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer">`;
    writeFileSync(file, html.replace('<head>', `<head>${meta}`));
    const routes = document === 'index'
      ? ['/', '/tools', '/tools/', '/index.html', '/tools/index.html']
      : [`/${document}`, `/${document}/`, `/tools/${document}`, `/tools/${document}/`, `/${document}.html`, `/tools/${document}.html`];
    const line = `  Content-Security-Policy: ${policy}; frame-ancestors 'none'`;
    if (line.length > 2000) throw new Error(`Pages header too long for ${document}`);
    for (const route of routes) headers.push(`${route}\n${line}\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff`);
  }
  if (headers.length > 100) throw new Error('Too many Pages header rules');
  writeFileSync(join(directory, '_headers'), `${headers.join('\n\n')}\n`);
}

export function makeAssetManifest(directory, release) {
  const files = {};
  for (const entry of readdirSync(directory, { recursive: true }).sort()) {
    const isDocument = toolDocuments.some(document => entry === `${document}.html`);
    const isAsset = /^(?:_next\/static|video-scissors\/ffmpeg)\/.+\.(?:js|css|woff2?|wasm(?:\.gz)?)$/.test(entry);
    if (!isDocument && !isAsset) continue;
    const path = isDocument ? (entry === 'index.html' ? '/tools/' : `/tools/${entry.slice(0, -5)}`) : `/tools/${entry}`;
    files[path] = sha256(readFileSync(join(directory, entry)));
  }
  return { sourceRevision: release.sourceRevision, version: release.version, files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  applyExportPolicy(resolve('out'));
}
