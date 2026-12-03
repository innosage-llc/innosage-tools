import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import jsQR from "jsqr";
import pngjs from "pngjs";
import { chromium } from "playwright";

const origin = process.env.QR_TEST_ORIGIN || "http://127.0.0.1:8797";
const textLabel = "Text to encode";
const qrLabel = "QR code for the entered text";

async function verifyCode(page, expected) {
  const input = page.getByLabel(textLabel);
  await input.waitFor();
  await page.waitForFunction(
    ({ expected, textLabel }) => Array.from(document.querySelectorAll("textarea"))
      .some((input) => input.labels?.[0]?.textContent === textLabel && input.value === expected),
    { expected, textLabel },
  );
  const { data, width, height } = pngjs.PNG.sync.read(
    await page.getByRole("img", { name: qrLabel }).screenshot(),
  );
  assert.equal(jsQR(new Uint8ClampedArray(data), width, height)?.data, expected);
}

test("static-export text QR: local input, exact round trips and deep-link rewrites", async () => {
  const browser = await chromium.launch(process.env.QR_TEST_CHROME_CHANNEL
    ? { channel: process.env.QR_TEST_CHROME_CHANNEL } : {});
  try {
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    await page.goto(origin + "/tools/");
    await page.getByRole("link", { name: /Text to QR Code/ }).click();
    await page.waitForURL(origin + "/tools/qrcode");
    assert.equal(await page.getByRole("main").count(), 1);
    await page.getByRole("banner").getByRole("link", { name: "DevTools" }).waitFor();
    await page.getByRole("contentinfo").getByRole("link", { name: "Privacy" }).waitFor();
    await page.getByRole("heading", { name: "Text to QR Code", level: 1 }).waitFor();
    await page.getByLabel(textLabel).waitFor();
    assert.equal(await page.getByLabel(textLabel).inputValue(), "");
    const downloadButton = page.getByRole("button", { name: "Download PNG" });
    assert.equal(await downloadButton.isDisabled(), true);
    await page.getByText("Text you paste stays on this device.").waitFor();
    assert.equal(await page.getByRole("img", { name: qrLabel }).count(), 0);

    const help = page.getByText("Open with text from a link", { exact: true });
    const example = page.getByText("Opens with:", { exact: false });
    assert.equal(await example.isVisible(), false);
    await help.focus();
    await page.keyboard.press("Enter");
    await page.getByText("/tools/qrcode/hello%20world", { exact: true }).waitFor();
    await page.getByText("Use non-sensitive text. Links may be logged.", { exact: true }).waitFor();
    await page.keyboard.press("Enter");
    assert.equal(await example.isVisible(), false);

    await context.setOffline(true);
    const pasted = "  你好 👋\nhttps://example.com/a?x=1#b  ";
    await page.evaluate((value) => navigator.clipboard.writeText(value), pasted);
    await page.getByLabel(textLabel).focus();
    await page.keyboard.press("ControlOrMeta+v");
    await verifyCode(page, pasted);
    const colors = await downloadButton.evaluate((button) => {
      const styles = getComputedStyle(button);
      const ctx = document.createElement("canvas").getContext("2d");
      function rgb(input) {
        ctx.fillStyle = input;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
      }
      return { background: rgb(styles.backgroundColor), foreground: rgb(styles.color) };
    });
    assert.deepEqual(colors.background, [255, 230, 211], "Material tonal InnoSage orange");
    function luminance(rgb) {
      const [r, g, b] = rgb.map((n) => n / 255).map((n) => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    assert.ok((luminance(colors.background) + 0.05) / (luminance(colors.foreground) + 0.05) >= 4.5);
    const [download] = await Promise.all([page.waitForEvent("download"), downloadButton.click()]);
    assert.equal(download.suggestedFilename(), "text-qr-code.png");
    const png = pngjs.PNG.sync.read(await readFile(await download.path()));
    assert.ok(png.width >= 768 && png.width === png.height);
    assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data, pasted);

    await page.getByLabel(textLabel).fill("🙂".repeat(3000));
    await page.getByText("Try a shorter version.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("img", { name: qrLabel }).count(), 0);
    await page.getByLabel(textLabel).fill("fresh");
    await verifyCode(page, "fresh");
    await page.getByRole("button", { name: "Clear" }).click();
    assert.equal(await page.getByLabel(textLabel).inputValue(), "");
    assert.equal(await page.locator("#qr-text:focus").count(), 1);
    assert.equal(await downloadButton.isDisabled(), true);
    assert.equal(await page.getByRole("img", { name: qrLabel }).count(), 0);
    await context.setOffline(false);

    const unicode = "中文 +/% #? 😀\nspace ";
    for (const [path, expected] of [
      ["/qrcode/123abc", "123abc"],
      ["/tools/qrcode/123abc", "123abc"],
      ["/tools/qrcode/hello%20world", "hello world"],
      ["/tools/qrcode/" + encodeURIComponent(unicode), unicode],
      ["/qrcode/abc/def", "abc/def"],
      ["/tools/qrcode/%252F", "%2F"],
    ]) {
      const res = await page.goto(origin + path);
      assert.equal(res.status(), 200, path);
      assert.equal(page.url(), origin + path, "rewrite keeps the typed URL");
      await verifyCode(page, expected);
    }
    await page.getByRole("button", { name: "Clear" }).click();
    await page.waitForURL(origin + "/tools/qrcode");
    assert.equal(await page.getByLabel(textLabel).inputValue(), "");
    await page.reload();
    assert.equal(await page.getByLabel(textLabel).inputValue(), "");
    assert.equal(await downloadButton.isDisabled(), true);
    await page.goto(origin + "/tools/qrcode/%E0%A4%A");
    await page.getByRole("alert").getByText(/invalid URL encoding/).waitFor();
    await page.getByLabel(textLabel).fill("recover");
    await verifyCode(page, "recover");
    const inputCard = page.getByRole("region", { name: "Text input" });
    const previewCard = page.getByRole("region", { name: "QR preview" });
    assert.equal(await previewCard.getByRole("button", { name: "Download PNG" }).count(), 1);
    for (const region of [inputCard, previewCard]) {
      assert.equal(await region.evaluate((el) => getComputedStyle(el).borderTopWidth), "0px");
      assert.equal(await region.evaluate((el) => getComputedStyle(el).boxShadow), "none");
    }
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const left = await inputCard.boundingBox();
      const right = await previewCard.boundingBox();
      assert.ok(left.x + left.width < right.x, "laptop cards sit side by side");
      assert.ok(Math.abs(left.y - right.y) < 2, "laptop cards align at the top");
      await verifyCode(page, "recover");
      if (width === 1440 && process.env.QR_REVIEW_SCREENSHOT) {
        await page.screenshot({ path: process.env.QR_REVIEW_SCREENSHOT });
      }
    }
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 660 });
      const top = await inputCard.boundingBox();
      const bottom = await previewCard.boundingBox();
      assert.ok(top.y + top.height < bottom.y, "phone input and QR stack");
      assert.ok((await page.getByText("Open with text from a link", { exact: true }).boundingBox()).y > bottom.y + bottom.height);
      assert.ok((await downloadButton.boundingBox()).height >= 48);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await verifyCode(page, "recover");
    }
  } finally {
    await browser.close();
  }
});
