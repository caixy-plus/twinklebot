import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PROJECT_ROOT, ssr } from "./helpers/react-test-helpers.js";
import { ZH_CN_MESSAGES } from "../src/shared/i18n-zh.js";
import { EN_MESSAGES } from "../src/shared/i18n-en.js";

const MARKDOWN_UTILS_URL = pathToFileURL(
  path.join(PROJECT_ROOT, "public", "dist", "markdown-utils.js")
).href;
const MOBILE_UI_URL = pathToFileURL(
  path.join(PROJECT_ROOT, "public", "dist", "mobile-ui.js")
).href;

test("apiFetch only attaches Authorization header for active backend origin and basePath", async (t) => {
  const prevFetch = globalThis.fetch;
  const capturedHeaders: Array<{ url: string; auth: string | undefined }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const h = (init?.headers || {}) as Record<string, string>;
    capturedHeaders.push({
      url: String(input),
      auth: h.Authorization || h.authorization,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = prevFetch;
    ssr.clearNetworkMonitorTimers();
    ssr.disconnectRealtimeTransport();
    ssr.resetStoreForTest();
  });

  // 1. Subpath cloud backend
  ssr.resetStoreForTest({
    activeBaseUrl: "https://cloud.example.com/bot?source=mac",
    activeAuthToken: "secret-tok-123",
    accountsState: {
      activeAccountId: "cloud-1",
      accounts: [
        {
          id: "cloud-1",
          type: "cloud",
          name: "Cloud",
          baseUrl: "https://cloud.example.com/bot?source=mac",
          authToken: "secret-tok-123",
        },
      ],
    },
    accountEpoch: 101,
  });

  await ssr.apiFetch("/api/usage");
  await ssr.apiFetch("https://cloud.example.com/bot/api/workspace/file?path=chart.svg");
  await ssr.apiFetch("https://cloud.example.com/other/collect.svg");
  await ssr.apiFetch("https://attacker.example/collect.svg");
  await ssr.apiFetch("http://127.0.0.1:3230/api/desktop/wake");

  assert.equal(capturedHeaders[0].auth, "Bearer secret-tok-123");
  assert.equal(capturedHeaders[1].auth, "Bearer secret-tok-123");
  assert.equal(capturedHeaders[2].auth, undefined);
  assert.equal(capturedHeaders[3].auth, undefined);
  assert.equal(capturedHeaders[4].auth, undefined);

  // 2. Empty activeBaseUrl in SSR (no window) falls back to http://127.0.0.1:3230
  capturedHeaders.length = 0;
  ssr.resetStoreForTest({
    activeBaseUrl: "",
    activeAuthToken: "local-tok-456",
    accountEpoch: 102,
  });

  await ssr.apiFetch("/api/sessions");
  await ssr.apiFetch("https://attacker.example/collect.svg");
  assert.equal(capturedHeaders[0].auth, "Bearer local-tok-456");
  assert.equal(capturedHeaders[1].auth, undefined);

  // 3. Invalid or unsupported persisted activeBaseUrl fails closed without throwing
  for (const badBase of ["not-a-valid-url", "ftp://invalid.example.com"]) {
    capturedHeaders.length = 0;
    ssr.resetStoreForTest({
      activeBaseUrl: badBase,
      activeAuthToken: "secret-tok-bad",
      accountEpoch: 103,
    });
    await ssr.apiFetch("http://127.0.0.1:3230/api/usage");
    assert.equal(capturedHeaders[0].auth, undefined, `expected no auth for invalid base ${badBase}`);
  }
});

test("parseMarkdownBlocks and isSafeMarkdownImageUrl reject unsafe image URL schemes", async () => {
  const mdUtils: any = await import(MARKDOWN_UTILS_URL);
  const { parseMarkdownBlocks, isSafeMarkdownImageUrl } = mdUtils;

  for (const unsafe of [
    "javascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "file:///etc/passwd",
    "blob:https://example.com/123",
    "//attacker.example/evil.png",
    "/\\attacker.example/evil.png",
    "\\\\attacker.example\\evil.png",
    "/foo\\bar.png",
    "images\\preview.png",
    "https://example.com\\evil.png",
    "data:image/png;charset=utf-8,abc",
    "data:image/png,rawdata",
    "custom:payload",
  ]) {
    assert.equal(isSafeMarkdownImageUrl(unsafe), false, `expected rejected: ${unsafe}`);
    const blocks = parseMarkdownBlocks(`![x](${unsafe})`);
    assert.equal(
      blocks.some((b: any) => b.type === "attachment_image"),
      false,
      `unsafe URL must not become attachment_image: ${unsafe}`
    );
  }

  for (const safe of [
    "https://example.com/img.png",
    "http://127.0.0.1:3230/api/workspace/file?path=a.png",
    "/api/workspace/file?path=a.png",
    "/api/workspace/file?path=C:\\Users\\a.png",
    "images/preview.webp",
    "data:image/png;base64,iVBORw0KGgo=",
    "data:image/jpeg;base64,/9j/4AAQ",
    "data:image/webp;base64,UklGR",
    "data:image/gif;base64,R0lGODlh",
  ]) {
    assert.equal(isSafeMarkdownImageUrl(safe), true, `expected allowed: ${safe}`);
  }

  const parsedSafe = parseMarkdownBlocks(
    "[图片附件: chart.png](/api/workspace/file?path=chart.png)\n![bad](data:text/html,boom)"
  );
  assert.equal(
    parsedSafe.filter((b: any) => b.type === "attachment_image").length,
    1
  );
  assert.equal(parsedSafe[0].url, "/api/workspace/file?path=chart.png");
});

test("omitDeliveredAttachments removes all attachment blocks in multi-block deliveries", async () => {
  const mdUtils: any = await import(MARKDOWN_UTILS_URL);
  const { omitDeliveredAttachments } = mdUtils;

  const delivery = [
    "以下是本次生成的文件：",
    "[文件附件: report.pdf · 路径: /tmp/report.pdf]",
    "[图片附件: chart.png](/api/workspace/file?path=/tmp/chart.png)",
  ].join("\n");

  const answer = [
    "已完成整理。",
    "[文件附件: report.pdf · 路径: /tmp/report.pdf]",
    "[图片附件: chart.png](/api/workspace/file?path=/tmp/chart.png)",
    "[文件附件: keep.txt · 路径: /tmp/keep.txt]",
  ].join("\n");

  const result = omitDeliveredAttachments(answer, [delivery]);
  assert.ok(result.includes("已完成整理。"));
  assert.ok(result.includes("keep.txt"));
  assert.equal(result.includes("report.pdf"), false);
  assert.equal(result.includes("chart.png"), false);
});

test("switchAccount clears cross-account relay, billing, and usage caches", async (t) => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError("offline");
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = prevFetch;
    ssr.clearNetworkMonitorTimers();
    ssr.disconnectRealtimeTransport();
    ssr.resetStoreForTest();
  });

  ssr.resetStoreForTest({
    accountsState: {
      activeAccountId: "cloud-1",
      accounts: [
        { id: "cloud-1", type: "cloud", name: "C1", baseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9/ws" },
        { id: "cloud-2", type: "cloud", name: "C2", baseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9/ws" },
      ],
    },
    activeBaseUrl: "http://127.0.0.1:9",
    accountEpoch: 1,
    relayStatus: { config: { mode: "external", publicUrl: "https://old.example" } },
    relayInvite: { inviteUri: "twinkle://old", qrSvg: "<svg/>", publicUrl: "https://old.example", lanUrl: "" },
    providerBilling: { total: 42 },
    lastGlobalUsagePayload: { totalTokens: 999 },
    lastSessionUsagePayloads: { s1: { totalTokens: 123 } },
  });

  const p = ssr.switchAccount("cloud-2", { silent: true });
  assert.equal(ssr.getState().relayStatus, null);
  assert.equal(ssr.getState().relayInvite, null);
  assert.equal(ssr.getState().providerBilling, null);
  assert.equal(ssr.getState().lastGlobalUsagePayload, null);
  assert.deepEqual(ssr.getState().lastSessionUsagePayloads, {});
  await p.catch(() => {});
});

test("silent reconnect sync preserves in-flight non-file live events while still dropping rewound pre-fetch events", async (t) => {
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    ssr.clearNetworkMonitorTimers();
    ssr.disconnectRealtimeTransport();
    ssr.resetStoreForTest();
  });

  const session = { id: "sync-sess", title: "Sync", status: "running" };

  // 1. In-flight non-file answer (seq: 2) arrives while snapshot [seq: 1] is pending
  let release1!: (res: Response) => void;
  globalThis.fetch = (async () => new Promise<Response>((r) => { release1 = r; })) as typeof fetch;

  ssr.resetStoreForTest({
    sessions: [session],
    activeSessionId: session.id,
    streamItems: [{ kind: "message", id: "m1", role: "user", seq: 1, text: "hello" }],
    renderedSeqs: new Set([1]),
    sessionStatus: "running",
  });

  ssr.runtimeRefs.nextSelectOpts = { preserveScrollIfUnpinned: true };
  const selecting1 = ssr.selectSession(session.id);

  ssr.handleRealtimePayload({
    type: "answer",
    sessionId: session.id,
    seq: 2,
    text: "in-flight reply",
  });
  assert.ok(ssr.getState().streamItems.some((it: any) => it.seq === 2));

  release1(
    Response.json({
      session,
      activeState: "running",
      events: [{ type: "user_message", seq: 1, text: "hello" }],
    })
  );
  await selecting1;
  assert.ok(
    ssr.getState().streamItems.some((it: any) => it.seq === 2 && it.text === "in-flight reply"),
    "in-flight non-file live event with seq > newestHistorySeq must survive silent reconnect sync"
  );

  // 2. Pre-existing seq: 2 already rendered before fetch must be dropped when server snapshot only has [seq: 1]
  let release2!: (res: Response) => void;
  globalThis.fetch = (async () => new Promise<Response>((r) => { release2 = r; })) as typeof fetch;

  ssr.resetStoreForTest({
    sessions: [session],
    activeSessionId: session.id,
    streamItems: [
      { kind: "message", id: "m1", role: "user", seq: 1, text: "hello" },
      { kind: "message", id: "m2", role: "bot", seq: 2, text: "rewound reply" },
    ],
    renderedSeqs: new Set([1, 2]),
    sessionStatus: "idle",
  });

  ssr.runtimeRefs.nextSelectOpts = { preserveScrollIfUnpinned: true };
  const selecting2 = ssr.selectSession(session.id);
  release2(
    Response.json({
      session: { ...session, status: "idle" },
      activeState: null,
      events: [{ type: "user_message", seq: 1, text: "hello" }],
    })
  );
  await selecting2;
  assert.equal(
    ssr.getState().streamItems.some((it: any) => it.seq === 2),
    false,
    "pre-fetch seq missing from server snapshot must be removed on rewind"
  );
});

test("connectGlobalSse clears old EventSource handlers and clears wsReconnectTimer on open", async (t) => {
  const prevES = (globalThis as any).EventSource;

  class MockEventSource {
    url: string;
    onopen: (() => void) | null = null;
    onmessage: ((evt: any) => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const instances: MockEventSource[] = [];

  (globalThis as any).EventSource = MockEventSource;
  t.after(() => {
    (globalThis as any).EventSource = prevES;
    ssr.disconnectRealtimeTransport();
    ssr.clearNetworkMonitorTimers();
    ssr.resetStoreForTest();
  });

  ssr.resetStoreForTest({
    activeBaseUrl: "http://127.0.0.1:3230",
    activeAuthToken: "tok",
    accountEpoch: 7,
  });

  ssr.connectGlobalSse(7);
  assert.equal(instances.length, 1);
  const first = instances[0];
  assert.equal(typeof first.onopen, "function");
  const staleOnMessage = first.onmessage;
  const staleOnError = first.onerror;

  ssr.connectGlobalSse(7);
  assert.equal(instances.length, 2);
  assert.equal(first.closed, true);
  assert.equal(first.onopen, null);
  assert.equal(first.onmessage, null);
  assert.equal(first.onerror, null);

  // Stale EventSource handlers invoked after replacement must be ignored
  ssr.setState({
    activeSessionId: "stale-es-sess",
    streamItems: [],
    renderedSeqs: new Set(),
  });
  const second = instances[1];
  const secondTimerBefore = ssr.runtimeRefs.sseConnectTimeoutTimer;
  staleOnMessage?.({
    data: JSON.stringify({
      type: "answer",
      sessionId: "stale-es-sess",
      seq: 99,
      text: "from stale es",
    }),
  });
  assert.equal(ssr.getState().streamItems.length, 0);
  staleOnError?.();
  assert.equal(ssr.runtimeRefs.eventSource, second);
  assert.equal(ssr.runtimeRefs.sseConnectTimeoutTimer, secondTimerBefore);
  assert.equal(ssr.runtimeRefs.wsReconnectTimer, null);

  let reconnectFired = false;
  ssr.runtimeRefs.wsReconnectTimer = setTimeout(() => {
    reconnectFired = true;
  }, 5000);
  second.onopen?.();
  assert.equal(ssr.runtimeRefs.wsReconnectTimer, null);
  assert.equal(reconnectFired, false);
});

test("connectRealtimeTransport ignores stale WebSocket onerror and onclose handlers", async (t) => {
  const prevWS = (globalThis as any).WebSocket;
  const prevES = (globalThis as any).EventSource;
  const wsInstances: MockWebSocket[] = [];
  const esInstances: any[] = [];

  class MockWebSocket {
    url: string;
    onopen: (() => void) | null = null;
    onmessage: ((evt: any) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    closed = false;
    constructor(url: string) {
      this.url = url;
      wsInstances.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  class MockEventSource {
    onopen: (() => void) | null = null;
    onmessage: ((evt: any) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      esInstances.push(this);
    }
    close() {}
  }

  (globalThis as any).WebSocket = MockWebSocket;
  (globalThis as any).EventSource = MockEventSource;
  t.after(() => {
    (globalThis as any).WebSocket = prevWS;
    (globalThis as any).EventSource = prevES;
    ssr.disconnectRealtimeTransport();
    ssr.clearNetworkMonitorTimers();
    ssr.resetStoreForTest();
  });

  ssr.resetStoreForTest({
    activeBaseUrl: "http://127.0.0.1:3230",
    activeWsUrl: "ws://127.0.0.1:3230/ws",
    activeAuthToken: "tok",
    accountEpoch: 9,
  });

  const connectRealtimeTransport = (ssr as any).connectRealtimeTransport as () => void;
  connectRealtimeTransport();
  assert.equal(wsInstances.length, 1);
  const firstWs = wsInstances[0];
  const staleOnError = firstWs.onerror;
  const staleOnClose = firstWs.onclose;

  connectRealtimeTransport();
  assert.equal(wsInstances.length, 2);
  const secondWs = wsInstances[1];
  const secondTimerBefore = ssr.runtimeRefs.wsConnectTimeoutTimer;

  staleOnError?.();
  staleOnClose?.();
  assert.equal(ssr.runtimeRefs.wsSocket, secondWs);
  assert.equal(ssr.runtimeRefs.wsConnectTimeoutTimer, secondTimerBefore);
  assert.equal(ssr.runtimeRefs.eventSource, null);
  assert.equal(esInstances.length, 0);
  assert.equal(ssr.runtimeRefs.wsReconnectTimer, null);
});

test("initKeyboardViewportSync returns a disposer that removes all global listeners", async (t) => {
  const mobileUi: any = await import(MOBILE_UI_URL);
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;

  const makeTarget = () => {
    const counts = new Map<string, number>();
    const map = new Map<string, Set<Function>>();
    return {
      addEventListener(type: string, fn: Function) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type)!.add(fn);
        counts.set(type, map.get(type)!.size);
      },
      removeEventListener(type: string, fn: Function) {
        map.get(type)?.delete(fn);
        counts.set(type, map.get(type)?.size || 0);
      },
      activeCount() {
        let total = 0;
        for (const set of map.values()) total += set.size;
        return total;
      },
    };
  };

  const vv = Object.assign(makeTarget(), { height: 800, width: 390, offsetTop: 0 });
  const win = Object.assign(makeTarget(), {
    visualViewport: vv,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
  });
  const doc = Object.assign(makeTarget(), {
    getElementById() {
      return null;
    },
    documentElement: {
      scrollTop: 0,
      style: { removeProperty() {}, setProperty() {} },
    },
    body: { scrollTop: 0 },
  });

  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  t.after(() => {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  });

  const dispose = mobileUi.initKeyboardViewportSync({ onKeyboardOpen() {} });
  assert.equal(typeof dispose, "function");
  assert.equal(vv.activeCount(), 2);
  assert.equal(win.activeCount(), 3);
  assert.equal(doc.activeCount(), 4);

  dispose();
  assert.equal(vv.activeCount(), 0);
  assert.equal(win.activeCount(), 0);
  assert.equal(doc.activeCount(), 0);
});

test("zh-CN and en-US i18n strings replace legacy node/节点 jargon with account/server terminology", () => {
  for (const key of [
    "sidebar.nodesAndSettings",
    "settings.diagConnectedNodeOutdated",
    "mobile.settingsAria",
    "mobile.aboutNodeOutdated",
  ] as const) {
    assert.equal(
      ZH_CN_MESSAGES[key].includes("节点"),
      false,
      `${key} must not contain 节点`
    );
    assert.equal(
      /\bnode(?:s)?\b/i.test(EN_MESSAGES[key]),
      false,
      `${key} must not contain node jargon in en-US`
    );
  }
});

test("computeDesktopResponsivePanePatch batches breakpoint crossings and skips same-band resizes", () => {
  assert.deepEqual(
    ssr.computeDesktopResponsivePanePatch({
      width: 680,
      prevWidth: 1200,
      currentInspectorOpen: true,
      currentSidebarCompact: false,
      preferredInspectorOpen: true,
      preferredSidebarCompact: false,
    }),
    { inspectorOpen: false, sidebarCompact: true }
  );

  assert.equal(
    ssr.computeDesktopResponsivePanePatch({
      width: 1050,
      prevWidth: 1100,
      currentInspectorOpen: true,
      currentSidebarCompact: false,
      preferredInspectorOpen: true,
      preferredSidebarCompact: false,
    }),
    null
  );
  assert.equal(
    ssr.computeDesktopResponsivePanePatch({
      width: 960,
      prevWidth: 1050,
      currentInspectorOpen: true,
      currentSidebarCompact: false,
      preferredInspectorOpen: true,
      preferredSidebarCompact: false,
    }),
    null
  );
  assert.equal(
    ssr.computeDesktopResponsivePanePatch({
      width: 800,
      prevWidth: 880,
      currentInspectorOpen: false,
      currentSidebarCompact: false,
      preferredInspectorOpen: true,
      preferredSidebarCompact: false,
    }),
    null
  );

  assert.deepEqual(
    ssr.computeDesktopResponsivePanePatch({
      width: 1280,
      prevWidth: 680,
      currentInspectorOpen: false,
      currentSidebarCompact: true,
      preferredInspectorOpen: true,
      preferredSidebarCompact: false,
    }),
    { inspectorOpen: true, sidebarCompact: false }
  );
});

test("initKeyboardViewportSync avoids redundant desktop style mutations and cleans up after mobile->desktop transition", async (t) => {
  const mobileUi: any = await import(MOBILE_UI_URL);
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;

  const makeTarget = () => {
    const map = new Map<string, Set<Function>>();
    return {
      addEventListener(type: string, fn: Function) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: Function) {
        map.get(type)?.delete(fn);
      },
      emit(type: string) {
        for (const fn of map.get(type) || []) fn();
      },
    };
  };

  let removeCalls = 0;
  let setCalls = 0;
  let mobileMode = false;
  const shell = {
    style: { height: "" },
    dataset: {} as Record<string, string>,
    classList: {
      remove() {},
      toggle() {},
    },
  };
  const vv = Object.assign(makeTarget(), { height: 800, width: 1280, offsetTop: 0 });
  const win: any = Object.assign(makeTarget(), {
    visualViewport: vv,
    twinklebotDesktop: { isElectron: true },
    Capacitor: { isNativePlatform: () => mobileMode },
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
  });
  const doc = Object.assign(makeTarget(), {
    getElementById(id: string) {
      return id === "app-shell" ? shell : null;
    },
    querySelector() {
      return null;
    },
    documentElement: {
      dataset: { electron: "true" },
      scrollTop: 0,
      style: {
        removeProperty() {
          removeCalls += 1;
        },
        setProperty() {
          setCalls += 1;
        },
      },
    },
    body: { scrollTop: 0 },
  });

  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  t.after(() => {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  });

  const dispose = mobileUi.initKeyboardViewportSync({ onKeyboardOpen() {} });
  win.emit("resize");
  win.emit("resize");
  vv.emit("resize");
  assert.equal(removeCalls, 0);
  assert.equal(setCalls, 0);

  // Switch to non-Electron mobile viewport, apply metrics once, then transition back to desktop
  win.twinklebotDesktop = undefined;
  doc.documentElement.dataset.electron = "false";
  mobileMode = true;
  win.emit("resize");
  assert.equal(setCalls, 1);

  mobileMode = false;
  win.twinklebotDesktop = { isElectron: true };
  doc.documentElement.dataset.electron = "true";
  win.emit("resize");
  assert.equal(removeCalls, 1);

  win.emit("resize");
  assert.equal(removeCalls, 1);

  dispose();
});
