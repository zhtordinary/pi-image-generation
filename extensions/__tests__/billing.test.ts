import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const taskDir = await mkdtemp(join(tmpdir(), "image-billing-tasks-"));
after(() => rm(taskDir, { recursive: true, force: true }));
import { apimartTaskBilling, generationBillingProvider, latestGenerationReceipts, queryLaozhangCharge, type ImageGenerationBilling } from "../../billing.ts";
import { generateWithAsyncTask, generateWithSync, generationUsageRecorder, normalizeImageGenerationUsage, reconcileGenerationReceipt, resolveGenParams, type EffectiveGenConfig } from "../../core.ts";

const context: ImageGenerationBilling = { status: "pending", currency: "USD", source: "apimart-task", taskId: "task-fixture", startedAt: Date.now(), reason: "task-pending" };
const config: EffectiveGenConfig = { taskDir, genEnabled: "on", genProvider: "fixture", genModelId: "gpt-image-2-official", genBackend: "async-task", outputDir: "/unused-fixture-output",
  providers: { fixture: { baseUrl: "https://api.apimart.ai/v1", apiKey: "fixture-key" } } };

describe("provider settlement", () => {
  it("distinguishes missing charges, confirmed zero, credits and inconsistent units", () => {
    assert.equal(apimartTaskBilling({ status: "completed" }, context).status, "pending");
    assert.equal(apimartTaskBilling({ status: "processing", cost: 1 }, context).status, "pending");
    assert.equal(apimartTaskBilling({ status: "failed", cost: 0, credits_cost: 0 }, context).amount, 0);
    assert.equal(apimartTaskBilling({ status: "completed", credits_cost: 0.15 }, context).amount, 0.015);
    for (const cost of [-1, NaN, Infinity]) assert.equal(apimartTaskBilling({ status: "completed", cost }, context).status, "pending");
    assert.equal(apimartTaskBilling({ status: "completed", cost: 1, credits_cost: 1 }, context).status, "pending");
  });

  it("recognizes exact secure provider endpoints only", () => {
    assert.equal(generationBillingProvider("https://api2.laozhang.ai/v1"), "laozhang");
    for (const url of ["http://api.laozhang.ai/v1", "https://api.laozhang.ai.evil.test/v1", "https://api.apimart.ai/other", "https://user:pass@api.apimart.ai/v1"]) assert.equal(generationBillingProvider(url), undefined);
  });

  it("uses exact request IDs, frozen pagination and quota rather than token estimates", async () => {
    const calls: URL[] = [];
    const billing = { ...context, taskId: undefined, requestId: "request-fixture", source: "laozhang-log" as const };
    const row = { type: 2, model_name: "gpt-image-2-vip", request_id: "request-fixture", quota: 15000, created_at: 1 };
    const result = await queryLaozhangCharge(billing, "gpt-image-2-vip", "https://api.laozhang.ai/v1", async (input, init) => {
      const url = new URL(input); calls.push(url);
      assert.equal(init.method, "GET"); assert.equal(init.redirect, "error");
      assert.equal((init.headers as any).authorization, "fixture-access-token");
      return Response.json({ success: true, data: url.searchParams.get("p") === "0"
        ? Array.from({ length: 10 }, (_, i) => ({ ...row, request_id: "other-" + i, quota: 999999 })) : [row] });
    }, undefined, "fixture-access-token");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].searchParams.get("end_timestamp"), calls[1].searchParams.get("end_timestamp"));
    assert.equal(result.status, "confirmed"); assert.equal(result.amount, 0.03); assert.equal(result.quota, 15000);
    assert.doesNotMatch(JSON.stringify(result), /fixture-access-token/);
  });

  it("never uses higher-privilege tokens on custom endpoints or time-only matches", async () => {
    let calls = 0;
    const request = async () => { calls++; return Response.json({ success: true, data: [{ request_id: "other", quota: 15000 }] }); };
    assert.equal((await queryLaozhangCharge({ ...context, requestId: "a" }, "model", "https://evil.invalid/v1", request, undefined, "fixture")).reason, "unsupported-provider");
    assert.equal((await queryLaozhangCharge(context, "model", "https://api.laozhang.ai/v1", request, undefined, "fixture")).reason, "request-id-missing");
    assert.equal(calls, 0);
    assert.equal((await queryLaozhangCharge({ ...context, requestId: "a" }, "model", "https://api.laozhang.ai/v1", request, undefined, "fixture")).status, "pending");
  });

  it("treats HTTP 200 authentication errors and invalid quota as unverified", async () => {
    for (const payload of [{ success: false, message: "invalid token" }, { success: true, data: [{ request_id: "a", type: 2, model_name: "m", quota: -1 }] }]) {
      const result = await queryLaozhangCharge({ ...context, requestId: "a" }, "m", "https://api.laozhang.ai/v1", async () => Response.json(payload), undefined, "fixture");
      assert.notEqual(result.status, "confirmed"); assert.equal(result.amount, undefined);
    }
  });

  it("keeps one event through pending/confirmed updates and never downgrades a confirmed receipt", () => {
    const entries: any[] = [];
    const recorder = generationUsageRecorder((customType, data) => entries.push({ type: "custom", customType, data }), config, "call/nested");
    recorder.onUsage(normalizeImageGenerationUsage(undefined), context);
    recorder.onUsage(normalizeImageGenerationUsage(undefined), apimartTaskBilling({ status: "completed", cost: 0.02 }, context));
    recorder.onUsage(normalizeImageGenerationUsage(undefined), context);
    assert.equal(new Set(entries.map((e) => e.data.usageEvent.id)).size, 1);
    const latest = latestGenerationReceipts(entries);
    assert.equal(latest.length, 1); assert.equal(latest[0].billing?.amount, 0.02);
    assert.equal(latest[0].billing?.toolCallId, "call/nested");
  });

  it("reconciles the original APIMart task with a GET and no paid resubmission", async (t) => {
    const request = t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
      assert.equal(new URL(input).pathname, "/v1/tasks/task-fixture");
      assert.equal(init.method ?? "GET", "GET");
      return Response.json({ data: { id: "task-fixture", status: "completed", cost: 0.015 } });
    });
    const receipt = { id: "image-generation:fixture", provider: "fixture", model: config.genModelId!, usage: normalizeImageGenerationUsage(undefined), billing: context };
    const next = await reconcileGenerationReceipt(receipt, config);
    assert.equal(next.billing?.status, "confirmed"); assert.equal(next.billing?.amount, 0.015); assert.equal(request.mock.callCount(), 1);
  });
});

describe("paid generation boundaries", () => {
  it("keeps supported GPT Image 2 pixel dimensions rather than changing the requested size", () => {
    assert.equal(resolveGenParams("gpt-image-2", undefined, undefined, undefined, "1881x836", "1k", undefined, "async-task").size, "1881x836");
    assert.throws(() => resolveGenParams("gpt-image-2", undefined, undefined, undefined, "9999x9999", undefined, undefined, "async-task"), /provider bounds/);
  });

  it("rejects unsupported counts and reference limits before network access", async (t) => {
    const request = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
    for (const model of ["gpt-image-2", "gemini-3.1-flash-image-preview", "gemini-3-pro-image-preview"]) {
      await assert.rejects(generateWithAsyncTask({ ...config, genModelId: model }, { prompt: "fixture", n: 2 }), /accepts n=1/);
    }
    for (const model of ["gemini-3.1-flash-image-preview", "gemini-3.1-flash-lite-image", "gemini-3-pro-image-preview"]) {
      await assert.rejects(generateWithAsyncTask({ ...config, genModelId: model }, { prompt: "fixture", imageUrls: Array(15).fill("https://fixture.invalid/image.png") }), /at most 14/);
    }
    assert.equal(request.mock.callCount(), 0);
  });

  it("preserves every task's actual charge before image downloading fails", async (t) => {
    const entries: any[] = [];
    const recorder = generationUsageRecorder((customType, data) => entries.push({ type: "custom", customType, data }), config, "fixture-call");
    t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
      if (init?.method === "POST") return Response.json({ data: [{ task_id: "task-a" }, { task_id: "task-b" }] });
      const path = new URL(input).pathname;
      if (path.includes("/tasks/")) return Response.json({ data: { id: path.split("/").pop(), status: "completed", cost: path.endsWith("a") ? 0.01 : 0.02,
        result: { images: [{ url: ["https://fixture.invalid/download.png"] }] } } });
      return new Response("fixture download failure", { status: 503 });
    });
    await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", n: 2, onUsage: recorder.onUsage }), /503/);
    const receipts = latestGenerationReceipts(entries);
    assert.equal(receipts.length, 2);
    assert.deepEqual(receipts.map((r) => r.billing?.amount), [0.01, 0.02]);
    assert.equal(receipts.every((r) => r.usage.usageAvailable === false), true);
  });

  it("does not attribute a mismatched task response to the requested image", async (t) => {
    const events: any[] = [];
    const recorder = generationUsageRecorder((customType, data) => events.push({ type: "custom", customType, data }), config);
    t.mock.method(globalThis, "fetch", async (_input: any, init: any) => init?.method === "POST"
      ? Response.json({ data: [{ task_id: "task-requested" }] })
      : Response.json({ data: { id: "task-other", status: "completed", cost: 999 } }));
    await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", onUsage: recorder.onUsage }), /identity mismatch/);
    const [receipt] = latestGenerationReceipts(events);
    assert.equal(receipt.billing?.status, "pending"); assert.equal(receipt.billing?.amount, undefined);
  });

  it("retains an unknown potentially charged sync request after a transport failure", async (t) => {
    const receipts: any[] = [];
    t.mock.method(globalThis, "fetch", async () => { throw new Error("connection closed"); });
    await assert.rejects(generateWithSync({ ...config, genBackend: "sync", genModelId: "gpt-image-2-vip",
      providers: { fixture: { baseUrl: "https://api.laozhang.ai/v1", apiKey: "fixture" } } },
      { prompt: "fixture", onUsage: (usage, billing) => receipts.push({ usage, billing }) }));
    assert.equal(receipts.length, 1); assert.equal(receipts[0].billing.reason, "request-id-missing");
    assert.equal(receipts[0].usage.usageAvailable, false);
  });

  it("does not classify Gemini text output as image tokens", () => {
    const usage = { input_tokens: 10, output_tokens: 100, total_tokens: 110,
      input_tokens_details: { text_tokens: 10, image_tokens: 0 }, output_tokens_details: { text_tokens: 20, image_tokens: 80 } };
    assert.equal(normalizeImageGenerationUsage(usage, "gemini-3.1-flash-lite-image").outputImage, 80);
    assert.equal(normalizeImageGenerationUsage({ ...usage, output_tokens_details: undefined }, "gemini-3.1-flash-lite-image").usageAvailable, false);
  });
});
