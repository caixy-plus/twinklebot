import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const releaseScript = fileURLToPath(new URL("../../scripts/package-macos-release.sh", import.meta.url));

test("macOS release stages installers only after notarization and Gatekeeper checks succeed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "twinklebot-macos-release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const source = path.join(root, "older-source");
  fs.mkdirSync(source);
  const workflowTools = path.join(root, "workflow-tools", "scripts");
  fs.mkdirSync(workflowTools, { recursive: true });
  const script = path.join(workflowTools, "package-macos-release.sh");
  fs.copyFileSync(releaseScript, script);
  const events = path.join(root, "events");
  const out = path.join(root, "release");

  for (const [command, body] of Object.entries({
    uname: "echo Darwin",
    npm: `
test "$PWD" = "$SOURCE"
out=
for arg in "$@"; do
  case "$arg" in --config.directories.output=*) out=\${arg#*=};; esac
done
test -n "$out"
mkdir -p "$out/mac-arm64/TwinkleBot.app"
touch "$out/TwinkleBot-arm64.dmg" "$out/TwinkleBot-arm64-mac.zip"
`,
    codesign: `
for arg in "$@"; do
  case "$arg" in --extract-certificates=*) printf 'release certificate' > "\${arg#*=}0";; esac
done
`,
    xcrun: `
case "$1 $2" in
  "notarytool submit") echo submit >> "$EVENTS"; echo '{}';;
  "stapler staple") echo staple >> "$EVENTS";;
  "stapler validate") echo validate >> "$EVENTS";;
  *) exit 90;;
esac
`,
    plutil: 'echo "$APPLE_RESULT"',
    spctl: `
case " $* " in
  *' --type open '*) echo dmg-gatekeeper >> "$EVENTS"; test "$GATEKEEPER_RESULT" = accepted;;
  *' --type execute '*) echo app-gatekeeper >> "$EVENTS";;
  *) exit 91;;
esac
`,
  })) {
    fs.writeFileSync(path.join(bin, command), "#!/bin/bash\nset -e\n" + body + "\n", { mode: 0o700 });
  }

  const build = (appleResult: string, gatekeeperResult = "accepted") => {
    fs.writeFileSync(events, "");
    return spawnSync("bash", [script], {
      cwd: source,
      encoding: "utf8",
      env: {
        PATH: bin + path.delimiter + process.env.PATH,
        HOME: root,
        EVENTS: events,
        SOURCE: fs.realpathSync(source),
        TWINKLEBOT_MAC_RELEASE_DIR: out,
        MAC_NOTARY_API_KEY: randomUUID(),
        MAC_NOTARY_KEY_ID: "local-test",
        MAC_NOTARY_ISSUER_ID: randomUUID(),
        APPLE_RESULT: appleResult,
        GATEKEEPER_RESULT: gatekeeperResult,
      },
    });
  };
  const runEvents = () => fs.readFileSync(events, "utf8").trim().split("\n");

  const rejected = build("Invalid");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Apple notarization status: Invalid/);
  assert.ok(runEvents().includes("submit"));
  assert.ok(!runEvents().includes("staple"));
  assert.ok(!fs.existsSync(out));

  const refused = build("Accepted", "rejected");
  assert.notEqual(refused.status, 0);
  assert.ok(runEvents().includes("dmg-gatekeeper"));
  assert.ok(!fs.existsSync(out));

  const accepted = build("Accepted");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(runEvents(), [
    "validate", "app-gatekeeper", "submit", "staple", "validate", "dmg-gatekeeper",
  ]);
  assert.deepEqual(fs.readdirSync(out).sort(), ["TwinkleBot-arm64-mac.zip", "TwinkleBot-arm64.dmg"]);
});
