import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDotEnv, resolveDesktopConfig } from "../src/electron/env-loader.js";
import {
  clearDesktopRuntime,
  computeTrayPopoverPosition,
  isRectVisibleOnDisplays,
  loadDesktopPrefs,
  readDesktopRuntime,
  readSavedLocalControlToken,
  saveDesktopPrefs,
  writeDesktopRuntime,
} from "../src/electron/desktop-prefs.js";
import {
  AUTOSTART_HIDDEN_ARG,
  applyAutoLaunchState,
  buildLinuxDesktopEntry,
  getAutoLaunchState,
  resolveLinuxAutostartFilePath,
  shouldStartHiddenAtLogin,
  syncAutoLaunchExecPathOnStartup,
} from "../src/electron/auto-launch.js";
import {
  buildLinuxUpdateScript,
  buildMacUpdateScript,
  buildWindowsUpdateScript,
  detectShellInstallPlan,
  resolveMacAppBundlePath,
  stageAndLaunchShellUpdate,
} from "../src/electron/shell-updater.js";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "../src/server/index.js";
import { createStore } from "../src/store/index.js";

test("parseDotEnv parses comments, quotes, and export prefixes safely", () => {
  const raw = `
    # comment line
    GEMINI_API_KEY="test-key-123"
    export TWINKLEBOT_EXECUTOR_TOKEN='tok-456'
    TWINKLEBOT_NOVNC_URL=http://127.0.0.1:6080/vnc.html
  `;
  const parsed = parseDotEnv(raw);
  assert.deepEqual(parsed, {
    GEMINI_API_KEY: "test-key-123",
    TWINKLEBOT_EXECUTOR_TOKEN: "tok-456",
    TWINKLEBOT_NOVNC_URL: "http://127.0.0.1:6080/vnc.html",
  });
});

test("resolveDesktopConfig discovers .env, supports cross-platform homeDir, and does not throw when unconfigured", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "electron-cfg-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const userData = path.join(tmp, "userData");
    const appRoot = path.join(tmp, "app");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });
    fs.mkdirSync(appRoot, { recursive: true });

    // 1. Unconfigured fresh machine boots safely with isConfigured=false
    const unconf = resolveDesktopConfig({
      env: {},
      appRoot,
      userDataDir: userData,
      homeDir: fakeHome,
      isPackaged: true,
    });
    assert.equal(unconf.isConfigured, false);
    assert.equal(unconf.deployEnv, "local");
    assert.equal(unconf.port, 3230);
    assert.ok(unconf.localControlToken && unconf.localControlToken.length >= 16);
    assert.deepEqual(unconf.writeRoots, [
      path.join(fakeHome, "TwinkleBot", "workspace"),
      path.join(fakeHome, "Downloads"),
    ]);

    // 2. Configured via userData/.env
    fs.writeFileSync(
      path.join(userData, ".env"),
      "GEMINI_API_KEY=k1\nTWINKLEBOT_EXECUTOR_TOKEN=t1\n",
      "utf-8"
    );
    const conf = resolveDesktopConfig({
      env: {},
      appRoot,
      userDataDir: userData,
      homeDir: fakeHome,
      isPackaged: true,
    });
    assert.equal(conf.isConfigured, true);
    assert.equal(conf.geminiApiKey, "k1");
    assert.equal(conf.executorToken, "t1");
    assert.equal(conf.dataDir, path.join(userData, "data"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("desktop-prefs defaults to background alive, launchAtLogin false, and persists toggles safely", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-prefs-"));
  try {
    const def = loadDesktopPrefs(tmp);
    assert.equal(def.keepRunningInBackground, true);
    assert.equal(def.launchAtLogin, false);
    const saved = saveDesktopPrefs(tmp, { keepRunningInBackground: false, launchAtLogin: true });
    assert.equal(saved.keepRunningInBackground, false);
    assert.equal(saved.launchAtLogin, true);
    assert.equal(loadDesktopPrefs(tmp).keepRunningInBackground, false);
    assert.equal(loadDesktopPrefs(tmp).launchAtLogin, true);

    // Corrupted JSON falls back cleanly to defaults
    fs.writeFileSync(path.join(tmp, "desktop-prefs.json"), "{not valid json", "utf-8");
    assert.equal(loadDesktopPrefs(tmp).keepRunningInBackground, true);
    assert.equal(loadDesktopPrefs(tmp).launchAtLogin, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("computeTrayPopoverPosition anchors cleanly within workArea across platforms", () => {
  // macOS top menu bar near right edge
  const macPos = computeTrayPopoverPosition(
    { x: 1410, y: 0, width: 28, height: 24 },
    { x: 0, y: 25, width: 1440, height: 875 },
    { width: 324, height: 414 },
    "darwin"
  );
  assert.equal(macPos.x, 1440 - 324 - 6);
  assert.equal(macPos.y, 31);

  // Windows bottom taskbar near right edge
  const winPos = computeTrayPopoverPosition(
    { x: 1700, y: 1036, width: 32, height: 40 },
    { x: 0, y: 0, width: 1920, height: 1032 },
    { width: 324, height: 414 },
    "win32"
  );
  assert.equal(winPos.x, 1700 + 16 - 162);
  assert.equal(winPos.y, 1036 - 414 - 6);
});

function readPngHeader(absPath: string) {
  const buf = fs.readFileSync(absPath);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length > 26 && buf.subarray(0, 8).equals(pngSig), `invalid PNG header: ${absPath}`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `missing IHDR: ${absPath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf.readUInt8(24),
    colorType: buf.readUInt8(25), // 2 = RGB, 6 = RGBA
  };
}

test("multi-platform application icons, status-bar template icons, iOS RGB icon, and Android mipmaps are synchronized", () => {
  const root = process.cwd();

  // Desktop & Web PNGs
  assert.deepEqual(readPngHeader(path.join(root, "build", "icon.png")), {
    width: 1024,
    height: 1024,
    bitDepth: 8,
    colorType: 6,
  });
  for (const rel of ["public/icon.png", "landing/icon.png"]) {
    assert.deepEqual(readPngHeader(path.join(root, rel)), {
      width: 256,
      height: 256,
      bitDepth: 8,
      colorType: 6,
    });
  }

  // macOS .icns & Windows .ico headers
  const icnsBuf = fs.readFileSync(path.join(root, "build", "icon.icns"));
  assert.equal(icnsBuf.subarray(0, 4).toString("ascii"), "icns");
  assert.ok(icnsBuf.length > 10_000);

  const icoBuf = fs.readFileSync(path.join(root, "build", "icon.ico"));
  assert.equal(icoBuf.readUInt16LE(0), 0);
  assert.equal(icoBuf.readUInt16LE(2), 1); // ICO type = 1
  assert.ok(icoBuf.readUInt16LE(4) >= 5); // multi-frame ICO

  // Status-bar / menu-bar icons (20pt / 40px@2x macOS Template + cross-platform color)
  for (const [file, dim] of [
    ["trayIconTemplate.png", 20],
    ["trayIconTemplate@2x.png", 40],
    ["trayIcon.png", 20],
    ["trayIcon@2x.png", 40],
  ] as const) {
    assert.deepEqual(readPngHeader(path.join(root, "build", file)), {
      width: dim,
      height: dim,
      bitDepth: 8,
      colorType: 6,
    });
  }

  // Verify Electron tray loads macOS Template image and sets setTemplateImage(true)
  const traySrc = fs.readFileSync(path.join(root, "src", "electron", "tray.ts"), "utf-8");
  assert.ok(traySrc.includes("trayIconTemplate.png"));
  assert.ok(traySrc.includes("setTemplateImage(true)"));

  // Verify Web index.html links icon.png cleanly
  const indexHtml = fs.readFileSync(path.join(root, "public", "index.html"), "utf-8");
  assert.ok(indexHtml.includes('href="./icon.png"') || indexHtml.includes('href="/icon.png"'));

  // iOS AppIcon must be 1024x1024 opaque RGB (colorType === 2, no alpha channel)
  assert.deepEqual(
    readPngHeader(
      path.join(root, "ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png")
    ),
    { width: 1024, height: 1024, bitDepth: 8, colorType: 2 }
  );

  // Android mipmap densities
  const densities: Array<[string, number, number]> = [
    ["mipmap-mdpi", 48, 108],
    ["mipmap-hdpi", 72, 162],
    ["mipmap-xhdpi", 96, 216],
    ["mipmap-xxhdpi", 144, 324],
    ["mipmap-xxxhdpi", 192, 432],
  ];
  for (const [folder, legacyPx, fgPx] of densities) {
    const dir = path.join(root, "android/app/src/main/res", folder);
    assert.deepEqual(readPngHeader(path.join(dir, "ic_launcher.png")), {
      width: legacyPx,
      height: legacyPx,
      bitDepth: 8,
      colorType: 6,
    });
    assert.deepEqual(readPngHeader(path.join(dir, "ic_launcher_round.png")), {
      width: legacyPx,
      height: legacyPx,
      bitDepth: 8,
      colorType: 6,
    });
    assert.deepEqual(readPngHeader(path.join(dir, "ic_launcher_foreground.png")), {
      width: fgPx,
      height: fgPx,
      bitDepth: 8,
      colorType: 6,
    });
  }
});

test("desktop-runtime telemetry, saved local token lookup, and display visibility bounds checks work cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-runtime-"));
  try {
    assert.equal(readDesktopRuntime(tmp), null);
    assert.equal(readSavedLocalControlToken(tmp), "");

    const written = writeDesktopRuntime(tmp, {
      pid: 4242,
      port: 3230,
      backendUrl: "http://127.0.0.1:3230",
      startedAt: 1000,
      lastSecondInstanceAt: 2000,
    });
    assert.equal(written.pid, 4242);
    assert.deepEqual(readDesktopRuntime(tmp), written);

    fs.writeFileSync(
      path.join(tmp, "desktop-config.json"),
      JSON.stringify({ TWINKLEBOT_LOCAL_TOKEN: "tok-local-xyz" }),
      "utf-8"
    );
    assert.equal(readSavedLocalControlToken(tmp), "tok-local-xyz");

    clearDesktopRuntime(tmp);
    assert.equal(readDesktopRuntime(tmp), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const primary = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  assert.equal(
    isRectVisibleOnDisplays({ x: 100, y: 100, width: 1200, height: 800 }, primary),
    true
  );
  // Off-screen coordinates from a disconnected secondary monitor on the right
  assert.equal(
    isRectVisibleOnDisplays({ x: 2200, y: 120, width: 1200, height: 800 }, primary),
    false
  );
  // Barely peeking by 10px (< 60px threshold) counts as off-screen so win.center() recovers it
  assert.equal(
    isRectVisibleOnDisplays({ x: 1910, y: 120, width: 1200, height: 800 }, primary),
    false
  );
  // No display metadata falls back safely to visible
  assert.equal(isRectVisibleOnDisplays({ x: 0, y: 0, width: 800, height: 600 }, []), true);
});

test("loopback /api/desktop/wake and /api/desktop/quit require valid localControlToken and invoke desktopController", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-wake-srv-"));
  let wakeCount = 0;
  let quitCount = 0;
  const store = createStore(tmp);
  const server = createServer({
    config: {
      deployEnv: "local",
      host: "127.0.0.1",
      port: 0,
      localControlToken: "secret-desktop-wake-tok",
    },
    store,
    desktopController: {
      wakeWindow: async () => {
        wakeCount += 1;
        return { pid: process.pid, windowVisible: true };
      },
      quitApp: () => {
        quitCount += 1;
      },
    },
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Unauthorized without token
    const unauth = await fetch(`${baseUrl}/api/desktop/wake`, { method: "POST" });
    assert.equal(unauth.status, 401);
    assert.equal(wakeCount, 0);

    // Wrong token
    const badTok = await fetch(`${baseUrl}/api/desktop/wake`, {
      method: "POST",
      headers: { "x-local-token": "wrong-token" },
    });
    assert.equal(badTok.status, 401);

    // Valid token wakes window
    const okWake = await fetch(`${baseUrl}/api/desktop/wake`, {
      method: "POST",
      headers: { "x-local-token": "secret-desktop-wake-tok" },
    });
    assert.equal(okWake.status, 200);
    const wakeBody = (await okWake.json()) as any;
    assert.equal(wakeBody.ok, true);
    assert.equal(wakeBody.windowVisible, true);
    assert.equal(wakeCount, 1);

    // Valid token triggers quit via setImmediate
    const okQuit = await fetch(`${baseUrl}/api/desktop/quit`, {
      method: "POST",
      headers: { "x-local-token": "secret-desktop-wake-tok" },
    });
    assert.equal(okQuit.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(quitCount, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auto-launch supports macOS, Windows, Linux XDG autostart, hidden boot detection, and dev-mode safety", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tb-autolaunch-"));
  try {
    // 1. Unpackaged dev mode NEVER touches OS login items or writes .desktop
    let setCalls = 0;
    const devRes = applyAutoLaunchState(true, {
      platform: "darwin",
      isPackaged: false,
      execPath: "/Applications/Electron.app/Contents/MacOS/Electron",
      homeDir: tmp,
      setLoginItemSettings: () => {
        setCalls += 1;
      },
    });
    assert.equal(devRes.enabled, true);
    assert.equal(devRes.effective, false);
    assert.equal(devRes.devMode, true);
    assert.equal(setCalls, 0);
    assert.equal(
      getAutoLaunchState({
        platform: "linux",
        isPackaged: false,
        execPath: "/usr/bin/node",
        savedPref: true,
        homeDir: tmp,
      }).effective,
      false
    );

    // 2. macOS Login Items
    let macState = false;
    let macArgs: string[] | undefined;
    applyAutoLaunchState(true, {
      platform: "darwin",
      isPackaged: true,
      execPath: "/Applications/TwinkleBot.app/Contents/MacOS/TwinkleBot",
      setLoginItemSettings: (s) => {
        macState = s.openAtLogin;
        macArgs = s.args;
      },
    });
    assert.equal(macState, true);
    assert.deepEqual(macArgs, [AUTOSTART_HIDDEN_ARG]);
    assert.equal(
      getAutoLaunchState({
        platform: "darwin",
        isPackaged: true,
        execPath: "/Applications/TwinkleBot.app/Contents/MacOS/TwinkleBot",
        getLoginItemSettings: () => ({ openAtLogin: macState }),
      }).enabled,
      true
    );

    // 3. Windows Login Items
    let winSetting: any = null;
    applyAutoLaunchState(true, {
      platform: "win32",
      isPackaged: true,
      execPath: "C:\\Program Files\\TwinkleBot\\TwinkleBot.exe",
      setLoginItemSettings: (s) => {
        winSetting = s;
      },
    });
    assert.equal(winSetting.openAtLogin, true);
    assert.equal(winSetting.path, "C:\\Program Files\\TwinkleBot\\TwinkleBot.exe");
    assert.deepEqual(winSetting.args, [AUTOSTART_HIDDEN_ARG]);

    // 4. Linux XDG autostart + AppImage path sync + disable cleanup
    const fakeEnv = { XDG_CONFIG_HOME: path.join(tmp, "xdg"), APPIMAGE: "/home/u/Apps/TwinkleBot \"v1\".AppImage" };
    const desktopPath = resolveLinuxAutostartFilePath(tmp, fakeEnv);
    const linuxOn = applyAutoLaunchState(true, {
      platform: "linux",
      isPackaged: true,
      execPath: "/tmp/.mount_tw/twinklebot",
      homeDir: tmp,
      env: fakeEnv,
    });
    assert.equal(linuxOn.enabled, true);
    assert.equal(linuxOn.effective, true);
    assert.ok(fs.existsSync(desktopPath));
    const entry = fs.readFileSync(desktopPath, "utf-8");
    assert.match(entry, /Exec="\/home\/u\/Apps\/TwinkleBot \\"v1\\"\.AppImage" --autostart-hidden/);
    assert.equal(entry, buildLinuxDesktopEntry(fakeEnv.APPIMAGE));

    // Sync after AppImage path update
    const updatedEnv = { ...fakeEnv, APPIMAGE: "/home/u/Apps/TwinkleBot-new.AppImage" };
    assert.equal(
      syncAutoLaunchExecPathOnStartup({
        platform: "linux",
        isPackaged: true,
        execPath: "/tmp/.mount_tw/twinklebot",
        homeDir: tmp,
        env: updatedEnv,
      }),
      true
    );
    assert.match(fs.readFileSync(desktopPath, "utf-8"), /TwinkleBot-new\.AppImage/);

    applyAutoLaunchState(false, {
      platform: "linux",
      isPackaged: true,
      execPath: "/tmp/.mount_tw/twinklebot",
      homeDir: tmp,
      env: updatedEnv,
    });
    assert.equal(fs.existsSync(desktopPath), false);

    // 5. Hidden-at-login detection
    assert.equal(shouldStartHiddenAtLogin({ argv: ["app", AUTOSTART_HIDDEN_ARG], platform: "win32" }), true);
    assert.equal(
      shouldStartHiddenAtLogin({ argv: ["app"], platform: "darwin", loginItemSettings: { wasOpenedAsHidden: true } }),
      true
    );
    assert.equal(
      shouldStartHiddenAtLogin({ argv: ["app"], platform: "darwin", loginItemSettings: { wasOpenedAsHidden: false } }),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("shell-updater detects install plans cleanly and templates never interpolate paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tb-shell-plan-"));
  try {
    const fakeApp = path.join(tmp, "TwinkleBot.app", "Contents", "MacOS", "TwinkleBot");
    fs.mkdirSync(path.dirname(fakeApp), { recursive: true });
    fs.writeFileSync(fakeApp, "");

    assert.equal(resolveMacAppBundlePath(fakeApp), path.join(tmp, "TwinkleBot.app"));
    assert.equal(resolveMacAppBundlePath("/usr/local/bin/node"), "");

    // Unpackaged dev falls back to manual
    assert.equal(
      detectShellInstallPlan({
        platform: "darwin",
        isPackaged: false,
        execPath: fakeApp,
        installerPath: "/tmp/TwinkleBot-1.0.9.dmg",
      }).mode,
      "manual"
    );

    // Packaged macOS DMG & ZIP
    const macDmgPlan = detectShellInstallPlan({
      platform: "darwin",
      isPackaged: true,
      execPath: fakeApp,
      installerPath: "/tmp/TwinkleBot-1.0.9.dmg",
      canWriteDir: () => true,
    });
    assert.equal(macDmgPlan.mode, "auto");
    if (macDmgPlan.mode === "auto") {
      assert.equal(macDmgPlan.strategy, "macos-dmg");
      assert.equal(macDmgPlan.targetPath, path.join(tmp, "TwinkleBot.app"));
    }

    const macReadOnlyPlan = detectShellInstallPlan({
      platform: "darwin",
      isPackaged: true,
      execPath: fakeApp,
      installerPath: "/tmp/TwinkleBot-1.0.9.zip",
      canWriteDir: () => false,
    });
    assert.equal(macReadOnlyPlan.mode, "manual");

    // Packaged Windows NSIS (writable vs needsElevation)
    const winPlan = detectShellInstallPlan({
      platform: "win32",
      isPackaged: true,
      execPath: "C:\\Program Files\\TwinkleBot\\TwinkleBot.exe",
      installerPath: "C:\\Users\\u\\AppData\\TwinkleBot\\TwinkleBot-Setup-1.0.9.exe",
      canWriteDir: () => false,
    });
    assert.equal(winPlan.mode, "auto");
    if (winPlan.mode === "auto") {
      assert.equal(winPlan.strategy, "win32-nsis");
      assert.equal(winPlan.needsElevation, true);
    }

    // Packaged Linux AppImage
    const linuxPlan = detectShellInstallPlan({
      platform: "linux",
      isPackaged: true,
      execPath: "/tmp/.mount_tb/twinklebot",
      installerPath: "/tmp/TwinkleBot-1.0.9.AppImage",
      env: { APPIMAGE: "/home/u/TwinkleBot.AppImage" },
      canWriteDir: () => true,
    });
    assert.equal(linuxPlan.mode, "auto");
    if (linuxPlan.mode === "auto") {
      assert.equal(linuxPlan.strategy, "linux-appimage");
      assert.equal(linuxPlan.targetPath, "/home/u/TwinkleBot.AppImage");
    }

    // Script templates read env vars only
    assert.match(buildMacUpdateScript(), /TWINKLEBOT_INSTALLER_PATH/);
    assert.match(buildWindowsUpdateScript(), /\$env:TWINKLEBOT_INSTALLER_PATH/);
    assert.match(buildLinuxUpdateScript(), /TWINKLEBOT_INSTALLER_PATH/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("shell-updater executes real wait-for-exit, atomic replace, and auto-relaunch on POSIX", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tb-shell-exec-"));
  try {
    // 1. Test linux-appimage atomic replacement & relaunch using real /bin/sh
    const targetAppImage = path.join(tmp, "TwinkleBot.AppImage");
    const stagedInstaller = path.join(tmp, "TwinkleBot-new.AppImage");
    const relaunchMarker = path.join(tmp, "relaunched.txt");

    fs.writeFileSync(targetAppImage, "#!/bin/sh\necho old\n", { mode: 0o755 });
    fs.writeFileSync(
      stagedInstaller,
      `#!/bin/sh\necho "NEW_RUNNING:$0" > "${relaunchMarker}"\n`,
      { mode: 0o755 }
    );

    const dummyOld = spawn("/bin/sh", ["-c", "sleep 0.35"], { stdio: "ignore" });
    const oldPid = dummyOld.pid!;

    const launchRes = stageAndLaunchShellUpdate({
      plan: {
        mode: "auto",
        strategy: "linux-appimage",
        targetPath: targetAppImage,
        exePath: targetAppImage,
        installerPath: stagedInstaller,
      },
      oldPid,
      tmpDir: tmp,
      cleanInstaller: true,
    });
    assert.equal(launchRes.ok, true);

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !fs.existsSync(relaunchMarker)) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(fs.existsSync(relaunchMarker), "New executable must be launched automatically after old PID exits");
    assert.match(fs.readFileSync(relaunchMarker, "utf-8"), /NEW_RUNNING:/);
    assert.equal(fs.existsSync(stagedInstaller), false, "Staged installer should be cleaned after update");

    // 2. On macOS, also verify real macos-zip extraction via ditto + .app bundle swap + relaunch
    if (process.platform === "darwin") {
      const macTmp = path.join(tmp, "mac");
      const appsDir = path.join(macTmp, "apps");
      const buildSrc = path.join(macTmp, "src-bundle");
      const oldBundle = path.join(appsDir, "TwinkleBot.app");
      const newBundleSrc = path.join(buildSrc, "TwinkleBot.app");
      const zipPath = path.join(macTmp, "TwinkleBot-new.zip");
      const macMarker = path.join(macTmp, "mac-relaunched.txt");

      fs.mkdirSync(path.join(oldBundle, "Contents", "MacOS"), { recursive: true });
      fs.writeFileSync(path.join(oldBundle, "Contents", "MacOS", "TwinkleBot"), "#!/bin/sh\necho old\n", { mode: 0o755 });

      fs.mkdirSync(path.join(newBundleSrc, "Contents", "MacOS"), { recursive: true });
      const newExec = path.join(newBundleSrc, "Contents", "MacOS", "TwinkleBot");
      fs.writeFileSync(newExec, `#!/bin/sh\necho "MAC_NEW_OK" > "${macMarker}"\n`, { mode: 0o755 });

      const zipOut = spawnSync("ditto", ["-c", "-k", "--keepParent", newBundleSrc, zipPath], { encoding: "utf-8" });
      assert.equal(zipOut.status, 0, zipOut.stderr);

      const dummyMacOld = spawn("/bin/sh", ["-c", "sleep 0.35"], { stdio: "ignore" });
      stageAndLaunchShellUpdate({
        plan: {
          mode: "auto",
          strategy: "macos-zip",
          targetPath: oldBundle,
          exePath: oldBundle,
          installerPath: zipPath,
        },
        oldPid: dummyMacOld.pid!,
        tmpDir: macTmp,
        cleanInstaller: true,
        launchCmdOverride: path.join(oldBundle, "Contents", "MacOS", "TwinkleBot"),
      });

      const macDeadline = Date.now() + 10_000;
      while (Date.now() < macDeadline && !fs.existsSync(macMarker)) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(fs.existsSync(macMarker), "macOS zip auto-update must replace bundle and launch new executable");
      assert.match(fs.readFileSync(macMarker, "utf-8"), /MAC_NEW_OK/);
      assert.equal(fs.existsSync(zipPath), false, "macOS staged zip should be cleaned after swap");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
