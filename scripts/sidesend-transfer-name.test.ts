import test from "node:test";
import assert from "node:assert/strict";
import { validBasename, suggestedBasename } from "../app/sidesend/transfer-name.ts";

test("portable basenames are preserved byte-for-byte", () => {
  for (const name of ["会议 Notes.V2.TaR.Gz", "  budget  2026.XLSX", ".gitignore", "Cafe\u0301.📷.HEIC", "👩‍💻", "no extension"]) {
    assert.ok(validBasename(name));
    for (const platform of ["MacIntel", "Win32", "Linux"]) assert.equal(suggestedBasename(name, platform), name);
  }
});

test("paths and unsafe display controls fail closed, rather than laundering a basename", () => {
  for (const name of ["", ".", "..", "x/y", "x\\y", "\u202Egpj", "file\0.txt", "\ud800"]) assert.equal(validBasename(name), false);
});

test("exceptions are independent of original name; preserve legitimate POSIX punctuation", () => {
  assert.equal(suggestedBasename("CON.txt", "Win32"), "_CON.txt");
  assert.equal(suggestedBasename("a:b?.mp4", "Win32"), "a_b_.mp4");
  assert.equal(suggestedBasename("a:b?.mp4", "MacIntel"), "a:b?.mp4");
  assert.equal(suggestedBasename("report.txt. ", "Win32"), "report.txt");
  assert.equal(suggestedBasename("demo.ExE. ", "Win32"), "demo.ExE.download");
  assert.ok(suggestedBasename("demo.ExE. ", "MacIntel").endsWith(".download"));
  assert.ok(new TextEncoder().encode(suggestedBasename("📷".repeat(61)+".command","MacIntel")).length <= 255);
});
