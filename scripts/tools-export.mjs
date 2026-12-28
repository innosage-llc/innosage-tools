import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDE_SEND_PRODUCTION_ORIGIN, SIDE_SEND_STAGING_ORIGIN, SIDE_SEND_STAGING_ALIAS } from '../lib/sidesend-sites.mjs';
const sideSendFrames = [SIDE_SEND_STAGING_ORIGIN, SIDE_SEND_STAGING_ALIAS, SIDE_SEND_PRODUCTION_ORIGIN]
  .map(site => site + '/tools/sidesend-link/').join(' ');

const sideSendVersion = JSON.parse(readFileSync(new URL('../extensions/sidesend-host/manifest.json', import.meta.url), 'utf8')).version;
if (!/^\d+\.\d+\.\d+$/.test(sideSendVersion)) throw new Error('Invalid SideSend host version');
export const sideSendBundles = new Set([
  'sidesend-host-' + sideSendVersion + '.zip',
  'sidesend-lan-mac-0.3.5.zip',
  'sidesend-host-0.3.5.cmd',
  'sidesend-lan-mac-prod-0.3.5.zip',
  'sidesend-host-prod-0.3.5.cmd',
]);

export const photoRestoreAssets = new Set([
  'photo-restore-engine/worker.mjs', 'photo-restore-engine/finish.mjs',
  'photo-restore-engine/ONNX-RUNTIME-LICENSE.txt', 'photo-restore-engine/ONNX-RUNTIME-THIRD-PARTY-NOTICES.txt',
  'photo-restore-engine/runtime/ort.webgpu.min.mjs',
  'photo-restore-engine/runtime/ort-wasm-simd-threaded.asyncify.mjs',
  'photo-restore-engine/runtime/ort-wasm-simd-threaded.asyncify.wasm.gz',
]);
export const toolDocuments = [
  'index', 'audio-splitter', 'image-joiner', 'lan-share', 'markdown-to-pdf', 'meeting-fixer', 'qrcode',
  'photo-restore', 'recorder', 'sidesend', 'source', 'svg-to-image', 'url-to-qrcode', 'video-scissors', 'video-to-gif', 'visual-remix',
];

export function sha256(bytes, encoding = 'hex') {
  return createHash('sha256').update(bytes).digest(encoding);
}

export function documentPolicy(html, connectToGitHub = false, sideSend = false) {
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
    `connect-src 'self' blob:${connectToGitHub ? ' https://api.github.com' : ''}${sideSend ? ' wss://innosage-sidesend-staging.innosage-draft.workers.dev http://sidesend.local:48862' : ''}`,
    ...(sideSend ? [`frame-src ${sideSendFrames}`] : []),
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export function applyExportPolicy(directory) {
  makeAssetManifest(directory,{sourceRevision:'verify-export',version:'verify-export'});
  const headers = ['https://tools-staging.innosage.co/*\n  X-Robots-Tag: noindex'];
  for (const document of toolDocuments) {
    const file = join(directory, `${document}.html`);
    const html = readFileSync(file, 'utf8');
    const policy = documentPolicy(html, document === 'source', document === 'sidesend');
    if (!html.includes('<head>')) throw new Error(`Missing head in ${document}.html`);
    // The document retains its policy when a proxy does not preserve Pages headers.
    const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer">`;
    writeFileSync(file, html.replace('<head>', `<head>${meta}`));
    const routes = document === 'index'
      ? ['/', '/tools', '/tools/', '/index.html', '/tools/index.html']
      : ['photo-restore', 'image-joiner'].includes(document)
      // These disjoint prefixes cover slash and HTML aliases without exceeding
      // the 100-rule Pages limit; the Photo Restore prefix also covers its local worker.
      ? [`/${document}*`, `/tools/${document}*`]
      : [`/${document}`, `/${document}/`, `/tools/${document}`, `/tools/${document}/`, `/${document}.html`, `/tools/${document}.html`];
    const line = `  Content-Security-Policy: ${policy}; frame-ancestors 'none'`;
    if (line.length > 2000) throw new Error(`Pages header too long for ${document}`);
    for (const route of routes) headers.push(`${route}\n${line}\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff`);
  }
  for (const launcher of sideSendBundles) if (launcher.startsWith('sidesend-lan-mac-') || launcher.endsWith('.cmd')) {
    const mime = launcher.endsWith('.zip') ? 'application/zip' : 'application/octet-stream';
    for (const prefix of ['', '/tools']) {
      headers.push(`${prefix}/${launcher}\n  Content-Type: ${mime}\n  Content-Disposition: attachment; filename="${launcher}"\n  X-Content-Type-Options: nosniff`);
    }
  }
  for (const prefix of ['', '/tools']) {
    headers.push(`${prefix}/sidesend-link/bridge-sw.js\n  Content-Type: text/javascript; charset=utf-8\n  Cache-Control: no-cache\n  X-Content-Type-Options: nosniff`);
  }
  if (headers.length > 100) throw new Error('Too many Pages header rules');
  writeFileSync(join(directory, '_headers'), `${headers.join('\n\n')}\n`);
}

export function makeAssetManifest(directory, release) {
  const files = {};
  for (const entry of readdirSync(directory, { recursive: true }).sort()) {
    if (/^sidesend-(?:host|lan-mac|lan-windows)-(?:prod-)?\d+\.\d+\.\d+\.(?:zip|command|cmd)$/.test(entry) && !sideSendBundles.has(entry)) {
      throw new Error('Unexpected stale SideSend package in export: ' + entry);
    }
    const isDocument = toolDocuments.some(document => entry === `${document}.html`);
    const isAsset = entry === 'sidesend-link/bridge-sw.js' || sideSendBundles.has(entry) || /^(?:_next\/static|video-scissors\/ffmpeg)\/.+\.(?:js|css|woff2?|wasm(?:\.gz)?)$/.test(entry);
    const photoRestoreAsset = photoRestoreAssets.has(entry);
    if (/^photo-restore-engine\//.test(entry)&&!photoRestoreAsset&&!['photo-restore-engine/runtime'].includes(entry)) throw new Error('Unexpected asset in Photo Restore; weights must not be published: '+entry);
    if (!isDocument && !isAsset && !photoRestoreAsset) continue;
    const path = isDocument ? (entry === 'index.html' ? '/tools/' : `/tools/${entry.slice(0, -5)}`) : `/tools/${entry}`;
    files[path] = sha256(readFileSync(join(directory, entry)));
  }
  return { sourceRevision: release.sourceRevision, version: release.version, files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  applyExportPolicy(resolve('out'));
}
