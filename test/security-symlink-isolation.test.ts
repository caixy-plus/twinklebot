import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore } from "../src/store/index.js";
import { assessToolCall } from "../src/agent/policy.js";
import { runHostTool } from "../src/agent/host-tools.js";
import { runBotCollabTool } from "../src/agent/bot-tools.js";
import { runSubtask } from "../src/agent/subtask-runner.js";
import {
  isSensitiveFilePath,
  resolveCanonicalPath,
  stageDeliveredFile,
} from "../src/lib/file-attachments.js";
import { isPathInsideBotAccessibleRoots, resolveBotUploadPath } from "../src/lib/bot-workspace.js";

function makeTempFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-symlink-sec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const baseWs = path.join(root, "workspace");
  const fakeDataDir = path.join(root, "data");
  fs.mkdirSync(fakeDataDir, { recursive: true });
  const store = createStore(fakeDataDir);
  const botA = store.createSession({ title: "Alpha" });
  const botB = store.createSession({ title: "Beta" });

  const botADir = path.join(baseWs, "bots", botA.id);
  const botBDir = path.join(baseWs, "bots", botB.id);
  const nonBotDir = path.join(baseWs, "bots", "shared-assets");
  const fakeSshDir = path.join(root, ".ssh");
  const fakeZshrc = path.join(root, ".zshrc");
  const safeDir = path.join(root, "safe");

  for (const d of [botADir, botBDir, nonBotDir, fakeSshDir, safeDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const secretSshKey = path.join(fakeSshDir, "id_ed25519");
  const secretEnv = path.join(root, ".env");
  const secretVault = path.join(fakeDataDir, "vault.json");
  const botBSecret = path.join(botBDir, "secret-note.txt");
  const nonBotFile = path.join(nonBotDir, "banner.txt");
  const safeFile = path.join(safeDir, "ok.txt");

  fs.writeFileSync(secretSshKey, "FAKE-KEY-FOR-TEST", "utf8");
  fs.writeFileSync(secretEnv, "TOKEN=fake-test-value", "utf8");
  fs.writeFileSync(secretVault, '{"items":[]}', "utf8");
  fs.writeFileSync(botBSecret, "beta-private-data", "utf8");
  fs.writeFileSync(nonBotFile, "shared-asset-ok", "utf8");
  fs.writeFileSync(safeFile, "hello-safe", "utf8");
  fs.writeFileSync(fakeZshrc, "# fake zshrc", "utf8");

  return {
    root,
    store,
    botA,
    botB,
    baseWs,
    botADir,
    botBDir,
    nonBotDir,
    fakeSshDir,
    fakeDataDir,
    fakeZshrc,
    safeDir,
    secretSshKey,
    secretEnv,
    secretVault,
    botBSecret,
    nonBotFile,
    safeFile,
  };
}

test("send_file and stageDeliveredFile block symlinks pointing to sensitive files or another Bot workspace", async (t) => {
  const f = makeTempFixture(t);
  const { store, botA, botB } = f;

  const linkToEnv = path.join(f.botADir, "harmless.txt");
  const linkToSsh = path.join(f.botADir, "notes.txt");
  const linkToBotB = path.join(f.botADir, "report.txt");
  fs.symlinkSync(f.secretEnv, linkToEnv);
  fs.symlinkSync(f.secretSshKey, linkToSsh);
  fs.symlinkSync(f.botBSecret, linkToBotB);

  const delivDir = path.join(f.botADir, "deliverables");
  fs.mkdirSync(delivDir, { recursive: true });
  const linkInsideDelivToEnv = path.join(delivDir, "cached.txt");
  fs.symlinkSync(f.secretEnv, linkInsideDelivToEnv);

  const cfg = {
    baseWorkspaceRoot: f.baseWs,
    writeRoots: [f.baseWs],
    knownBotSessionIds: [botA.id, botB.id],
  };

  // send_file blocks symlink to .env, .ssh key, and another Bot's private workspace
  for (const symlinkPath of [linkToEnv, linkToSsh, linkToBotB]) {
    const res = await runBotCollabTool(
      "send_file",
      { path: symlinkPath },
      { store, senderSessionId: botA.id, senderBot: botA, config: cfg }
    );
    assert.equal(res.ok, false, `send_file must deny symlink: ${symlinkPath}`);
    assert.match(String(res.error || ""), /access denied/i);
  }

  // stageDeliveredFile directly blocks symlinks to sensitive targets (including inside deliverables/)
  assert.throws(
    () => stageDeliveredFile({ sourcePath: linkToEnv, workspaceRoot: f.botADir }),
    /access denied/i
  );
  assert.throws(
    () => stageDeliveredFile({ sourcePath: linkInsideDelivToEnv, workspaceRoot: f.botADir }),
    /access denied/i
  );

  // Benign file still stages cleanly
  const ok = stageDeliveredFile({ sourcePath: f.safeFile, workspaceRoot: f.botADir });
  assert.ok(fs.existsSync(ok.path));
});

test("policy.ts and host-tools.ts block symlink escapes (including dangling symlinks and sensitive configs)", async (t) => {
  const f = makeTempFixture(t);
  const { store, botA, botB } = f;

  const linkToSsh = path.join(f.botADir, "ssh-link.txt");
  const linkToBotB = path.join(f.botADir, "beta-link.txt");
  const linkToZshrc = path.join(f.botADir, "profile-link.txt");
  const danglingLinkToEnv = path.join(f.botADir, "new-env-link.txt");
  const futureEnv = path.join(f.root, "sub.env");

  fs.symlinkSync(f.secretSshKey, linkToSsh);
  fs.symlinkSync(f.botBSecret, linkToBotB);
  fs.symlinkSync(f.fakeZshrc, linkToZshrc);
  fs.symlinkSync(futureEnv, danglingLinkToEnv);

  const policyCfg = {
    sandboxMode: "full",
    hostExecutionMode: "always",
    dataDir: f.fakeDataDir,
    baseWorkspaceRoot: f.baseWs,
    botWorkspaceRoot: f.botADir,
    botWorkspaceSessionId: botA.id,
    knownBotSessionIds: [botA.id, botB.id],
    writeRoots: [f.baseWs],
    policy: { autoAudit: true, askRules: [], allowRules: [] },
  };

  // policy.ts blocks symlink to .ssh for read/write/edit
  for (const tool of ["host_read_file", "host_write_file", "host_edit_file"]) {
    const res = assessToolCall(tool, { path: linkToSsh, content: "x", target: "a", replacement: "b" }, policyCfg);
    assert.equal(res.decision, "deny", `${tool} must deny symlink to .ssh`);
  }

  // policy.ts blocks dangling symlink targeting a .env file on host_write_file
  const danglingRes = assessToolCall("host_write_file", { path: danglingLinkToEnv, content: "SECRET=1" }, policyCfg);
  assert.equal(danglingRes.decision, "deny");

  // policy.ts requires non-bypassable confirmation for symlink into another Bot's private workspace
  const crossBotRes = assessToolCall("host_read_file", { path: linkToBotB }, policyCfg);
  assert.equal(crossBotRes.decision, "confirm");
  assert.equal(crossBotRes.nonBypassable, true);

  // policy.ts requires confirmation for host_write_file/host_edit_file via symlink to .zshrc
  for (const tool of ["host_write_file", "host_edit_file"]) {
    const rcRes = assessToolCall(tool, { path: linkToZshrc, content: "x", target: "a", replacement: "b", risk: "high" }, policyCfg);
    assert.equal(rcRes.decision, "confirm", `${tool} must confirm symlink to .zshrc`);
  }

  // host-tools.ts defense-in-depth blocks symlink escapes even when invoked directly
  const directReadSsh = await runHostTool("host_read_file", { path: linkToSsh }, { workspaceRoot: f.botADir, store });
  assert.equal(directReadSsh.result.ok, false);
  assert.match(String(directReadSsh.result.error || ""), /access denied/i);

  const directReadBotB = await runHostTool("host_read_file", { path: linkToBotB }, { workspaceRoot: f.botADir, store });
  assert.equal(directReadBotB.result.ok, false);
  assert.match(String(directReadBotB.result.error || ""), /access denied/i);

  const directWriteDangling = await runHostTool(
    "host_write_file",
    { path: danglingLinkToEnv, content: "SECRET=1" },
    { workspaceRoot: f.botADir, store }
  );
  assert.equal(directWriteDangling.result.ok, false);
  assert.match(String(directWriteDangling.result.error || ""), /access denied/i);
  assert.equal(fs.existsSync(futureEnv), false);

  const directEditSsh = await runHostTool(
    "host_edit_file",
    { path: linkToSsh, target: "FAKE", replacement: "REPLACED" },
    { workspaceRoot: f.botADir, store }
  );
  assert.equal(directEditSsh.result.ok, false);
  assert.match(String(directEditSsh.result.error || ""), /access denied/i);
});

test("isPathInsideBotAccessibleRoots honors knownBotSessionIds while resolveBotUploadPath rejects symlinks into bots/", (t) => {
  const f = makeTempFixture(t);
  const { botA, botB } = f;
  const cfg = {
    baseWorkspaceRoot: f.baseWs,
    writeRoots: [f.baseWs],
    knownBotSessionIds: [botA.id, botB.id],
  };

  // Direct non-Bot directory under workspace/bots/shared-assets remains accessible
  assert.equal(isPathInsideBotAccessibleRoots(f.nonBotFile, { config: cfg, sessionId: botA.id }), true);

  // resolveBotUploadPath canonical check enforces strict bots/<selfId> isolation even for unlisted sibling folders
  const symlinkToOtherFolder = path.join(f.botADir, "link-to-shared-assets.txt");
  fs.symlinkSync(f.nonBotFile, symlinkToOtherFolder);
  assert.equal(resolveBotUploadPath(symlinkToOtherFolder, { config: cfg, sessionId: botA.id }), null);

  // Real other Bot's file must still be rejected
  const blocked = resolveBotUploadPath(f.botBSecret, { config: cfg, sessionId: botA.id });
  assert.equal(blocked, null);
});

test("17-hop dangling symlink resolves and blocks .env while circular symlink fails closed everywhere", async (t) => {
  const f = makeTempFixture(t);
  const { store, botA, botB } = f;

  // 17-hop dangling chain ending at a non-existent .env file
  const futureEnv = path.join(f.root, "deep-target.env");
  let prevTarget = futureEnv;
  for (let i = 1; i <= 17; i += 1) {
    const hopPath = path.join(f.botADir, `hop-${i}.txt`);
    fs.symlinkSync(prevTarget, hopPath);
    prevTarget = hopPath;
  }
  const deepDanglingLink = prevTarget;
  assert.equal(resolveCanonicalPath(deepDanglingLink), fs.realpathSync.native(f.root) + path.sep + "deep-target.env");

  // Circular symlink (always returns null)
  const loopA = path.join(f.botADir, "loop-a.txt");
  const loopB = path.join(f.botADir, "loop-b.txt");
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  assert.equal(resolveCanonicalPath(loopA), null);

  const policyCfg = {
    sandboxMode: "full",
    hostExecutionMode: "always",
    dataDir: f.fakeDataDir,
    baseWorkspaceRoot: f.baseWs,
    botWorkspaceRoot: f.botADir,
    botWorkspaceSessionId: botA.id,
    knownBotSessionIds: [botA.id, botB.id],
    writeRoots: [f.baseWs],
    policy: { autoAudit: true, askRules: [], allowRules: [] },
  };

  // 17-hop dangling symlink to .env is caught and denied in policy.ts & host-tools.ts
  assert.equal(
    assessToolCall("host_write_file", { path: deepDanglingLink, content: "SECRET=1" }, policyCfg).decision,
    "deny"
  );
  const deepWriteRes = await runHostTool(
    "host_write_file",
    { path: deepDanglingLink, content: "SECRET=1" },
    { workspaceRoot: f.botADir, store }
  );
  assert.equal(deepWriteRes.result.ok, false);
  assert.match(String(deepWriteRes.result.error || ""), /access denied/i);

  // Circular symlink fails closed in policy.ts (must NOT auto-allow in always mode)
  for (const tool of ["host_read_file", "host_write_file", "host_edit_file"]) {
    const loopDecision = assessToolCall(
      tool,
      { path: loopA, content: "x", target: "a", replacement: "b" },
      policyCfg
    );
    assert.equal(loopDecision.decision, "confirm", `${tool} must fail closed on circular symlink`);
    assert.equal(loopDecision.nonBypassable, true);
  }

  // Circular symlink fails closed in host-tools.ts
  const loopHostRes = await runHostTool("host_read_file", { path: loopA }, { workspaceRoot: f.botADir, store });
  assert.equal(loopHostRes.result.ok, false);
  assert.equal(loopHostRes.result.error, "File access denied: unable to resolve symlink target");

  // Circular symlink fails closed in send_file
  const loopSendRes = await runBotCollabTool(
    "send_file",
    { path: loopA },
    { store, senderSessionId: botA.id, senderBot: botA, config: policyCfg }
  );
  assert.equal(loopSendRes.ok, false);
  assert.equal(loopSendRes.error, "send_file denied: unable to resolve symlink target");
});

test("isSensitiveFilePath covers credential dirs/files without blocking benign paths", () => {
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), ".aws", "credentials")), true);
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), ".gnupg", "secring.gpg")), true);
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), "Library", "Keychains", "login.keychain-db")), true);
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), ".netrc")), true);
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), ".keys", "id_dsa")), true);
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), ".keys", "id_ecdsa")), true);

  assert.equal(isSensitiveFilePath(path.join(os.homedir(), "Notes", "aws-guide.md")), false);
  assert.equal(isSensitiveFilePath(path.join(os.homedir(), "Projects", "keychains-demo", "readme.md")), false);
});

test("browser_upload_file and runSubtask enforce canonical symlink isolation and fail closed", async (t) => {
  const f = makeTempFixture(t);
  const { store, botA, botB } = f;

  const linkToEnv = path.join(f.botADir, "upload-env.txt");
  const linkToBotB = path.join(f.botADir, "upload-beta.txt");
  const linkToOutside = path.join(f.botADir, "upload-outside.txt");
  const loopA = path.join(f.botADir, "upload-loop-a.txt");
  const loopB = path.join(f.botADir, "upload-loop-b.txt");
  fs.symlinkSync(f.secretEnv, linkToEnv);
  fs.symlinkSync(f.botBSecret, linkToBotB);
  fs.symlinkSync(f.safeFile, linkToOutside);
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);

  const policyCfg = {
    sandboxMode: "full",
    hostExecutionMode: "always",
    browserAutomationMode: "local_chrome",
    dataDir: f.fakeDataDir,
    baseWorkspaceRoot: f.baseWs,
    botWorkspaceRoot: f.botADir,
    botWorkspaceSessionId: botA.id,
    knownBotSessionIds: [botA.id, botB.id],
    writeRoots: [f.baseWs],
    policy: { autoAudit: true, askRules: [], allowRules: [] },
  };

  assert.equal(assessToolCall("browser_upload_file", { paths: [linkToEnv] }, policyCfg).decision, "deny");
  const crossUpload = assessToolCall("browser_upload_file", { paths: [linkToBotB] }, policyCfg);
  assert.equal(crossUpload.decision, "confirm");
  assert.equal(crossUpload.nonBypassable, true);
  const loopUpload = assessToolCall("browser_upload_file", { paths: [loopA] }, policyCfg);
  assert.equal(loopUpload.decision, "confirm");
  assert.equal(loopUpload.nonBypassable, true);
  assert.equal(
    assessToolCall("browser_upload_file", { paths: [linkToOutside] }, { ...policyCfg, hostExecutionMode: "ask" }).decision,
    "confirm"
  );

  // runSubtask blocks symlink to .env, symlink to other Bot, and circular symlink before reading
  for (const [targetPath, expectedPattern] of [
    [linkToEnv, /access denied/i],
    [linkToBotB, /another Bot/i],
    [loopA, /unable to resolve symlink/i],
  ] as const) {
    let step = 0;
    const toolResults: any[] = [];
    const subRes = await runSubtask(
      { goal: "read file", max_steps: 2 },
      {
        store,
        senderSessionId: botA.id,
        senderBot: botA,
        config: {
          hostExecutionMode: "always",
          baseWorkspaceRoot: f.baseWs,
          writeRoots: [f.baseWs],
          knownBotSessionIds: [botA.id, botB.id],
        },
        model: {
          nextTurn: async ({ input }: any) => {
            step += 1;
            if (step === 1) {
              return {
                text: "",
                calls: [{ id: "r1", name: "host_read_file", args: { path: targetPath } }],
                outputSteps: [{ type: "function_call", id: "r1", name: "host_read_file", arguments: { path: targetPath } }],
              };
            }
            const fnRes = input.find((s: any) => s.type === "function_result");
            toolResults.push(fnRes?.result);
            return { text: "done", calls: [], outputSteps: [{ type: "model_output", text: "done" }] };
          },
        },
      }
    );
    assert.equal(subRes.ok, true);
    const parsed = typeof toolResults[0] === "string" ? JSON.parse(toolResults[0]) : toolResults[0];
    assert.equal(parsed?.ok, false);
    assert.match(String(parsed?.error || ""), expectedPattern);
  }
});
