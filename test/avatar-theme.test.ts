import test from "node:test";
import assert from "node:assert/strict";
import { ssr } from "./helpers/react-test-helpers.js";

test("normalizeHexColor and getResolvedColorMeta handle custom hex and contrast tokens", () => {
  assert.equal(ssr.normalizeHexColor("#3aF"), "#33aaff");
  assert.equal(ssr.normalizeHexColor(" #E64980 "), "#e64980");
  assert.equal(ssr.normalizeHexColor("not-a-hex"), null);

  const vivid = ssr.getResolvedColorMeta("blue", "#12b886");
  assert.equal(vivid.key, "custom");
  assert.equal(vivid.bright, "#12b886");
  assert.equal(vivid.brightFg, "#ffffff");
  assert.match(vivid.bubble, /^#[0-9a-f]{6}$/);
  assert.notEqual(vivid.bubble, "#12b886");

  // Very bright yellow/pastel gets dark readable text
  const pastel = ssr.getResolvedColorMeta("blue", "#fef08a");
  assert.equal(pastel.brightFg, "#121212");

  // Preset color still resolves when customColor is null
  const preset = ssr.getResolvedColorMeta("violet", null);
  assert.equal(preset.key, "violet");
  assert.equal(preset.bright, "#8f59f9");
});

test("extractDominantHexFromRgba ignores transparent borders and extracts chromatic subject color", () => {
  const width = 20;
  const height = 20;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const inInner = x >= 4 && x <= 15 && y >= 4 && y <= 15;
      if (inInner) {
        // Vivid coral orange (#f76707)
        pixels[idx] = 247;
        pixels[idx + 1] = 103;
        pixels[idx + 2] = 7;
        pixels[idx + 3] = 255;
      } else if (x === 10 && y < 3) {
        // White top border pixel
        pixels[idx] = 255;
        pixels[idx + 1] = 255;
        pixels[idx + 2] = 255;
        pixels[idx + 3] = 255;
      } else {
        // Transparent corners
        pixels[idx] = 0;
        pixels[idx + 1] = 0;
        pixels[idx + 2] = 0;
        pixels[idx + 3] = 0;
      }
    }
  }
  const hex = ssr.extractDominantHexFromRgba(pixels, width, height);
  assert.ok(hex && /^#[0-9a-f]{6}$/.test(hex), `Expected valid hex, got ${hex}`);
  const r = parseInt(hex!.slice(1, 3), 16);
  const g = parseInt(hex!.slice(3, 5), 16);
  const b = parseInt(hex!.slice(5, 7), 16);
  assert.ok(r > g && g > b, `Expected warm orange dominant hue, got ${hex}`);
});

test("extractDominantHexFromRgba falls back cleanly on grayscale images and returns null when empty", () => {
  const empty = new Uint8ClampedArray(8 * 8 * 4);
  assert.equal(ssr.extractDominantHexFromRgba(empty, 8, 8), null);

  const gray = new Uint8ClampedArray(12 * 12 * 4);
  for (let i = 0; i < 12 * 12; i += 1) {
    gray[i * 4] = 230;
    gray[i * 4 + 1] = 230;
    gray[i * 4 + 2] = 230;
    gray[i * 4 + 3] = 255;
  }
  const hex = ssr.extractDominantHexFromRgba(gray, 12, 12);
  assert.ok(hex && /^#[0-9a-f]{6}$/.test(hex));
});

test("resolveBotAvatar and AvatarNode SSR preserve customColor and imageDataUrl", () => {
  const resolved = ssr.resolveBotAvatar({
    id: "b1",
    avatar: { shape: "star", color: "blue", customColor: "#E64980", imageDataUrl: "data:image/png;base64,abc" },
  });
  assert.equal(resolved.customColor, "#e64980");
  assert.equal(resolved.imageDataUrl, "data:image/png;base64,abc");

  const imgHtml = ssr.renderAvatarToStaticMarkup(resolved);
  assert.ok(imgHtml.includes('class="custom-avatar-img"'));
  assert.ok(imgHtml.includes("data:image/png;base64,abc"));

  const mascotHtml = ssr.renderMascotToStaticMarkup({
    shapeKey: "star",
    colorKey: "blue",
    customColor: "#e64980",
  });
  assert.ok(mascotHtml.includes('fill="#e64980"'));
  assert.ok(mascotHtml.includes('viewBox="0 0 128 128"'));
  assert.ok(mascotHtml.includes("<defs>"));
  assert.ok(mascotHtml.includes("<clipPath"));
  assert.ok(mascotHtml.includes("<linearGradient"));
  assert.ok(mascotHtml.includes("<radialGradient"));
});

test("All 13 kawaii medallion shapes render cleanly with unique defs IDs and palette stops", async () => {
  const { BOT_SHAPES, BOT_COLORS } = await import("../src/web/avatars.js");
  const { resolveAvatarIllustrationPalette } = await import("../src/web/avatar-illustrations.js");

  for (const shape of BOT_SHAPES) {
    const html = ssr.renderMascotToStaticMarkup({
      shapeKey: shape.key,
      colorKey: "violet",
    });
    assert.ok(html.includes('viewBox="0 0 128 128"'), `Shape ${shape.key} missing 128x128 viewBox`);
    assert.ok(html.includes("<clipPath"), `Shape ${shape.key} missing clipPath`);
    assert.ok(html.includes("<linearGradient"), `Shape ${shape.key} missing linearGradient`);
    assert.ok(html.includes("<radialGradient"), `Shape ${shape.key} missing radialGradient`);
  }

  for (const color of BOT_COLORS) {
    const pal = resolveAvatarIllustrationPalette(color.key, null);
    for (const hex of [pal.bgLight, pal.bgMid, pal.bgDeep, pal.outfit, pal.ink, pal.accent]) {
      assert.match(hex, /^#[0-9a-f]{6}$/i, `Preset ${color.key} stop ${hex} must be valid hex`);
    }
  }

  const customPal = resolveAvatarIllustrationPalette("blue", "#12b886");
  for (const hex of [customPal.bgLight, customPal.bgMid, customPal.bgDeep, customPal.outfit, customPal.ink]) {
    assert.match(hex, /^#[0-9a-f]{6}$/i, `Custom stop ${hex} must be valid hex`);
  }

  const appHtml = ssr.renderAppToStaticMarkup({
    sessions: [
      {
        id: "bot-a",
        title: "Alpha",
        type: "single",
        status: "idle",
        avatar: { shape: "blob", color: "violet" },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "bot-b",
        title: "Beta",
        type: "single",
        status: "idle",
        avatar: { shape: "clover", color: "green" },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    activeSessionId: "bot-a",
  });
  const clipIds = [...appHtml.matchAll(/<clipPath id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(clipIds.length >= 2, `Expected multiple clipPath IDs, got ${clipIds.length}`);
  assert.equal(new Set(clipIds).size, clipIds.length, "All clipPath IDs must be unique in one tree");
});
