#!/usr/bin/env node
// Offline public record verifier. Supply a separately obtained, independently
// pinned staging-signer SPKI PEM; a key bundled by the release is not trust.
import { lstatSync, readFileSync } from 'node:fs';
import { verifyPublishedLocalProvenance } from './deploy-local-provenance.mjs';

const [keyFile, provenanceFile, releaseFile, assetsFile, ...extra] = process.argv.slice(2);
if (!keyFile || !provenanceFile || !releaseFile || !assetsFile || extra.length) {
  process.stderr.write('Usage: node scripts/deploy-local-verify.mjs <independently-pinned-SPKI.pem> <provenance.json> <release.json> <release-assets.json>\n');
  process.exitCode = 1;
} else {
  function readBounded(file, limit) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > limit) throw Error('Expected a bounded regular verification input.');
    const bytes = readFileSync(file);
    if (bytes.length > limit) throw Error('Verification input exceeds size limit.');
    return bytes;
  }
  try {
    const result = verifyPublishedLocalProvenance({ publicKey: readBounded(keyFile, 4096).toString('utf8'),
      envelopeBytes: readBounded(provenanceFile, 64 * 1024 + 1), releaseRecordBytes: readBounded(releaseFile, 4 * 1024 * 1024),
      assetManifestBytes: readBounded(assetsFile, 4 * 1024 * 1024) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.stderr.write('Signed published records only. Independently verify listed served assets; framed whole-artifact, gate/hosted checks, owner approval and production identity require additional retained evidence.\n');
  } catch (error) {
    const message = error instanceof Error && error.message.startsWith('Local provenance:') ? error.message : 'Invalid or unavailable verification input.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
