import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import jsQR from "jsqr";
import pngjs from "pngjs";
import { chromium } from "playwright";

const origin = process.env.QR_TEST_ORIGIN || "http://127.0.0.1:8797";
const label = "Text to share";

function decoded(buffer) {
  const { data, width, height } = pngjs.PNG.sync.read(buffer);
  return jsQR(new Uint8ClampedArray(data), width, height)?.data;
}

function documentBox(locator) {
  return locator.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: x + window.scrollX, y: y + window.scrollY, width, height };
  });
}

async function verifyCode(page, expected) {
  await page.waitForFunction((value) => document.querySelector("#qr-text")?.value === value, expected);
  const image = page.getByRole("img", { name: "QR code for the entered text" });
  assert.equal(decoded(await image.screenshot()), expected);
}

test("both QR tools use the same UI and preserve their own payloads", async () => {
  const browser = await chromium.launch(process.env.QR_TEST_CHROME_CHANNEL
    ? { channel: process.env.QR_TEST_CHROME_CHANNEL } : {});
  try {
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(origin + "/tools/");
    await page.getByRole("link", { name: /Text to QR Code/ }).click();
    await page.waitForURL(origin + "/tools/qrcode");
    await page.getByRole("banner").getByRole("link", { name: "DevTools" }).waitFor();
    const field = page.getByRole("textbox", { name: label });
    const copy = page.getByRole("button", { name: "Copy text" });
    const download = page.getByRole("button", { name: "Download PNG" });
    assert.equal(await field.inputValue(), "");
    assert.equal(await copy.isDisabled(), true);
    assert.equal(await download.isDisabled(), true);
    await page.getByText("Your QR code will appear here.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Clear" }).count(), 0);

    await context.setOffline(true);
    const pasted = "  你好 👋\nhttps://example.com/a?x=1#b  ";
    await page.evaluate((value) => navigator.clipboard.writeText(value), pasted);
    await field.focus();
    await page.keyboard.press("ControlOrMeta+v");
    await verifyCode(page, pasted);
    await page.evaluate(() => navigator.clipboard.writeText("placeholder"));
    await copy.click();
    await page.getByRole("button", { name: "Copied" }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), pasted);
    const [save] = await Promise.all([page.waitForEvent("download"), download.click()]);
    assert.equal(save.suggestedFilename(), "text-qr-code.png");
    assert.equal(decoded(await readFile(await save.path())), pasted);

    await field.fill("🙂".repeat(3000));
    await page.getByText("Try a shorter version.", { exact: false }).waitFor();
    assert.equal(await download.isDisabled(), true);
    await field.fill("");
    assert.equal(await copy.isDisabled(), true);
    assert.equal(await download.isDisabled(), true);
    await context.setOffline(false);

    const unicode = "中文 +/% #? 😀\nspace ";
    const bare = process.env.QR_TEST_TOOLS_ONLY ? [] : [
      ["/qrcode/123abc", "123abc"], ["/qrcode/abc/def", "abc/def"],
    ];
    for (const [path, expected] of [
      ...bare,
      ["/tools/qrcode/123abc", "123abc"],
      ["/tools/qrcode/hello%20world", "hello world"],
      ["/tools/qrcode/" + encodeURIComponent(unicode), unicode],
      ["/tools/qrcode/%252F", "%2F"],
    ]) {
      const res = await page.goto(origin + path);
      assert.equal(res.status(), 200, path);
      assert.equal(page.url(), origin + path);
      await verifyCode(page, expected);
    }
    await page.getByText("may appear in history or server logs", { exact: false }).waitFor();
    await page.goto(origin + "/tools/qrcode/%E0%A4%A");
    await page.getByRole("alert").getByText(/invalid URL encoding/).waitFor();
    await field.fill("recover");
    await verifyCode(page, "recover");

    await page.goto(origin + "/tools/qrcode");
    const urlTool = await context.newPage();
    await urlTool.goto(origin + "/tools/url-to-qrcode");
    await urlTool.getByRole("textbox", { name: "Link to share" }).fill("example.com");
    assert.equal(decoded(await urlTool.getByTestId("qr-preview").screenshot()), "https://example.com/");
    for (const [tool, fieldLabel] of [[page, label], [urlTool, "Link to share"]]) {
      await tool.setViewportSize({ width: 1280, height: 720 });
      const input = tool.getByRole("textbox", { name: fieldLabel });
      for (const value of ["", fieldLabel === label ? "hello" : "example.com"]) {
        await input.fill(value);
        await tool.getByTestId("qr-preview").waitFor({ state: value ? "visible" : "detached" });
        assert.equal(await tool.evaluate(() => document.documentElement.scrollHeight), 720,
          `${fieldLabel}: the viewport fits the whole page without a scrollbar`);
      }
      await tool.setViewportSize({ width: 390, height: 620 });
      assert.ok(await tool.evaluate(() => document.documentElement.scrollHeight) > 620,
        "small screens should scroll rather than clip");
      await tool.getByRole("contentinfo").scrollIntoViewIfNeeded();
    }
    for (const width of [1440, 1024, 768, 390, 320]) {
      for (const [tool, fieldLabel] of [[page, label], [urlTool, "Link to share"]]) {
        await tool.setViewportSize({ width, height: 900 });
        const left = await tool.getByRole("region", { name: fieldLabel }).boundingBox();
        const right = await tool.getByRole("region", { name: "QR preview" }).boundingBox();
        const action = await tool.getByRole("region", { name: fieldLabel }).getByRole("button", { name: "Download PNG" }).count();
        assert.equal(action, 1, "both tools keep Download in the input card");
        if (width >= 768) assert.ok(left.x + left.width < right.x);
        else assert.ok(left.y + left.height < right.y);
        assert.equal(await tool.evaluate(() => document.documentElement.scrollWidth), width);
        const input = tool.getByRole("textbox", { name: fieldLabel });
        const slot = tool.getByTestId("qr-preview-slot");
        const image = tool.getByTestId("qr-preview");
        const measure = () => Promise.all([
          documentBox(input),
          documentBox(tool.getByRole("button", { name: "Download PNG" })),
          documentBox(slot),
          documentBox(tool.getByRole("region", { name: "QR preview" })),
        ]);
        await input.fill("");
        await image.waitFor({ state: "detached" });
        const empty = await measure();
        assert.equal(empty[2].width, empty[2].height, "preview slot stays square");
        if (width >= 1024) {
          assert.ok(empty[3].height <= 324, `${fieldLabel}: keep the reference card height`);
        }
        const isText = fieldLabel === label;
        await input.fill(isText ? "123abc" : "example.com");
        await image.waitFor();
        assert.deepEqual(await measure(), empty, `${fieldLabel} at ${width}: first QR does not shift the layout`);
        const short = await documentBox(image);
        const longInput = isText ? "recover".repeat(24) : "example.com/" + "long-path/".repeat(12);
        await input.fill(longInput);
        if (isText) await verifyCode(tool, longInput);
        else await tool.getByRole("img", { name: "QR code for https://" + longInput }).waitFor();
        assert.deepEqual(await documentBox(image), short, `${fieldLabel} at ${width}: density does not resize the QR`);
        assert.deepEqual(await measure(), empty);
        await input.fill("");
        await image.waitFor({ state: "detached" });
        assert.deepEqual(await measure(), empty, `${fieldLabel} at ${width}: clearing does not shift the layout`);
      }
    }
  } finally {
    await browser.close();
  }
});
