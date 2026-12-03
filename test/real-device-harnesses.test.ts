import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalCrypto } from "../src/lib/local-crypto.js";
import { createStore } from "../src/store/index.js";
import {
  discoverInstalledDesktop,
  cloneSettingsForIsolatedDesktop,
  readInstalledLiveProviderConfig,
  runOverwriteInstallIfAllowed,
} from "./helpers/real-desktop-harness.js";
import {
  discoverAndroidSdk,
  parseAdbDevices,
  parseWebViewDevToolsSockets,
  resolveApkPath,
  selectReusableAdbDevice,
} from "./helpers/android-emulator-harness.js";

test("Layer 1 real-desktop-harness: discoverInstalledDesktop handles overrides & missing paths safely", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-real-desk-unit-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeBin = path.join(tmpDir, process.platform === "win32" ? "TwinkleBot.exe" : "TwinkleBot");
  const fakeUserData = path.join(tmpDir, "userData");
  const fakeDataDir = path.join(fakeUserData, "data");
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.writeFileSync(fakeBin, "binary-placeholder", "utf8");
  fs.writeFileSync(
    path.join(fakeUserData, "desktop-config.json"),
    JSON.stringify({
      TWINKLEBOT_LOCAL_TOKEN: "secret-local-token-xyz",
      TWINKLEBOT_EXECUTOR_TOKEN: "secret-exec-token-xyz",
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(fakeDataDir, "settings.json"),
    JSON.stringify({
      providers: [
        { id: "p1", type: "gemini", apiKey: "AIzaSyFakeUnitSecret12345", enabled: true },
        { id: "p2", type: "openai", apiKey: "sk-disabled-secret-99999", enabled: false },
      ],
    }),
    "utf8"
  );

  const d = await discoverInstalledDesktop({
    env: {
      TWINKLEBOT_REAL_DESKTOP_BIN: fakeBin,
      TWINKLEBOT_REAL_DESKTOP_USER_DATA: fakeUserData,
    },
    probeRunning: false,
  });

  assert.equal(d.binaryPath, fakeBin);
  assert.equal(d.userDataExists, true);
  assert.equal(d.hasLocalControlToken, true);
  assert.equal(d.enabledProviderCount, 1);
  assert.ok(d.secretValues.includes("AIzaSyFakeUnitSecret12345"));
  assert.ok(d.secretValues.includes("secret-local-token-xyz"));
  assert.equal(d.secretValues.includes("sk-disabled-secret-99999"), false);

  const missing = await discoverInstalledDesktop({
    env: {
      TWINKLEBOT_REAL_DESKTOP_BIN: path.join(tmpDir, "missing.exe"),
      TWINKLEBOT_REAL_DESKTOP_USER_DATA: path.join(tmpDir, "missing-user-data"),
    },
    homeDir: path.join(tmpDir, "empty-home"),
    probeRunning: false,
  });
  assert.equal(missing.userDataExists, false);
  assert.equal(missing.enabledProviderCount, 0);
});

test("Layer 1 real-desktop-harness: cloneSettingsForIsolatedDesktop caps budget at $0.25 without mutating source", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-real-clone-unit-"));
  try {
    const srcDataDir = path.join(tmpDir, "src-data");
    const dstDataDir = path.join(tmpDir, "dst-data");
    fs.mkdirSync(srcDataDir, { recursive: true });
    const srcSettingsPath = path.join(srcDataDir, "settings.json");

    const rawSrc = JSON.stringify(
      {
        onboardingCompleted: false,
        providers: [
          { id: "g1", type: "gemini", apiKey: "AIzaSyCloneKeyTest999", models: ["gemini-2.5-flash"], enabled: true },
          { id: "g2", type: "openai", apiKey: "sk-off-key", enabled: false },
        ],
        routing: {
          smartRouter: true,
          mode: "balanced",
          maxTurnUsd: 5.0,
        },
      },
      null,
      2
    );
    fs.writeFileSync(srcSettingsPath, rawSrc, "utf8");

    const res = cloneSettingsForIsolatedDesktop(srcSettingsPath, dstDataDir, 0.25);
    assert.equal(res.cloned, true);
    assert.equal(res.enabledProviderCount, 1);
    assert.deepEqual(res.secretValues, ["AIzaSyCloneKeyTest999"]);

    // Source file must be byte-for-byte untouched
    assert.equal(fs.readFileSync(srcSettingsPath, "utf8"), rawSrc);

    const clonedStore = createStore(dstDataDir).readSettings();
    assert.equal(clonedStore.onboardingCompleted, true);
    assert.equal(clonedStore.providers.length, 1);
    assert.equal(clonedStore.routing.maxTurnUsd, 0.25);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Layer 1 real-desktop-harness: runOverwriteInstallIfAllowed stays gated unless explicitly enabled", async () => {
  const res = await runOverwriteInstallIfAllowed({
    installerPath: "",
    allowOverwrite: false,
    settingsPath: "",
  });
  assert.equal(res.executed, false);
});

test("Layer 3 android-emulator-harness: discovers SDK layout & parses adb/WebView DevTools outputs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-and-unit-"));
  try {
    const fakeSdk = path.join(tmpDir, "Sdk");
    const ext = process.platform === "win32" ? ".exe" : "";
    const avdExt = process.platform === "win32" ? ".bat" : "";
    fs.mkdirSync(path.join(fakeSdk, "platform-tools"), { recursive: true });
    fs.mkdirSync(path.join(fakeSdk, "emulator"), { recursive: true });
    fs.mkdirSync(path.join(fakeSdk, "cmdline-tools", "latest", "bin"), { recursive: true });
    fs.mkdirSync(path.join(fakeSdk, "system-images", "android-36", "google_apis_playstore", "x86_64"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(fakeSdk, "platform-tools", `adb${ext}`), "", "utf8");
    fs.writeFileSync(path.join(fakeSdk, "emulator", `emulator${ext}`), "", "utf8");
    fs.writeFileSync(path.join(fakeSdk, "cmdline-tools", "latest", "bin", `avdmanager${avdExt}`), "", "utf8");

    const sdk = discoverAndroidSdk({ ANDROID_HOME: fakeSdk }, tmpDir, process.platform);
    assert.equal(sdk.sdkRoot, path.resolve(fakeSdk));
    assert.ok(sdk.adbPath?.endsWith(`adb${ext}`));
    assert.ok(sdk.emulatorPath?.endsWith(`emulator${ext}`));
    assert.ok(sdk.avdManagerPath?.endsWith(`avdmanager${avdExt}`));
    assert.deepEqual(sdk.systemImages, ["system-images;android-36;google_apis_playstore;x86_64"]);

    const parsedDevices = parseAdbDevices(
      [
        "List of devices attached",
        "emulator-5554          device product:sdk_gphone64_x86_64 model:Pixel_8 device:emu64x transport_id:1",
        "R58N12345              offline transport_id:2",
        "",
      ].join("\n")
    );
    assert.equal(parsedDevices.length, 2);
    assert.equal(parsedDevices[0].serial, "emulator-5554");
    assert.equal(parsedDevices[0].state, "device");
    assert.equal(parsedDevices[0].isEmulator, true);
    assert.equal(parsedDevices[0].model, "Pixel_8");
    assert.equal(parsedDevices[1].isEmulator, false);

    // Physical USB devices must never be implicitly hijacked unless explicitly requested
    const physicalOnly = [
      { serial: "18079287", state: "device", model: "PJZ110", isEmulator: false },
    ];
    assert.equal(selectReusableAdbDevice(physicalOnly), null);
    assert.equal(selectReusableAdbDevice(physicalOnly, "18079287")?.serial, "18079287");
    const mixedDevices = [
      { serial: "18079287", state: "device", model: "PJZ110", isEmulator: false },
      { serial: "emulator-5554", state: "device", model: "Pixel_8", isEmulator: true },
    ];
    assert.equal(selectReusableAdbDevice(mixedDevices)?.serial, "emulator-5554");

    const procUnix = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "00000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4321",
      "00000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_9999",
    ].join("\n");
    assert.deepEqual(parseWebViewDevToolsSockets(procUnix, 4321), ["webview_devtools_remote_4321"]);
    assert.deepEqual(parseWebViewDevToolsSockets(procUnix), [
      "webview_devtools_remote_4321",
      "webview_devtools_remote_9999",
    ]);

    const fakeRepo = path.join(tmpDir, "repo");
    const debugApk = path.join(fakeRepo, "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk");
    fs.mkdirSync(path.dirname(debugApk), { recursive: true });
    fs.writeFileSync(debugApk, "apk", "utf8");
    assert.equal(resolveApkPath(fakeRepo, {}), debugApk);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("E2E catalog registers Layer 1 & Layer 3 opt-in real-device suites cleanly", () => {
  const catalogPath = path.resolve(process.cwd(), ".agents", "skills", "twinklebot-e2e", "references", "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const desk = catalog.suites.find((s: any) => s.id === "p3-real-desktop");
  const andr = catalog.suites.find((s: any) => s.id === "p3-real-android");
  assert.ok(desk, "p3-real-desktop must be registered in catalog.json");
  assert.equal(desk.liveOnly, true);
  assert.equal(desk.realDeviceLayer, "desktop");
  assert.equal(desk.cases.length, 8);
  assert.ok(
    desk.cases.some((c: any) => c.id === "P3-DESK-08"),
    "P3-DESK-08 must be registered in p3-real-desktop"
  );

  assert.ok(andr, "p3-real-android must be registered in catalog.json");
  assert.equal(andr.liveOnly, true);
  assert.equal(andr.realDeviceLayer, "android");
  assert.equal(andr.cases.length, 8);
  assert.ok(
    andr.cases.some((c: any) => c.id === "P3-AND-08"),
    "P3-AND-08 must be registered in p3-real-android"
  );

  assert.equal(typeof readInstalledLiveProviderConfig, "function");
});

test("Layer 1 real-desktop-harness: cloneSettingsForIsolatedDesktop preserves chatgpt-oauth provider & openai-oauth.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-real-oauth-unit-"));
  try {
    const srcDataDir = path.join(tmpDir, "src-data");
    const dstDataDir = path.join(tmpDir, "dst-data");
    fs.mkdirSync(srcDataDir, { recursive: true });
    const srcSettingsPath = path.join(srcDataDir, "settings.json");

    fs.writeFileSync(
      srcSettingsPath,
      JSON.stringify({
        onboardingCompleted: true,
        providers: [
          {
            id: "openai-chatgpt",
            type: "openai",
            authMode: "chatgpt-oauth",
            apiKey: "",
            models: ["gpt-6.2-sol"],
            enabled: true,
          },
        ],
        routing: {
          smartRouter: true,
          tiers: {
            fast: { providerId: "openai-chatgpt", model: "gpt-6.2-sol" },
            medium: { providerId: "openai-chatgpt", model: "gpt-6.2-sol" },
            advanced: { providerId: "openai-chatgpt", model: "gpt-6.2-sol" },
          },
        },
      }),
      "utf8"
    );
    createLocalCrypto(srcDataDir, { forceKeyfile: true }).writeEncryptedJsonFile(
      path.join(srcDataDir, "openai-oauth.json"),
      {
        hostId: "test-host",
        accounts: {
          "openai-chatgpt": {
            accessToken: "oauth-access-token-unit-test",
            refreshToken: "oauth-refresh-token-unit-test",
            grantedPlanUsage: true,
          },
        },
      }
    );

    const res = cloneSettingsForIsolatedDesktop(srcSettingsPath, dstDataDir, 0.25);
    assert.equal(res.cloned, true);
    assert.equal(res.enabledProviderCount, 1);
    assert.ok(res.secretValues.includes("oauth-access-token-unit-test"));
    assert.equal(fs.existsSync(path.join(dstDataDir, "openai-oauth.json")), true);

    const cloned = createStore(dstDataDir).readSettings();
    assert.equal(cloned.providers.length, 1);
    assert.equal(cloned.providers[0].id, "openai-chatgpt");
    assert.equal(cloned.providers[0].authMode, "chatgpt-oauth");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
