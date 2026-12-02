#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function findExecutable(candidates) {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

function discoverSdk() {
  const cands = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean);
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    cands.push(path.join(localAppData, "Android", "Sdk"));
  } else if (process.platform === "darwin") {
    cands.push(path.join(os.homedir(), "Library", "Android", "sdk"));
  } else {
    cands.push(path.join(os.homedir(), "Android", "Sdk"), path.join(os.homedir(), "Android", "sdk"));
  }

  const sdkRoot = cands.find((d) => d && fs.existsSync(d) && fs.statSync(d).isDirectory()) || null;
  if (!sdkRoot) {
    return { sdkRoot: null, adbPath: null, emulatorPath: null, avdManagerPath: null, systemImages: [] };
  }

  const ext = process.platform === "win32" ? ".exe" : "";
  const adbPath = findExecutable([path.join(sdkRoot, "platform-tools", `adb${ext}`)]);
  const emulatorPath = findExecutable([path.join(sdkRoot, "emulator", `emulator${ext}`)]);

  const avdBinName = process.platform === "win32" ? "avdmanager.bat" : "avdmanager";
  const avdCandidates = [
    path.join(sdkRoot, "cmdline-tools", "latest", "bin", avdBinName),
    path.join(sdkRoot, "tools", "bin", avdBinName),
  ];
  const cmdDir = path.join(sdkRoot, "cmdline-tools");
  if (fs.existsSync(cmdDir)) {
    for (const ent of fs.readdirSync(cmdDir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        avdCandidates.push(path.join(cmdDir, ent.name, "bin", avdBinName));
      }
    }
  }
  const avdManagerPath = findExecutable(avdCandidates);

  const systemImages = [];
  const sysRoot = path.join(sdkRoot, "system-images");
  if (fs.existsSync(sysRoot)) {
    for (const api of fs.readdirSync(sysRoot, { withFileTypes: true })) {
      if (!api.isDirectory()) continue;
      for (const tag of fs.readdirSync(path.join(sysRoot, api.name), { withFileTypes: true })) {
        if (!tag.isDirectory()) continue;
        for (const abi of fs.readdirSync(path.join(sysRoot, api.name, tag.name), { withFileTypes: true })) {
          if (abi.isDirectory()) systemImages.push(`system-images;${api.name};${tag.name};${abi.name}`);
        }
      }
    }
  }
  systemImages.sort();

  return { sdkRoot, adbPath, emulatorPath, avdManagerPath, systemImages };
}

function listAvds(emulatorPath) {
  if (!emulatorPath) return [];
  try {
    return execFileSync(emulatorPath, ["-list-avds"], { encoding: "utf8", timeout: 10_000 })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function listAdbDevices(adbPath) {
  if (!adbPath) return [];
  try {
    return execFileSync(adbPath, ["devices", "-l"], { encoding: "utf8", timeout: 10_000 })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((l) => l && !l.startsWith("List of devices attached") && !l.startsWith("* daemon"));
  } catch {
    return [];
  }
}

function findApk() {
  return findExecutable([
    process.env.TWINKLEBOT_ANDROID_APK || "",
    path.join(PROJECT_ROOT, "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    path.join(PROJECT_ROOT, "android", "app", "build", "outputs", "apk", "release", "TwinkleBot-mobile-release.apk"),
  ]);
}

function getArgValue(prefix) {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : "";
}

function main() {
  const sdk = discoverSdk();
  const avds = listAvds(sdk.emulatorPath);
  const devices = listAdbDevices(sdk.adbPath);
  const apk = findApk();
  const doCreate = process.argv.includes("--create");
  const avdName = getArgValue("--name=") || "twinklebot_e2e";

  if (doCreate) {
    if (!sdk.sdkRoot) {
      console.error("[android-avd] ERROR: Android SDK root not found.");
      process.exit(1);
    }
    const targetImg =
      sdk.systemImages.find((img) => img.includes("google_apis_playstore") && img.includes("x86_64")) ||
      sdk.systemImages.find((img) => img.includes("x86_64") || img.includes("arm64")) ||
      sdk.systemImages[0];
    if (!targetImg) {
      console.error("[android-avd] ERROR: no system-image installed under SDK system-images/.");
      process.exit(1);
    }
    console.log(`[android-avd] Creating AVD '${avdName}' using '${targetImg}'...`);
    if (sdk.avdManagerPath) {
      execFileSync(sdk.avdManagerPath, ["create", "avd", "-n", avdName, "-k", targetImg, "--force"], {
        stdio: ["pipe", "inherit", "inherit"],
        input: "no\n",
        shell: process.platform === "win32",
        timeout: 30_000,
      });
    } else {
      const [, apiDir, tagId, abi] = targetImg.split(";");
      const avdHome = path.join(os.homedir(), ".android", "avd");
      const avdDir = path.join(avdHome, `${avdName}.avd`);
      fs.mkdirSync(avdDir, { recursive: true });
      const cpuArch = abi.includes("arm64") ? "arm64" : abi.includes("x86_64") ? "x86_64" : "x86";
      fs.writeFileSync(
        path.join(avdHome, `${avdName}.ini`),
        [
          "avd.ini.encoding=UTF-8",
          `path=${avdDir}`,
          `path.rel=avd/${avdName}.avd`,
          `target=${apiDir}`,
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(avdDir, "config.ini"),
        [
          `AvdId=${avdName}`,
          `PlayStore.enabled=${tagId.includes("playstore") ? "true" : "false"}`,
          `abi.type=${abi}`,
          `avd.ini.displayname=${avdName}`,
          "avd.ini.encoding=UTF-8",
          "disk.dataPartition.size=2048M",
          "fastboot.forceColdBoot=yes",
          "hw.accelerometer=yes",
          "hw.audioInput=yes",
          "hw.battery=yes",
          `hw.cpu.arch=${cpuArch}`,
          "hw.cpu.ncore=4",
          "hw.device.name=pixel_8",
          "hw.gpu.enabled=yes",
          "hw.gpu.mode=auto",
          "hw.initialOrientation=Portrait",
          "hw.keyboard=yes",
          "hw.lcd.density=420",
          "hw.lcd.height=2400",
          "hw.lcd.width=1080",
          "hw.mainKeys=no",
          "hw.ramSize=4096",
          "hw.sdCard=yes",
          `image.sysdir.1=system-images/${apiDir}/${tagId}/${abi}/`,
          `tag.display=${tagId === "google_apis_playstore" ? "Google Play" : "Google APIs"}`,
          `tag.id=${tagId}`,
          "",
        ].join("\n"),
        "utf8"
      );
      console.log(`[android-avd] Generated AVD config directly under ${avdDir}`);
    }
    console.log(`[android-avd] AVD '${avdName}' ready.`);
    return;
  }

  console.log("=== TwinkleBot Android Emulator E2E Status ===");
  console.log(`SDK Root     : ${sdk.sdkRoot || "(not found)"}`);
  console.log(`adb          : ${sdk.adbPath || "(not found)"}`);
  console.log(`emulator     : ${sdk.emulatorPath || "(not found)"}`);
  console.log(`avdmanager   : ${sdk.avdManagerPath || "(not found; direct INI fallback enabled)"}`);
  console.log(`System Images: ${sdk.systemImages.length ? sdk.systemImages.join(", ") : "(none)"}`);
  console.log(`AVDs         : ${avds.length ? avds.join(", ") : "(none created yet)"}`);
  console.log(`adb devices  : ${devices.length ? devices.join(" | ") : "(none attached)"}`);
  console.log(`Target APK   : ${apk || "(not built yet)"}`);
  console.log("\nNext steps:");
  if (avds.length === 0 && sdk.sdkRoot && sdk.systemImages.length > 0) {
    console.log(`  1. Create AVD : node scripts/android-avd-setup.mjs --create --name=${avdName}`);
  }
  if (!apk) {
    console.log("  2. Build APK  : set TWINKLEBOT_ANDROID_BUILD_APK=1 or run Capacitor android assembleDebug");
  }
  console.log("  3. Run Layer 3: npm run test:e2e:real-android");
}

main();
