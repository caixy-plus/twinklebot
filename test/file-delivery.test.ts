import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createStore } from "../src/store/index.js";
import { runBotCollabTool } from "../src/agent/bot-tools.js";
import { createControl, runTask } from "../src/agent/loop.js";
import { createServer } from "../src/server/index.js";
import { stageDeliveredFile } from "../src/lib/file-attachments.js";

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twinklebot-file-delivery-"));
  const workspace = path.join(dir, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const store = createStore(path.join(dir, "data"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, workspace, store, cleanup };
}

test("send_file stages local .docx deliverables, notifies library, and blocks sensitive files", async () => {
  const { dir, workspace, store, cleanup } = makeTempEnv();
  try {
    const s = store.createSession({ title: "B 站管理员" });
    const srcDoc = path.join(dir, "B站关注UP主最新视频汇总.docx");
    const fakeDocxBytes = Buffer.from("PK\x03\x04dummy-docx-payload");
    fs.writeFileSync(srcDoc, fakeDocxBytes);

    const broadcasts: any[] = [];
    const res = await runBotCollabTool(
      "send_file",
      { path: srcDoc, title: "B站关注UP主最新视频汇总.docx" },
      {
        store,
        config: { writeRoots: [workspace] },
        senderSessionId: s.id,
        broadcastGlobal: (evt: any) => broadcasts.push(evt),
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.name, "B站关注UP主最新视频汇总.docx");
    assert.equal(res.size, fakeDocxBytes.length);
    assert.equal(
      res.mime_type,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert.ok(res.path.startsWith(path.join(workspace, "bots", s.id, "deliverables")));
    assert.deepEqual(fs.readFileSync(res.path), fakeDocxBytes);
    assert.match(res.markdown, /^\[文件附件: B站关注UP主最新视频汇总\.docx · 路径: .+\]$/);
    assert.equal(broadcasts.some((e) => e.type === "library_updated"), true);

    // Ubuntu executor fallback when file is not on Mac local disk
    const remoteBytes = Buffer.from("%PDF-1.7 mock");
    const remoteRes = await runBotCollabTool(
      "send_file",
      { path: "/home/user/report.pdf", title: "Ubuntu报告" },
      {
        store,
        config: { writeRoots: [workspace] },
        senderSessionId: s.id,
        executor: {
          async call(route: any, body: any) {
            assert.equal(route, "/read_binary");
            const offset = Number(body?.offset || 0);
            const length = Number(body?.length || 0);
            const chunk = remoteBytes.subarray(offset, offset + length);
            return {
              ok: true,
              size: remoteBytes.length,
              offset,
              bytes: chunk.length,
              eof: offset + chunk.length >= remoteBytes.length,
              data_base64: chunk.toString("base64"),
            };
          },
        },
      }
    );
    assert.equal(remoteRes.ok, true);
    assert.equal(remoteRes.name, "Ubuntu报告.pdf");
    assert.equal(remoteRes.mime_type, "application/pdf");
    assert.deepEqual(fs.readFileSync(remoteRes.path), remoteBytes);

    // Security blocklist: refuse .env and SSH keys
    const envFile = path.join(dir, ".env");
    fs.writeFileSync(envFile, "GEMINI_API_KEY=secret");
    const denied = await runBotCollabTool(
      "send_file",
      { path: envFile },
      {
        store,
        config: { writeRoots: [workspace] },
        senderSessionId: s.id,
      }
    );
    assert.equal(denied.ok, false);
    assert.match(denied.error, /access denied/i);
  } finally {
    cleanup();
  }
});

test("send_file pulls sandbox files larger than the shell stdout cap in binary chunks", async () => {
  const { workspace, store, cleanup } = makeTempEnv();
  try {
    const s = store.createSession({ title: "沙盒文件助手" });
    const payload = crypto.randomBytes(700 * 1024 + 123);
    const routes: string[] = [];
    const res = await runBotCollabTool(
      "send_file",
      { path: "/home/user/big-sandbox.bin", title: "大文件" },
      {
        store,
        config: { writeRoots: [workspace] },
        senderSessionId: s.id,
        executor: {
          async call(route: string, body: any) {
            routes.push(route);
            assert.equal(route, "/read_binary");
            const offset = Number(body.offset);
            const length = Number(body.length);
            const chunk = payload.subarray(offset, offset + length);
            return {
              ok: true,
              size: payload.length,
              offset,
              bytes: chunk.length,
              eof: offset + chunk.length >= payload.length,
              data_base64: chunk.toString("base64"),
            };
          },
        },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.size, payload.length);
    assert.ok(routes.length >= 2);
    assert.deepEqual(fs.readFileSync(res.path), payload);
  } finally {
    cleanup();
  }
});

test("send_file fails explicitly when a sandbox chunk transfer is incomplete", async () => {
  const { workspace, store, cleanup } = makeTempEnv();
  try {
    const s = store.createSession({ title: "沙盒文件助手" });
    const res = await runBotCollabTool(
      "send_file",
      { path: "/home/user/truncated.bin" },
      {
        store,
        config: { writeRoots: [workspace] },
        senderSessionId: s.id,
        executor: {
          async call() {
            return {
              ok: true,
              size: 2048,
              offset: 0,
              bytes: 1024,
              eof: true,
              data_base64: Buffer.alloc(1024).toString("base64"),
            };
          },
        },
      }
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /incomplete/i);
    assert.equal(res.path, undefined);
  } finally {
    cleanup();
  }
});

test("send_file falls back safely for old executors and rejects files beyond the shell cap", async () => {
  const { workspace, store, cleanup } = makeTempEnv();
  try {
    const s = store.createSession({ title: "旧版沙盒" });
    const payload = Buffer.from("legacy-pdf-payload");
    const run = (shellResult: Record<string, unknown>) =>
      runBotCollabTool(
        "send_file",
        { path: "/home/user/legacy.pdf" },
        {
          store,
          config: { writeRoots: [workspace] },
          senderSessionId: s.id,
          executor: {
            async call(route: string) {
              if (route === "/read_binary") {
                const err: any = new Error("not found");
                err.status = 404;
                throw err;
              }
              assert.equal(route, "/shell");
              return shellResult;
            },
          },
        }
      );

    const small = await run({
      exit_code: 0,
      stderr: String(payload.length),
      stdout: payload.toString("base64"),
      truncated: false,
    });
    assert.equal(small.ok, true);
    assert.deepEqual(fs.readFileSync(small.path), payload);

    const tooLarge = await run({
      exit_code: 3,
      stderr: "20000",
      stdout: "",
      truncated: false,
    });
    assert.equal(tooLarge.ok, false);
    assert.match(tooLarge.error, /outdated|14000/i);

    const truncated = await run({
      exit_code: 0,
      stderr: "14000",
      stdout: Buffer.alloc(100).toString("base64"),
      truncated: true,
    });
    assert.equal(truncated.ok, false);
    assert.match(truncated.error, /truncated/i);
  } finally {
    cleanup();
  }
});

test("send_file legacy /shell fallback executes valid Python and safely quotes shell metacharacters", async () => {
  const { dir, workspace, store, cleanup } = makeTempEnv();
  try {
    const s = store.createSession({ title: "旧版沙盒真Shell" });
    const payload = Buffer.from("%PDF-1.7 real shell fallback test\n\x00\xff");
    const weirdName = "report $HOME $(echo pwned) 'quoted'.pdf";
    const remoteTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "twinklebot-legacy-shell-"));
    const fakeRemotePath = path.join(remoteTempDir, weirdName);
    fs.writeFileSync(fakeRemotePath, payload);

    try {
      const res = await runBotCollabTool(
        "send_file",
        { path: fakeRemotePath },
        {
          store,
          config: { writeRoots: [workspace] },
          senderSessionId: s.id,
          executor: {
            async call(route: string, body: any) {
              if (route === "/read_binary") {
                const err: any = new Error("not found");
                err.status = 404;
                throw err;
              }
              assert.equal(route, "/shell");
              const proc = spawnSync("bash", ["-c", String(body?.command || "")], {
                encoding: "utf8",
              });
              return {
                exit_code: proc.status ?? 1,
                stdout: proc.stdout || "",
                stderr: proc.stderr || "",
                truncated: false,
              };
            },
          },
        }
      );
      assert.equal(res.ok, true, `expected legacy shell command to succeed: ${res.error}`);
      assert.deepEqual(fs.readFileSync(res.path), payload);

      // Paths ending in '..' or '.' must report executor error cleanly instead of EISDIR on local temp staging
      const dotRes = await runBotCollabTool(
        "send_file",
        { path: path.join(dir, "..") },
        {
          store,
          config: { writeRoots: [workspace] },
          senderSessionId: s.id,
          executor: {
            async call() {
              return { ok: false, error: "not a regular file" };
            },
          },
        }
      );
      assert.equal(dotRes.ok, false);
      assert.match(dotRes.error, /not a regular file/i);
    } finally {
      fs.rmSync(remoteTempDir, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test("runTask delivers the model caption and attachment together before continuing to the final answer", async () => {
  const { dir, workspace, store, cleanup } = makeTempEnv();
  try {
    const s = store.createSession({ title: "文档助手" });
    const docxPath = path.join(dir, "周报.docx");
    fs.writeFileSync(docxPath, Buffer.from("PK\x03\x04mock-docx"));

    const caption = "周报已整理好。我接着核对下周安排。";
    const events: any[] = [];
    let turn = 0;
    const mockModel = {
      async nextTurn() {
        turn++;
        if (turn === 1) {
          return {
            text: "",
            thoughts: [],
            usage: { input: 10, output: 10 },
            outputSteps: [],
            calls: [
              {
                id: "call_send_1",
                name: "send_file",
                args: { path: docxPath, caption },
              },
            ],
          };
        }
        const delivery = events.find(e => e.type === "file_delivered");
        assert.ok(delivery, "the attachment must be published before the next model step starts");
        assert.match(delivery.text, /周报\.docx/);
        assert.equal(delivery.caption, caption);
        assert.ok(!events.some(e => e.type === "answer"));
        return {
          text: "已经为你整理好本周工作总结，请查收！",
          thoughts: [],
          usage: { input: 10, output: 10 },
          outputSteps: [],
          calls: [],
        };
      },
    };

    const result = await runTask({
      sessionId: s.id,
      userText: "把周报发给我",
      deps: {
        model: mockModel,
        executor: {
          async call() {
            return { png_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
          },
        },
        store,
        enableBotTools: true,
        config: {
          writeRoots: [workspace],
          defaultModel: "gemini-4-argon",
        },
        emit: (e: any) => events.push(e),
      },
    });

    assert.equal(result.status, "done");
    assert.match(result.text, /\[文件附件: 周报\.docx · 路径: /);
    const answerEvt = events.find((e) => e.type === "answer");
    assert.ok(answerEvt);
    const delivery = events.find(e => e.type === "file_delivered");
    assert.ok(delivery.deliveryId);
    assert.equal(delivery.caption, caption);
    assert.deepEqual(answerEvt.fileDeliveryIds, [delivery.deliveryId]);
    assert.match(answerEvt.text, /\[文件附件: 周报\.docx · 路径: /);
  } finally {
    cleanup();
  }
});

test("stopping an in-flight file transfer prevents late delivery", async () => {
  const { workspace, store, cleanup } = makeTempEnv();
  const control = createControl();
  const events: any[] = [];
  const bytes = Buffer.from("late file");
  try {
    const result = await runTask({
      sessionId: store.createSession({ title: "File transfer" }).id,
      userText: "请发一下文件",
      control,
      deps: {
        store,
        enableBotTools: true,
        config: { writeRoots: [workspace] },
        emit: (event: any) => events.push(event),
        executor: {
          async call(route: string) {
            if (route !== "/read_binary") return {};
            control.stop();
            return { ok: true, size: bytes.length, bytes: bytes.length, eof: true, data_base64: bytes.toString("base64") };
          },
        },
        model: {
          async nextTurn() {
            const call = { id: "late-file", name: "send_file", args: { path: "/remote/late-file.txt" } };
            return { text: "", calls: [call], outputSteps: [{ type: "function_call", ...call }] };
          },
        },
      },
    });
    assert.equal(result.status, "stopped");
    assert.ok(!events.some(event => event.type === "file_delivered"));
    assert.ok(!events.some(event => event.type === "result" && event.name === "send_file" && event.result?.ok));
  } finally {
    cleanup();
  }
});

test("server exposes download Content-Disposition on /api/workspace/file, /api/files/meta, and guards /api/files/open", async () => {
  const { dir, workspace, store, cleanup } = makeTempEnv();
  const staged = stageDeliveredFile({
    buffer: Buffer.from("PK\x03\x04hello-word"),
    fileName: "测试文档.docx",
    title: "测试文档.docx",
    workspaceRoot: workspace,
  });
  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, "SECRET=1");

  const server = createServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(dir, "data"),
      writeRoots: [workspace],
    },
    store,
    model: { async nextTurn() { return { calls: [], text: "" }; } },
    executor: { async call() { return {}; }, async health() { return true; } },
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;

  try {
    const dlRes = await fetch(
      `http://127.0.0.1:${port}${staged.downloadUrl}`
    );
    assert.equal(dlRes.status, 200);
    assert.equal(
      dlRes.headers.get("content-type"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert.match(
      dlRes.headers.get("content-disposition") || "",
      /attachment; filename\*=UTF-8''/
    );

    const metaRes = await fetch(
      `http://127.0.0.1:${port}/api/files/meta?path=${encodeURIComponent(staged.path)}`
    );
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.equal(metaJson.exists, true);
    assert.equal(metaJson.size, 14);
    assert.equal(metaJson.ext, ".docx");
    assert.equal(metaJson.inWorkspace, true);

    const blockedMeta = await fetch(
      `http://127.0.0.1:${port}/api/files/meta?path=${encodeURIComponent(envFile)}`
    );
    assert.equal(blockedMeta.status, 403);

    const blockedOpen = await fetch(`http://127.0.0.1:${port}/api/files/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: envFile }),
    });
    assert.equal(blockedOpen.status, 403);

    const missingOpen = await fetch(`http://127.0.0.1:${port}/api/files/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: path.join(dir, "missing.docx") }),
    });
    assert.equal(missingOpen.status, 404);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    cleanup();
  }
});
