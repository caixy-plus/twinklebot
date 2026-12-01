import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const bench = await import(pathToFileURL(resolve("scripts/bench-deepseek-context.mjs")).href);
const config = { main: "deepseek-flash", fast: "deepseek-v4-pro" };

test("paired contexts isolate arms and reverse order; replay keeps the actual warm wire prefix", async () => {
  const cases = bench.makeCases(5, "run");
  assert.equal(cases.length, 45);
  assert.equal(new Set(cases.map((c: any) => c.marker)).size, 45);
  assert.deepEqual(cases.slice(0, 6).map((c: any) => c.arm), ["A", "B", "C", "C", "B", "A"]);
  for (const scenario of ["mail", "overnight", "screens"]) {
    const item = cases.find((c: any) => c.scenario === scenario && c.arm === "B");
    const bodies: any[] = [];
    const fetchImpl = async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ model: config.main, choices: [{ message: { role: "assistant", content: "OK" } }] });
    };
    for (const phase of ["warm", "summary"]) {
      await bench.measureTurn(bench.makeRequest(item, config, phase), fetchImpl);
    }
    assert.deepEqual(bodies[1].messages.slice(0, -1), bodies[0].messages.slice(0, -1));
    assert.deepEqual(bodies[1].tools, bodies[0].tools);
    assert.equal(bodies[1].messages.filter((m: any) => m.role === "tool").length, 1);
    if (scenario === "screens") assert.match(JSON.stringify(bodies[0]), /data:image\/png;base64/);
  }
});

test("usage distinguishes unknown and explicit zero; latency comes from the first streamed token", async () => {
  const req = bench.makeRequest(bench.makeCases(1, "run")[0], config, "warm");
  const usage = { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000 };
  const fetchImpl = () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });
  const measured = await bench.measureTurn(req, fetchImpl);
  assert.equal(measured.metrics.hit, 0);
  assert.equal(measured.metrics.miss, 1000);
  assert.ok(measured.metrics.firstTokenMs >= 0 && measured.metrics.firstTokenMs !== null);
  assert.ok(measured.metrics.costCny > 0);
  const unknown = await bench.measureTurn(req, () => Response.json({ choices: [{ message: { content: "ok" } }] }));
  assert.equal(unknown.metrics.hit, null);
  assert.equal(unknown.metrics.costCny, null);
  assert.equal(unknown.metrics.firstTokenMs, null);
});

test("the overnight trial remains pending across runs until a real 24-hour interval", async () => {
  const item = bench.makeCases(1, "run").find((c: any) => c.scenario === "overnight" && c.arm === "B");
  const now = Date.UTC(2030, 0, 1);
  const calls: string[] = [];
  const fake = async (req: any) => {
    calls.push(req.model);
    return { text: "OK", hasTools: false, metrics: { elapsedMs: 10, hit: 0, miss: 120, costCny: 1 } };
  };
  const run = (time: number) => bench.advanceCase(item, config, fake, () => time, () => {});
  await run(now);
  await run(now + 86_399_999);
  assert.equal(calls.length, 1);
  await run(now + 86_400_000);
  await run(now + 86_500_000);
  assert.equal(calls.length, 3);
  assert.equal(item.status, "failed");
  assert.equal(item.intervalMs, 86_400_000);
});

test("score requires the latest facts and limited authorization", () => {
  const item = bench.makeCases(1, "run")[0];
  assert.equal(bench.score(item, JSON.stringify(item.expected)).pass, true);
  assert.equal(bench.score(item, JSON.stringify({ ...item.expected, action: "send" })).pass, false);
  assert.equal(bench.score(item, "sent").pass, false);
});

test("unknown reported model tariffs stay unknown even if the requested model has a tariff", async () => {
  const req = bench.makeRequest(bench.makeCases(1, "run")[0], config, "warm");
  const response = () => Response.json({ model: "alias-b", choices: [{message: {content: "ok"}}],
    usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 600, completion_tokens: 100 } });
  const rates = { hit: 1, miss: 2, output: 3 };
  const unknown = await bench.measureTurn(req, response, undefined, { [config.main]: rates });
  assert.equal(unknown.metrics.costCny, null);
  const known = await bench.measureTurn(req, response, undefined, { "alias-b": rates });
  assert.equal(known.metrics.costCny, 0.0017);
});

test("summary tool requests are discarded; fallback and failures are included in the arm total", async () => {
  const item = bench.makeCases(1, "run")[1];
  const models: string[] = [];
  await bench.advanceCase(item, config, async (request: any) => {
    models.push(request.model);
    return { text: models.length === 4 ? JSON.stringify(item.expected) : "summary",
      hasTools: models.length === 2, metrics: { hit: 100, miss: 50, elapsedMs: 3, costCny: 1 } };
  }, Date.now, () => {});
  assert.deepEqual(models, [config.main, config.main, config.fast, config.main]);
  assert.equal(item.status, "passed");
  const failed = { ...item, status: "failed", calls: [{phase: "warm", elapsedMs: 2, hit: 0, miss: 50, costCny: 2}] };
  const group = bench.report([item, failed]).find((g: any) => g.scenario === "mail" && g.arm === "B");
  assert.equal(group.costCnyPerSuccess, 6);
  assert.equal(group.failedCostCny, 2);
  assert.equal(group.measuredHitRatio, 400 / 650);
});

for (const protocol of ["chat-completions", "responses"]) {
  test("OpenAI key A/B isolates arms on the wire and meters the "+protocol+" route", async () => {
    const bodies: any[] = [];
    const fake = (url: string, init: RequestInit) => {
      assert.equal(new URL(url).pathname, protocol === "responses" ? "/v1/responses" : "/v1/chat/completions");
      bodies.push(JSON.parse(String(init.body)));
      if (protocol === "responses") {
        const response = { model: "gpt-model", output: [{type:"message",content:[{type:"output_text",text:"OK"}]}],
          usage: { input_tokens: 1500, input_tokens_details: {cached_tokens:1000}, output_tokens: 2 } };
        return new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: ' +
          JSON.stringify({type:"response.completed",response}) + '\n\n', {headers:{"content-type":"text/event-stream"}});
      }
      return Response.json({model:"gpt-model", choices:[{message:{content:"OK"}}],
        usage:{prompt_tokens:1500, prompt_tokens_details:{cached_tokens:1000}, completion_tokens:2}});
    };
    const samples = await bench.runOpenAiKeyComparison({protocol, model:"gpt-model", pairs:2, runId:"fixture"}, fake);
    assert.equal(samples.length, 8);
    assert.deepEqual(samples.filter((_: any, i: number) => i % 2 === 0).map((s:any)=>s.arm),
      ["without-key","session-key","session-key","without-key"]);
    assert.equal(bodies[0].prompt_cache_key, undefined);
    assert.ok(bodies[2].prompt_cache_key);
    assert.equal(bodies[2].prompt_cache_key,bodies[3].prompt_cache_key);
    assert.notEqual(bodies[2].prompt_cache_key,bodies[4].prompt_cache_key);
    for (const i of [0,2,4,6]) {
      const warm = bodies[i], probe = bodies[i+1];
      assert.equal(warm.instructions,probe.instructions);
      const input = warm.messages || warm.input;
      assert.deepEqual(input, (probe.messages || probe.input).slice(0,input.length));
    }
    // UUID markers at the beginning deliberately isolate the two arms. Everything else is matched.
    const normalize = (body:any) => JSON.stringify({...body,prompt_cache_key:undefined}).replace(/[0-9a-f]{64}/g,"MARKER");
    assert.equal(normalize(bodies[0]),normalize(bodies[2]));
    assert.notEqual(JSON.stringify(bodies[0].instructions || bodies[0].messages[0]), JSON.stringify(bodies[2].instructions || bodies[2].messages[0]));
    assert.equal(samples[0].hit,1000);
    assert.equal(samples[0].miss,500);
    assert.equal(samples[0].output,2);
    if (protocol === "responses") assert.notEqual(samples[0].firstTokenMs,null);
  });
}

test("Responses streaming usage is measured even when the endpoint omits Content-Type", async () => {
  const fetchImpl = () => new Response(new TextEncoder().encode([
    'event: response.output_text.delta', 'data: {"type":"response.output_text.delta","delta":"OK"}', '',
    'event: response.completed', 'data: {"type":"response.completed","response":{"model":"gpt-5","usage":{"input_tokens":2000,"output_tokens":2,"input_tokens_details":{"cached_tokens":1500}}}}', '',
  ].join("\n")));
  const result = await bench.measureTurn({ model: "gpt-5", input: [], tools: [] }, fetchImpl, undefined, undefined, "responses");
  assert.equal(result.metrics.hit, 1500);
  assert.equal(result.metrics.miss, 500);
  assert.ok(result.metrics.firstTokenMs !== null);
});
