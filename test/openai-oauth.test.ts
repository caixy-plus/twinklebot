import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createOpenAiOAuthManager,
  DEFAULT_CHATGPT_OAUTH_MODELS,
  filterAndSortChatGptModels,
  normalizeAgentHostId,
  OPENAI_DYNAMIC_CLIENT_ID,
  OPENAI_PLAN_USAGE_SCOPE,
} from "../src/lib/openai-oauth.js";
import { getModelContextWindow } from "../src/shared/context-compression.js";
import {
  canonicalToResponsesInput,
  convertToolsToResponses,
  createOpenAiResponsesDriver,
} from "../src/agent/providers/openai-responses-driver.js";
import { testProviderConnection } from "../src/agent/providers/registry.js";
import { assessToolCall } from "../src/agent/policy.js";
import { createStore } from "../src/store/index.js";
import { createServer } from "../src/server/index.js";

function makeFakeJwt(payload: Record<string, any>): string {
  const b64url = (obj: any) =>
    Buffer.from(JSON.stringify(obj), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(payload)}.sig`;
}

test("createOpenAiOAuthManager: PKCE start, dynamic client ID persistence, encrypted storage, refresh lock, disconnect, and policy redline", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openai-oauth-test-"));
  try {
    let tokenCalls = 0;
    let refreshCalls = 0;
    let revokeCalls = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes("/oauth/token")) {
        const params = new URLSearchParams(String(init?.body || ""));
        const grantType = params.get("grant_type");
        if (grantType === "authorization_code") {
          tokenCalls += 1;
          const reqUrl = new URL(started.authorizeUrl);
          const nonce = reqUrl.searchParams.get("nonce") || "";
          return new Response(
            JSON.stringify({
              access_token: "at_initial_1",
              refresh_token: "rt_initial_1",
              id_token: makeFakeJwt({
                sub: "user_123",
                email: "plus-user@example.com",
                name: "Plus User",
                nonce,
                "https://openai.com/auth": { chatgpt_plan_type: "plus" },
              }),
              scope: `openid profile email offline_access resource.invoke ${OPENAI_PLAN_USAGE_SCOPE}`,
              expires_in: 3600,
              client_id: "oaiapp_issued_abc",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (grantType === "refresh_token") {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return new Response(
            JSON.stringify({
              access_token: `at_refreshed_${refreshCalls}`,
              refresh_token: `rt_refreshed_${refreshCalls}`,
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }
      if (urlStr.includes("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "gpt-5.4", visibility: "list" },
              { id: "gpt-5.4-mini", visibility: "list" },
              { id: "text-embedding-3-large", visibility: "list" },
              { id: "gpt-hidden-internal", visibility: "hidden" },
              { id: "gpt-4o", visibility: "list" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr.includes("/oauth/revoke")) {
        revokeCalls += 1;
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    const mgr = createOpenAiOAuthManager({ dataDir: tmpDir, fetchImpl: fakeFetch });

    // 1. startAuthorization normalizes localhost -> 127.0.0.1 and persists urn:uuid hostId
    const started = mgr.startAuthorization({
      providerId: "openai-chatgpt",
      redirectUri: "http://localhost:3230/api/providers/openai-oauth/callback",
      displayName: "My Plus Plan",
    });
    const authUrl = new URL(started.authorizeUrl);
    assert.equal(authUrl.searchParams.get("client_id"), OPENAI_DYNAMIC_CLIENT_ID);
    assert.equal(
      authUrl.searchParams.get("redirect_uri"),
      "http://127.0.0.1:3230/api/providers/openai-oauth/callback"
    );
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("resource"), "https://api.openai.com/v1");
    assert.ok(authUrl.searchParams.get("scope")?.includes(OPENAI_PLAN_USAGE_SCOPE));
    assert.ok(started.hostId.startsWith("urn:uuid:"));
    assert.equal(authUrl.searchParams.get("ext_agent_host_id"), started.hostId);
    assert.equal(authUrl.searchParams.get("agent_name_hint"), "TwinkleBot");

    // 2. handleCallback exchanges code, validates nonce + scope, saves issued client ID encrypted
    const cbRes = await mgr.handleCallback({
      code: "auth_code_1",
      state: started.state,
      clientId: "oaiapp_issued_abc",
    });
    assert.equal(tokenCalls, 1);
    assert.equal(cbRes.displayName, "My Plus Plan");
    assert.equal(cbRes.account.connected, true);
    assert.equal(cbRes.account.email, "plus-user@example.com");
    assert.equal(cbRes.account.planType, "plus");
    assert.equal(cbRes.account.clientId, "oaiapp_issued_abc");
    assert.deepEqual(cbRes.models, ["gpt-5.4", "gpt-5.4-mini", "gpt-4o"]);

    // On disk file is AES-256-GCM encrypted (no plaintext tokens)
    const oauthFile = path.join(tmpDir, "openai-oauth.json");
    const rawOnDisk = fs.readFileSync(oauthFile, "utf8");
    assert.ok(rawOnDisk.includes('"__twinklebot_encrypted__": 1'));
    assert.equal(rawOnDisk.includes("at_initial_1"), false);
    assert.equal(rawOnDisk.includes("rt_initial_1"), false);

    // Policy Step 1 redline protects openai-oauth.json
    assert.equal(
      assessToolCall("host_read_file", { path: oauthFile }, { hostExecutionMode: "always" }).decision,
      "deny"
    );

    // Subsequent startAuthorization reuses issued clientId and omits agent_name_hint
    const started2 = mgr.startAuthorization({
      providerId: "openai-chatgpt",
      redirectUri: "http://127.0.0.1:3230/api/providers/openai-oauth/callback",
    });
    const authUrl2 = new URL(started2.authorizeUrl);
    assert.equal(authUrl2.searchParams.get("client_id"), "oaiapp_issued_abc");
    assert.equal(authUrl2.searchParams.get("ext_agent_host_id"), started.hostId);
    assert.equal(authUrl2.searchParams.get("agent_name_hint"), null);

    // 3. Concurrent forceRefresh shares a single refresh call
    const [t1, t2, t3] = await Promise.all([
      mgr.getValidAccessToken("openai-chatgpt", { forceRefresh: true }),
      mgr.getValidAccessToken("openai-chatgpt", { forceRefresh: true }),
      mgr.getValidAccessToken("openai-chatgpt", { forceRefresh: true }),
    ]);
    assert.equal(refreshCalls, 1);
    assert.equal(t1, "at_refreshed_1");
    assert.equal(t2, "at_refreshed_1");
    assert.equal(t3, "at_refreshed_1");

    // 4. Reject callback when plan usage scope is missing
    let expectedNonce = "";
    const mgrNoScope = createOpenAiOAuthManager({
      dataDir: tmpDir,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            access_token: "at_identity_only",
            refresh_token: "rt_identity_only",
            id_token: makeFakeJwt({ sub: "u", nonce: expectedNonce }),
            scope: "openid profile email",
            expires_in: 3600,
          }),
          { status: 200 }
        ),
    });
    const badFlow = mgrNoScope.startAuthorization({
      providerId: "openai-no-scope",
      redirectUri: "http://127.0.0.1:3230/api/providers/openai-oauth/callback",
    });
    expectedNonce = new URL(badFlow.authorizeUrl).searchParams.get("nonce") || "";
    await assert.rejects(
      () => mgrNoScope.handleCallback({ code: "c", state: badFlow.state }),
      /chatgpt\.tokens\.use\.direct/
    );
    assert.equal(mgrNoScope.hasConnectedAccount("openai-no-scope"), false);

    // 5. disconnect revokes token and removes account
    await mgr.disconnect("openai-chatgpt");
    assert.equal(revokeCalls, 1);
    assert.equal(mgr.hasConnectedAccount("openai-chatgpt"), false);

    // 6. Future-proof semantic model sorting, snapshot stripping, fallback diagnostics & GPT-6 context window
    const ranked = filterAndSortChatGptModels([
      { id: "gpt-4o", visibility: "list" },
      { id: "gpt-4o-2024-08-06", visibility: "list" },
      { id: "gpt-5.4", visibility: "list" },
      { id: "gpt-6-luna", visibility: "list" },
      { id: "gpt-6.1-terra", visibility: "list" },
      { id: "gpt-6.2-sol", visibility: "list" },
      { id: "gpt-6.2-sol-2026-10-15", visibility: "list" },
      { id: "gpt-6.2-astra", visibility: "list" },
      { id: "gpt-7-nova", visibility: "list" },
      { id: "text-embedding-3-large", visibility: "list" },
    ]);
    assert.deepEqual(ranked, [
      "gpt-7-nova",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gpt-5.4",
      "gpt-4o",
    ]);
    assert.equal(getModelContextWindow("gpt-6.2-astra"), 1_050_000);
    assert.equal(getModelContextWindow("gpt-6-luna"), 1_050_000);

    let fallbackNonce = "";
    const mgrFallback = createOpenAiOAuthManager({
      dataDir: tmpDir,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("/oauth/token")) {
          return new Response(
            JSON.stringify({
              access_token: "at_fb",
              refresh_token: "rt_fb",
              id_token: makeFakeJwt({ sub: "u_fb", nonce: fallbackNonce }),
              scope: `openid ${OPENAI_PLAN_USAGE_SCOPE}`,
              expires_in: 3600,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ error: { message: "Forbidden by test" } }), {
          status: 403,
        });
      },
    });
    const fbFlow = mgrFallback.startAuthorization({
      providerId: "openai-fb",
      redirectUri: "http://127.0.0.1:3230/api/providers/openai-oauth/callback",
    });
    fallbackNonce = new URL(fbFlow.authorizeUrl).searchParams.get("nonce") || "";
    const fbCb = await mgrFallback.handleCallback({ code: "ok", state: fbFlow.state });
    assert.deepEqual(fbCb.models, DEFAULT_CHATGPT_OAUTH_MODELS);
    const fbDetailed = await mgrFallback.fetchAvailableModelsDetailed("openai-fb");
    assert.equal(fbDetailed.source, "fallback");
    assert.equal(fbDetailed.status, 403);
    assert.match(String(fbDetailed.error), /Forbidden by test/);
    assert.deepEqual(fbDetailed.models, DEFAULT_CHATGPT_OAUTH_MODELS);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createOpenAiResponsesDriver converts multimodal/tool history, parses SSE stream, and retries once on 401", async () => {
  // 1. Input conversion checks
  const items = canonicalToResponsesInput([
    {
      type: "user_input",
      content: [
        { type: "text", text: "Look at this screen" },
        { type: "image", data: "iVBORw0KGgo=", mime_type: "image/png" },
      ],
    },
    { type: "model_output", content: [{ type: "text", text: "Checking now." }] },
    { type: "function_call", id: "call_1", name: "list_windows", args: { app: "Safari" } },
    { type: "function_result", call_id: "call_1", name: "list_windows", result: '{"ok":true}' },
    // Orphaned function_call without matching result should be stripped
    { type: "function_call", id: "call_orphan", name: "click", args: { x: 1, y: 2 } },
  ]);

  assert.equal(items.length, 4);
  assert.equal(items[0].type, "message");
  assert.equal(items[0].role, "user");
  assert.equal(items[0].content[1].type, "input_image");
  assert.equal(items[0].content[1].image_url, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(items[1].type, "message");
  assert.equal(items[1].role, "assistant");
  assert.equal(items[1].content[0].type, "output_text");
  assert.equal(items[2].type, "function_call");
  assert.equal(items[2].call_id, "call_1");
  assert.equal(items[3].type, "function_call_output");
  assert.equal(items[3].call_id, "call_1");

  const tools = convertToolsToResponses([
    { name: "read_file", description: "Read", parameters: { type: "object", properties: {} } },
  ]);
  assert.deepEqual(tools, [
    { type: "function", name: "read_file", description: "Read", parameters: { type: "object", properties: {} } },
  ]);

  // 2. SSE streaming + 401 forceRefresh retry
  const tokenRefreshCalls: boolean[] = [];
  let postCount = 0;
  const sseBody = [
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Thinking step"}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Done!"}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_abc","name":"run_shell","arguments":""}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"command\\":\\"pwd\\"}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.4","status":"completed","output":[{"type":"reasoning","summary":[{"text":"Thinking step"}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done!"}]},{"type":"function_call","call_id":"call_abc","name":"run_shell","arguments":"{\\"command\\":\\"pwd\\"}"}],"usage":{"input_tokens":120,"output_tokens":35,"input_tokens_details":{"cached_tokens":40},"output_tokens_details":{"reasoning_tokens":10},"total_tokens":155}}}\n\n',
  ].join("");

  const driver = createOpenAiResponsesDriver({
    getAccessToken: async (opts) => {
      const force = Boolean(opts?.forceRefresh);
      tokenRefreshCalls.push(force);
      return force ? "fresh_tok" : "stale_tok";
    },
    fetchImpl: async (_url, init) => {
      postCount += 1;
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (postCount === 1) {
        assert.equal(auth, "Bearer stale_tok");
        return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 });
      }
      assert.equal(auth, "Bearer fresh_tok");
      return new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });

  const turn = await driver.nextTurn({
    model: "gpt-5.4",
    thinkingLevel: "medium",
    systemInstruction: "Be helpful.",
    tools: [{ name: "run_shell", description: "Run shell", parameters: { type: "object", properties: {} } }],
    input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
  });

  assert.deepEqual(tokenRefreshCalls, [false, true]);
  assert.equal(turn.usedModel, "gpt-5.4");
  assert.equal(turn.text, "Done!");
  assert.deepEqual(turn.thoughts, ["Thinking step"]);
  assert.deepEqual(turn.calls, [{ id: "call_abc", name: "run_shell", args: { command: "pwd" } }]);
  assert.deepEqual(turn.usage, { input: 120, output: 35, cached: 40, thoughts: 10, total: 155 });
});

test("Server HTTP end-to-end: ChatGPT OAuth start, unauthenticated callback, sanitization, test connection, and disconnect", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "server-openai-oauth-"));
  const store = createStore(tmpDir);
  let lastNonce = "";

  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.includes("/oauth/token")) {
      return new Response(
        JSON.stringify({
          access_token: "srv_access_tok",
          refresh_token: "srv_refresh_tok",
          id_token: makeFakeJwt({
            sub: "srv_u1",
            email: "member@openai.test",
            nonce: lastNonce,
            "https://openai.com/auth": { chatgpt_plan_type: "pro" },
          }),
          scope: `openid profile email offline_access resource.invoke ${OPENAI_PLAN_USAGE_SCOPE}`,
          expires_in: 3600,
          client_id: "oaiapp_srv_1",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/v1/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: "gpt-5.4", visibility: "list" }, { id: "o4-mini", visibility: "list" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/v1/responses")) {
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      assert.equal(auth, "Bearer srv_access_tok");
      return new Response(
        JSON.stringify({
          id: "resp_test",
          model: "gpt-5.4",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/oauth/revoke")) {
      return new Response("", { status: 200 });
    }
    throw new Error(`Unexpected mockFetch url: ${u}`);
  };

  const openAiOAuth = createOpenAiOAuthManager({ dataDir: tmpDir, fetchImpl: mockFetch });
  const broadcasts: any[] = [];
  const server = createServer({
    config: {
      deployEnv: "cloud",
      cloudAuthToken: "secret-cloud-tok",
      dataDir: tmpDir,
      port: 0,
      writeRoots: ["/tmp"],
    },
    store,
    openAiOAuth,
    testProviderFn: (raw, opts) =>
      testProviderConnection(raw, { ...opts, fetchImpl: mockFetch }),
    runner: {
      status: () => ({ sessionId: null, state: "idle" }),
      subscribe: () => () => {},
      broadcastGlobal: (ev: any) => broadcasts.push(ev),
    },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: "Bearer secret-cloud-tok",
  };

  try {
    // Legacy bare hostId migrates to urn:uuid: prefix automatically
    assert.equal(normalizeAgentHostId("515cad52-caee-47ff-9042-7fffe46893aa"), "urn:uuid:515cad52-caee-47ff-9042-7fffe46893aa");
    assert.equal(normalizeAgentHostId("urn:uuid:515cad52-caee-47ff-9042-7fffe46893aa"), "urn:uuid:515cad52-caee-47ff-9042-7fffe46893aa");
    assert.equal(normalizeAgentHostId("did:key:z6Mkexample"), "did:key:z6Mkexample");

    // 1. Start OAuth flow (including custom display name)
    const resStart = await fetch(`${baseUrl}/api/providers/openai-oauth/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ providerId: "openai-chatgpt", name: "ChatGPT Pro Work" }),
    });
    assert.equal(resStart.status, 200);
    const startJson: any = await resStart.json();
    assert.equal(startJson.ok, true);
    const authUrl = new URL(startJson.authorizeUrl);
    lastNonce = authUrl.searchParams.get("nonce") || "";
    assert.ok(String(authUrl.searchParams.get("ext_agent_host_id") || "").startsWith("urn:uuid:"));
    assert.equal(
      startJson.redirectUri,
      `http://127.0.0.1:${port}/api/providers/openai-oauth/callback`
    );

    // 2. Callback works WITHOUT Bearer auth header (browser redirect from auth.openai.com)
    const resCb = await fetch(
      `${baseUrl}/api/providers/openai-oauth/callback?code=cb_code_1&state=${encodeURIComponent(startJson.state)}&client_id=oaiapp_srv_1`
    );
    assert.equal(resCb.status, 200);
    const cbHtml = await resCb.text();
    assert.match(cbHtml, /ChatGPT/);

    // 3. GET /api/settings exposes sanitized provider (no raw tokens leaked)
    const resSettings = await fetch(`${baseUrl}/api/settings`, { headers: authHeaders });
    assert.equal(resSettings.status, 200);
    const settingsJson: any = await resSettings.json();
    const rawSettingsStr = JSON.stringify(settingsJson);
    assert.equal(rawSettingsStr.includes("srv_access_tok"), false);
    assert.equal(rawSettingsStr.includes("srv_refresh_tok"), false);
    const oaProv = settingsJson.providers.find((p: any) => p.id === "openai-chatgpt");
    assert.ok(oaProv);
    assert.equal(oaProv.name, "ChatGPT Pro Work");
    assert.equal(oaProv.authMode, "chatgpt-oauth");
    assert.equal(oaProv.hasApiKey, true);
    assert.equal(oaProv.chatgptOauth?.connected, true);
    assert.equal(oaProv.chatgptOauth?.email, "member@openai.test");
    assert.deepEqual(oaProv.models, ["gpt-5.4", "o4-mini"]);
    assert.equal(settingsJson.onboardingRequired, false);

    // 4. POST /api/providers/test invokes Responses driver with OAuth Bearer token
    const resTest = await fetch(`${baseUrl}/api/providers/test`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "openai-chatgpt", type: "openai", authMode: "chatgpt-oauth" }),
    });
    assert.equal(resTest.status, 200);
    const testJson: any = await resTest.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.model, "gpt-5.4");

    // 5. Disconnect revokes and cleans up
    const resDisc = await fetch(`${baseUrl}/api/providers/openai-oauth/disconnect`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ providerId: "openai-chatgpt" }),
    });
    assert.equal(resDisc.status, 200);
    assert.equal(openAiOAuth.hasConnectedAccount("openai-chatgpt"), false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
