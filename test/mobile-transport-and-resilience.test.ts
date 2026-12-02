import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  normalizeAccountsState,
  upsertLanAccount,
  removeCloudAccount,
} from "../src/shared/accounts-store.js";
import { ZH_CN_MESSAGES } from "../src/shared/i18n.js";

test("accounts-store supports paired LAN computer nodes alongside local and cloud accounts", () => {
  const init = normalizeAccountsState(null, "");
  const s1 = upsertLanAccount(init, {
    instanceId: "mac-123",
    name: "MacBook Pro",
    baseUrl: "http://192.168.1.25:3230",
    deviceToken: "tok-lan-abc",
    hostname: "MacBook-Pro.local",
    platform: "darwin",
  });
  const lan = s1.accounts.find((a) => a.type === "lan");
  assert.ok(lan);
  assert.equal(lan.baseUrl, "http://192.168.1.25:3230");
  assert.equal(lan.wsUrl, "ws://192.168.1.25:3230/ws");
  assert.equal(lan.authToken, "tok-lan-abc");
  assert.equal(lan.instanceId, "mac-123");

  // Updating by same instanceId updates in place without duplicates
  const s1b = upsertLanAccount(s1, {
    instanceId: "mac-123",
    name: "MacBook Pro",
    baseUrl: "http://192.168.1.33:3230",
    deviceToken: "tok-lan-new",
  });
  assert.equal(s1b.accounts.filter((a) => a.type === "lan").length, 1);
  assert.equal(s1b.accounts.find((a) => a.type === "lan")?.baseUrl, "http://192.168.1.33:3230");

  const s2 = removeCloudAccount(s1b, lan.id);
  assert.equal(s2.accounts.some((a) => a.id === lan.id), false);
});

test("public/app.js implements mobile LAN fast-fail, foreground WS reconnect, and host offline state", async () => {
  const { readWebDistJs, readWebSourceTs } = await import("./helpers/react-test-helpers.js");
  const appJs = readWebSourceTs();
  const distJs = readWebDistJs();
  assert.ok(appJs.includes("./mobile-bridge.js"));
  assert.ok(distJs.includes("./mobile-bridge.js"));
  assert.ok(appJs.includes("triggerLanUnreachableFallback"));
  assert.ok(appJs.includes("/api/lan/pair/request"));
  assert.ok(appJs.includes("/api/lan/pair/verify"));
  assert.ok(appJs.includes("/api/computer/hosts"));
  assert.ok(
    appJs.includes("mobile.hostOffline") &&
      ZH_CN_MESSAGES["mobile.hostOffline"] === "宿主机离线/不可用"
  );
  assert.ok(appJs.includes("onAppForeground"));

  const bridgeJs = fs.readFileSync(path.resolve("public/dist/mobile-bridge.js"), "utf8");
  assert.ok(bridgeJs.includes("baseUrl"), "discoverLanDevices must preserve baseUrl for LAN pairing");
  assert.ok(appJs.includes("syncSessionsAndActiveOnReconnect"));
  assert.ok(appJs.includes("activeState"));
});

test("GET /api/sessions/:id reports live activeState so mobile reconnect clears stale status bubbles", async (t) => {
  const os = await import("node:os");
  const { createStore } = await import("../src/store/index.js");
  const { createServer } = await import("../src/server/index.js");
  const tmpDir = fs.mkdtempSync(path.join(os.default.tmpdir(), "gb-session-activestate-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = createStore(tmpDir);
  const sBusy = store.createSession({ title: "Busy Bot" });
  const sDone = store.createSession({ title: "Done Bot" });
  store.updateSession(sDone.id, { status: "done" });

  const srv = createServer({
    store,
    runner: {
      status: () => ({ sessionId: sBusy.id, state: "running" }),
      activeSessions: () => ({ [sBusy.id]: "running" }),
      queueStatus: () => 0,
      subscribe: () => () => {},
      broadcastGlobal: () => {},
      stop: () => {},
    },
    executor: { health: async () => ({ ok: true }) },
    config: { port: 0, writeRoots: [tmpDir] },
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const busyRes = await fetch(`${base}/api/sessions/${sBusy.id}`).then((r) => r.json());
  assert.equal(busyRes.activeState, "running");

  const doneRes = await fetch(`${base}/api/sessions/${sDone.id}`).then((r) => r.json());
  assert.equal(doneRes.activeState, null);
});

test("LAN unreachable offline modal does not re-pop repeatedly after dismissal or during reload/poll cascades", async (t) => {
  const { ssr, renderAppHtml } = await import("./helpers/react-test-helpers.js");
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  const lanAccountsState = {
    activeAccountId: "lan-mac",
    accounts: [
      { id: "local", type: "local", name: "本地电脑", baseUrl: "", wsUrl: "" },
      {
        id: "lan-mac",
        type: "lan",
        name: "MacBook Pro",
        baseUrl: "http://192.168.1.99:3230",
        wsUrl: "ws://192.168.1.99:3230/ws",
        authToken: "lan-tok",
      },
    ],
  };

  ssr.resetStoreForTest({
    accountsState: lanAccountsState,
    activeBaseUrl: "http://192.168.1.99:3230",
    activeWsUrl: "ws://192.168.1.99:3230/ws",
    activeAuthToken: "lan-tok",
    accountEpoch: 1,
  });

  // 1) Initial network failure marks LAN offline and shows non-blocking banner (no jarring blocking modal on first glitch)
  let fetchUrls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    fetchUrls.push(String(url));
    throw new TypeError("Failed to fetch");
  }) as any;

  await ssr.reloadWorkspaceForActiveAccount(1);
  assert.equal(ssr.getState().lanOfflineModalShown, false, "first disconnect must use non-blocking banner instead of blocking modal");
  assert.equal(ssr.getState().lanNodeOffline, true);
  // Early-exit stops reload cascade right after /api/config fails instead of firing settings/sessions/schedules/usage
  assert.deepEqual(fetchUrls, ["http://192.168.1.99:3230/api/config"]);

  // 2) Forced legacy modal still opens when explicitly requested, and dismissing keeps offline dot red
  ssr.triggerLanUnreachableFallback(new TypeError("Failed to fetch"), { forceModal: true });
  assert.equal(ssr.getState().lanOfflineModalShown, true);
  ssr.dismissLanOfflineModal();
  assert.equal(ssr.getState().lanOfflineModalShown, false);
  assert.equal(ssr.getState().lanOfflineDismissed, true);
  assert.equal(ssr.getState().lanNodeOffline, true);

  const dismissedHtml = renderAppHtml({
    accountsState: lanAccountsState,
    lanOfflineModalShown: false,
    lanNodeOffline: true,
    lanOfflineDismissed: true,
  });
  assert.ok(dismissedHtml.includes('id="mobile-node-dot" class="mobile-node-dot" data-online="false"'));
  assert.ok(dismissedHtml.includes('id="mobile-lan-offline-close-btn"'));

  ssr.triggerLanUnreachableFallback(new TypeError("Failed to fetch"));
  assert.equal(ssr.getState().lanOfflineModalShown, false, "background trigger after dismiss must not re-open modal");

  // 3) Deliberate AbortError from caller signal must not open offline modal or mark offline
  ssr.resetStoreForTest({
    accountsState: lanAccountsState,
    activeBaseUrl: "http://192.168.1.99:3230",
    accountEpoch: 2,
  });
  const callerAbort = new AbortController();
  callerAbort.abort();
  globalThis.fetch = (async (_url: string, init: any) => {
    if (init?.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    return new Response("{}", { status: 200 });
  }) as any;
  await assert.rejects(() => ssr.apiFetch("/api/usage", { signal: callerAbort.signal }));
  assert.equal(ssr.getState().lanOfflineModalShown, false);
  assert.equal(ssr.getState().lanNodeOffline, false);

  // 4) Clicking Retry ("留在此页重试") while still offline closes modal and stays dismissed without popping again
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as any;
  const retriedOk = await ssr.retryActiveLanConnection(2);
  assert.equal(retriedOk, false);
  assert.equal(ssr.getState().lanOfflineModalShown, false);
  assert.equal(ssr.getState().lanOfflineDismissed, true);
  assert.equal(ssr.getState().lanNodeOffline, true);

  // 5) Once LAN becomes reachable again, offline & dismissal flags reset cleanly
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith("/api/system/health")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(url).endsWith("/api/sessions")) {
      return new Response(JSON.stringify({ sessions: [], activeSessions: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as any;
  await ssr.apiFetch("/api/system/health");
  assert.equal(ssr.getState().lanNodeOffline, false);
  assert.equal(ssr.getState().lanOfflineDismissed, false);
  assert.equal(ssr.getState().lanOfflineModalShown, false);

  ssr.triggerLanUnreachableFallback(new TypeError("Failed to fetch"));
  assert.equal(ssr.getState().lanNodeOffline, true);
  assert.equal(ssr.getState().lanOfflineModalShown, false, "non-blocking banner handles subsequent disconnects without modal interruption");
});

test("apiFetch removes its abort listener from baseSignal in finally to prevent listener leaks", async (t) => {
  const { ssr } = await import("./helpers/react-test-helpers.js");
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  ssr.resetStoreForTest({
    accountsState: {
      activeAccountId: "cloud-1",
      accounts: [
        { id: "cloud-1", type: "cloud", name: "Cloud", baseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9/ws" },
      ],
    },
    activeBaseUrl: "http://127.0.0.1:9",
    accountEpoch: 10,
  });

  const baseController = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = baseController.signal.addEventListener.bind(baseController.signal);
  const origRemove = baseController.signal.removeEventListener.bind(baseController.signal);
  baseController.signal.addEventListener = ((type: string, listener: any, opts?: any) => {
    if (type === "abort") added += 1;
    return origAdd(type, listener, opts);
  }) as any;
  baseController.signal.removeEventListener = ((type: string, listener: any, opts?: any) => {
    if (type === "abort") removed += 1;
    return origRemove(type, listener, opts);
  }) as any;

  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as any;

  for (let i = 0; i < 20; i++) {
    await ssr.apiFetch("/api/usage", { signal: baseController.signal, timeoutMs: 5000 });
  }
  assert.equal(added, 20);
  assert.equal(removed, 20);
});

test("renderEmptyState and switchAccount always clear stale sessionLoading state", async (t) => {
  const { ssr } = await import("./helpers/react-test-helpers.js");
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  ssr.resetStoreForTest({
    sessionLoading: true,
    activeSessionId: "bot-1",
    accountsState: {
      activeAccountId: "cloud-1",
      accounts: [
        { id: "cloud-1", type: "cloud", name: "Cloud 1", baseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9/ws" },
        { id: "cloud-2", type: "cloud", name: "Cloud 2", baseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9/ws" },
      ],
    },
    activeBaseUrl: "http://127.0.0.1:9",
    accountEpoch: 1,
  });

  ssr.renderEmptyState();
  assert.equal(ssr.getState().sessionLoading, false);

  // Start switchAccount to an offline/failing endpoint while sessionLoading was true
  ssr.setState({ sessionLoading: true, activeSessionId: "bot-1" });
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as any;
  const switchPromise = ssr.switchAccount("cloud-2", { silent: true });
  // Synchronously cleared when switching accounts before async reload resolves
  assert.equal(ssr.getState().sessionLoading, false);
  await switchPromise.catch(() => {});
  assert.equal(ssr.getState().sessionLoading, false);
});

test("uploadAndStageFiles uses extended upload timeout, suppresses false offline escalation, and settles FileReader/HTTP failures", async (t) => {
  const { ssr } = await import("./helpers/react-test-helpers.js");
  const ssrAny = ssr as any;
  const prevFetch = globalThis.fetch;
  const prevFileReader = (globalThis as any).FileReader;
  const prevFile = (globalThis as any).File;
  t.after(() => {
    globalThis.fetch = prevFetch;
    (globalThis as any).FileReader = prevFileReader;
    (globalThis as any).File = prevFile;
    ssrAny.clearNetworkMonitorTimers();
  });

  if (typeof (globalThis as any).File !== "function") {
    (globalThis as any).File = class MockFile {
      name: string;
      size: number;
      type: string;
      constructor(parts: any[], name: string, opts: any = {}) {
        this.name = name;
        this.size = parts.reduce((acc, p) => acc + String(p).length, 0);
        this.type = opts.type || "text/plain";
      }
    };
  }

  const setupCloudState = () => {
    ssrAny.resetStoreForTest({
      isMobileClient: true,
      activeSessionId: "bot-upload",
      activeBaseUrl: "https://relay.example.com",
      activeAuthToken: "relay-tok",
      accountEpoch: 5,
      accountsState: {
        activeAccountId: "cloud-relay",
        accounts: [
          {
            id: "cloud-relay",
            type: "cloud",
            name: "Relay",
            baseUrl: "https://relay.example.com",
            authToken: "relay-tok",
          },
        ],
      },
    });
    ssrAny.clearNetworkMonitorTimers();
  };

  // 1. Successful upload: verifies extended timeout + no slow banner + stages pendingAttachments
  setupCloudState();
  let readerMode: "ok" | "error" = "ok";
  (globalThis as any).FileReader = class MockFileReader {
    result: string | null = null;
    error: Error | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    abort() {}
    readAsDataURL() {
      queueMicrotask(() => {
        if (readerMode === "error") {
          this.error = new Error("unreadable content uri");
          this.onerror?.();
          return;
        }
        this.result = "data:text/plain;base64,aGVsbG8=";
        this.onload?.();
      });
    }
  };

  let seenAuth = "";
  globalThis.fetch = (async (_url: string, init: any) => {
    seenAuth = init?.headers?.Authorization || "";
    return new Response(
      JSON.stringify({
        ok: true,
        name: "note.txt",
        path: "/tmp/uploads/note.txt",
        size: 5,
        isMedia: false,
        url: "/api/workspace/file?path=%2Ftmp%2Fuploads%2Fnote.txt",
      }),
      { status: 201 }
    );
  }) as any;

  await ssrAny.uploadAndStageFiles([new File(["hello"], "note.txt", { type: "text/plain" })]);
  assert.equal(seenAuth, "Bearer relay-tok");
  assert.equal(ssrAny.getState().uploadingAttachments.length, 0);
  assert.equal(ssrAny.getState().pendingAttachments.length, 1);
  assert.equal(ssrAny.getState().networkHealth.status, "online");

  // 2. FileReader error: settles cleanly without hanging and clears uploadingAttachments + shows toast
  setupCloudState();
  readerMode = "error";
  await ssrAny.uploadAndStageFiles([new File(["hello"], "broken.bin")]);
  assert.equal(ssrAny.getState().uploadingAttachments.length, 0);
  assert.equal(ssrAny.getState().pendingAttachments.length, 0);
  assert.ok(String(ssrAny.getState().toast?.message || "").includes("broken.bin"));

  // 3. Network failure/timeout during upload: clears uploadingAttachments, shows toast, does NOT pop disconnected gate
  setupCloudState();
  readerMode = "ok";
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as any;
  await ssrAny.uploadAndStageFiles([new File(["hello"], "slow.pdf")]);
  assert.equal(ssrAny.getState().uploadingAttachments.length, 0);
  assert.equal(ssrAny.getState().pendingAttachments.length, 0);
  assert.ok(String(ssrAny.getState().toast?.message || "").includes("slow.pdf"));
  assert.notEqual(ssrAny.getState().networkHealth.status, "offline");
  assert.equal(ssrAny.shouldShowAccountDisconnectedGate(ssrAny.getState()), false);
});
