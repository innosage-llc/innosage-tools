import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const html = await readFile(resolve("out/index.html"), "utf8");
const canonicalUrl = "https://innosage.co/tools";

assert.match(
  html,
  /<title>Free Browser Developer Tools \| InnoSage<\/title>/,
  "The /tools page must have its own descriptive title.",
);
assert.match(
  html,
  new RegExp(
    `<link rel="canonical" href="${canonicalUrl.replaceAll("/", "\\/")}"`,
  ),
  "The /tools page must declare the production canonical URL.",
);
assert.match(
  html,
  /<meta property="og:type" content="website"/,
  "The /tools page must expose Open Graph metadata.",
);
assert.match(
  html,
  new RegExp(
    `<meta property="og:url" content="${canonicalUrl.replaceAll("/", "\\/")}"`,
  ),
  "The Open Graph URL must match the canonical URL.",
);
assert.doesNotMatch(
  html,
  /href="\/tools\/tools(?:["/#?])/,
  "The DevTools home link must not repeat the base path.",
);

const jsonLdBlocks = [
  ...html.matchAll(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
  ),
].map((match) => JSON.parse(match[1]));
const collectionPage = jsonLdBlocks.find(
  (block) => block["@type"] === "CollectionPage",
);
const faqPage = jsonLdBlocks.find((block) => block["@type"] === "FAQPage");

assert.ok(
  collectionPage,
  "The /tools page must publish CollectionPage JSON-LD.",
);
assert.equal(collectionPage.url, canonicalUrl);
assert.equal(collectionPage.mainEntity?.["@type"], "ItemList");
assert.equal(collectionPage.mainEntity?.numberOfItems, 13);
assert.equal(collectionPage.mainEntity?.itemListElement?.length, 13);
assert.ok(
  collectionPage.mainEntity.itemListElement.some(
    (entry) => entry.item.url === `${canonicalUrl}/visual-remix`,
  ),
);

assert.ok(
  collectionPage.mainEntity.itemListElement.some(
    (entry) =>
      entry.item.name === "Video Scissors" &&
      entry.item.url === `${canonicalUrl}/video-scissors`,
  ),
  "Video Scissors must be discoverable as a real tool in the structured collection.",
);
assert.match(
  html,
  /href="\/tools\/video-scissors"/,
  "The public tools directory must link to Video Scissors.",
);

assert.ok(faqPage, "The /tools page must publish FAQPage JSON-LD.");
assert.equal(faqPage.url, canonicalUrl);
assert.equal(faqPage.mainEntity?.length, 4);

assert.equal(
  html.match(/<h1(?:\s|>)/g)?.length,
  1,
  "The /tools page must contain exactly one H1.",
);
assert.equal(
  html.match(/<h2(?:\s|>)/g)?.length,
  3,
  "The /tools page must use question-led H2 section headings.",
);
assert.equal(
  html.match(/<h3(?:\s|>)/g)?.length,
  13,
  "Each listed tool must use an H3 heading under the collection section.",
);

assert.match(
  html,
  /<h1[^>]*>What free browser developer tools can you use\?<\/h1>/,
  "The /tools H1 must be a direct, question-led query.",
);
assert.match(
  html,
  /Maintained and reviewed by InnoSage/,
  "The /tools page must expose visible ownership and review information.",
);

console.log("SEO contract verified for out/index.html");
const remix = await readFile(resolve("out/visual-remix.html"), "utf8");
assert.match(
  remix,
  /<link rel="canonical" href="https:\/\/innosage.co\/tools\/visual-remix"/,
);
assert.match(remix, /<title>Visual Remix/);
assert.equal(remix.match(/<h1(?:\s|>)/g)?.length, 1);
assert.match(html, /href="\/tools\/visual-remix"/);
console.log("Visual Remix discovery and canonical verified.");

const videoScissors = await readFile(resolve("out/video-scissors.html"), "utf8");
assert.match(videoScissors, /<title>Video Scissors/);
assert.match(
  videoScissors,
  /<link rel="canonical" href="https:\/\/innosage.co\/tools\/video-scissors"/,
);
assert.match(videoScissors, /Export PNG Frame/);
assert.match(
  videoScissors,
  /href="https:\/\/video-scissors-mcp-d\.innosage-draft\.workers\.dev\/tools\/video-scissors"/,
  "Public Video Scissors must link to the separate MCP-enabled production editor.",
);

console.log("Video Scissors discovery, frame export and canonical verified.");

const qr = await readFile(resolve("out/qrcode.html"), "utf8");
assert.match(qr, /<title>Text to QR Code/);
assert.match(qr, /<meta name="robots" content="noindex, follow"/);
assert.match(qr, /<meta name="referrer" content="no-referrer"/);
assert.match(html, /href="\/tools\/qrcode"/);
assert.ok(collectionPage.mainEntity.itemListElement.some(
  (entry) => entry.item.url === `${canonicalUrl}/qrcode`,
));
console.log("Text to QR Code discovery and privacy metadata verified.");

const transfer = await readFile(resolve("out/lan-share.html"), "utf8");
assert.match(transfer, /<h1[^>]*>扫码互传<\/h1>/);
assert.match(html, /href="\/tools\/lan-share"/);
assert.ok(collectionPage.mainEntity.itemListElement.some(
  (entry) => entry.item.name === "QR File Transfer · 扫码互传" &&
    entry.item.url === `${canonicalUrl}/lan-share`,
));
console.log("QR File Transfer discovery and page name verified.");

const photoRestore = await readFile(resolve("out/photo-restore.html"), "utf8");
assert.match(photoRestore, /<link rel="canonical" href="https:\/\/innosage.co\/tools\/photo-restore"/);
assert.match(html, /href="\/tools\/photo-restore"/);
assert.ok(collectionPage.mainEntity.itemListElement.some(entry => entry.item.url === canonicalUrl + '/photo-restore'));
console.log('Photo Restore review discovery and canonical verified.');
