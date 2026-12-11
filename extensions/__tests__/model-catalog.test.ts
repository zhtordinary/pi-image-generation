import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeFile } from "node:fs/promises";
import { GEN_CAPABILITIES, genPublicPricingFallback, generationCapabilities, generationPanelCapabilities, loadDynamicModelCatalog, resolveGenParams } from "../../config.ts";
import { generateWithAsyncTask, generateWithSync, generationRequestParams } from "../../core.ts";

const root = await mkdtemp(join(tmpdir(), "pi-image-model-catalog-"));
after(() => rm(root, { recursive: true, force: true }));
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const config = (model: string, backend: "async-task" | "sync" = "async-task") => ({
  genEnabled: "on" as const, genProvider: backend === "sync" ? "laozhang" : "apimart", genModelId: model,
  genBackend: backend, outputDir: join(root, "output"), taskDir: join(root, "tasks"),
  providers: { apimart: { baseUrl: "https://api.apimart.ai/v1" }, laozhang: { baseUrl: "https://api.laozhang.ai/v1" } },
});

test("latest and low-cost APIMart models have explicit parameter contracts", () => {
  for (const model of ["gpt-image-2.5-ext", "gemini-nano-banana-2.1", "gemini-nano-banana-2.1-ext", "gemini-3.1-flash-lite-image-ext",
    "flux-3-image-klein", "flux-3-image", "z-image-turbo", "seedream-5-0-flash", "seedream-5-0-pro", "seedream-5-0-lite",
    "qwen-image-3.0", "qwen-image-3.0-pro", "hy-image-v3.5-preview", "mai-image-2.6", "mai-image-2.6-flash",
    "grok-imagine-2.0-ext", "grok-imagine-image-2.0", "wan2.7-image", "wan2.7-image-pro"]) {
    const cap = generationCapabilities("async-task", model);
    assert.ok(cap, model);
    assert.ok(cap.ratios?.length, model);
    assert.ok(cap.maxImages && cap.maxReferences !== undefined, model);
  }
  assert.equal(resolveGenParams("gemini-3.1-flash-lite-image-ext", "1:1", "4K", "max").resolution, "1K");
  assert.equal(resolveGenParams("gpt-image-2.5-ext", "5:4", "2K", "high").quality, undefined);
  assert.equal(resolveGenParams("z-image-turbo", "auto", "2K", "high").size, "1:1");
  assert.equal(generationCapabilities("sync", "gemini-nano-banana-2.1")?.maxImages, 1);
  const chat = generationCapabilities("chat-completions", "gemini-3.1-flash-image");
  assert.ok(chat);
  assert.ok(chat.ratios?.includes("16:9"));
  assert.deepEqual(chat.resolutions, ["0.5K", "1K", "2K", "4K"]);
  assert.equal(chat.pixelSizes, undefined);
  assert.equal(chat.qualities, undefined);
});

test("config-declared image protocols reuse a future model's declared capability family", async () => {
  const agent = join(root, "protocol-agent");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(agent, { recursive: true });
  await writeFile(join(agent, "image-generation.json"), JSON.stringify({ models: {
    "gpt-image-2.7-sunburst": {
      protocol: "openai-images", backends: ["sync"], pixelSizes: ["auto", "1024x1024"],
      qualities: ["auto", "high"], maxImages: 4, maxReferences: 16,
    },
  } }));
  const cap = generationCapabilities("sync", "gpt-image-2.7-sunburst", agent);
  assert.equal(cap?.protocol, "openai-images");
  assert.deepEqual(cap?.pixelSizes, ["auto", "1024x1024"]);
  assert.deepEqual(cap?.qualities, ["auto", "high"]);
});

test("provider model public pricing fallback is validated and scoped to the model", () => {
  const config = {
    publicPricing: {
      "Reader GPT Image/gpt-image-2.6-sunburst": {
        unit: "million-tokens",
        rows: [
          { name: "text_input", amount: 5 },
          { name: "image_input", amount: 8 },
          { name: "image_output", amount: 30 },
        ],
        source: "OpenAI official pricing",
        sourceUrl: "https://example.invalid/pricing",
        effectiveAt: "2026-11-04",
      },
      "shared-model": {
        unit: "image",
        rows: [{ name: "default", amount: 0.04 }],
        source: "Vendor page",
      },
      "Reader GPT Image/invalid-fallback": {
        unit: "million-tokens",
        rows: [{ name: "text_input", amount: -1 }],
        source: "bad",
      },
    },
  };
  assert.deepEqual(genPublicPricingFallback(config, "Reader GPT Image", "gpt-image-2.6-sunburst"), {
    unit: "million-tokens",
    rows: [
      { name: "text_input", amount: 5 },
      { name: "image_input", amount: 8 },
      { name: "image_output", amount: 30 },
    ],
    source: "OpenAI official pricing",
    sourceUrl: "https://example.invalid/pricing",
    effectiveAt: "2026-11-04",
  });
  assert.deepEqual(genPublicPricingFallback(config, "any-provider", "shared-model"), {
    unit: "image",
    rows: [{ name: "default", amount: 0.04 }],
    source: "Vendor page",
  });
  assert.equal(genPublicPricingFallback(config, "Reader GPT Image", "invalid-fallback"), undefined);
  assert.equal(genPublicPricingFallback(config, "Reader GPT Image", "missing"), undefined);
  assert.equal(genPublicPricingFallback(config, "Other Provider", "gpt-image-2.6-sunburst"), undefined);
});

test("provider-scoped protocol declarations override the shared model capability", async () => {
  const agent = join(root, "provider-protocol-agent");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(agent, { recursive: true });
  await writeFile(join(agent, "image-generation.json"), JSON.stringify({
    models: { "shared-image-model": { backends: ["sync", "async-task"], pixelSizes: ["auto"], maxImages: 1, maxReferences: 2 } },
    modelProtocols: {
      "CPA GPT Image/shared-image-model": "openai-images",
      "apimart/shared-image-model": "apimart-images",
    },
  }));
  assert.equal(generationCapabilities("sync", "shared-image-model", agent, "CPA GPT Image")?.protocol, "openai-images");
  assert.equal(generationCapabilities("sync", "shared-image-model", agent, "apimart")?.protocol, "apimart-images");
  assert.equal(generationCapabilities("async-task", "shared-image-model", agent, "apimart")?.pixelSizes, undefined);
  assert.deepEqual(generationCapabilities("async-task", "shared-image-model", agent, "apimart")?.resolutions, ["1k", "2k", "4k"]);
});

test("Ext version is explicit, respects Reader configuration and enters task identity", () => {
  const base = config("gpt-image-2.5-ext");
  assert.equal(generationRequestParams(base, { prompt: "fixture" }).version, "flare");
  assert.equal(generationRequestParams(base, { prompt: "fixture", version: "sunburst" }).version, "sunburst");
  assert.equal(generationRequestParams({ ...base, genVersion: "sunburst" as const }, { prompt: "fixture", version: "flare" }).version, "sunburst");
  assert.throws(() => generationRequestParams(config("gpt-image-2"), { prompt: "fixture", version: "sunburst" }), /Unsupported image model version/);
});

test("async Ext requests transmit the selected version but never unsupported quality", async (t) => {
  const requests: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("images/generations")) {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ data: [{ task_id: "catalog-ext-version" }] });
    }
    if (String(url).includes("/tasks/")) return Response.json({ data: { id: "catalog-ext-version", status: "completed", cost: 0.03,
      result: { images: [{ url: ["https://fixture.invalid/image.png"] }] } } });
    return new Response(png, { headers: { "content-type": "image/png" } });
  });
  const files = await generateWithAsyncTask({ ...config("gpt-image-2.5-ext"), genVersion: "sunburst", genQuality: "max" },
    { prompt: "fixture", resolution: "2K", requestKey: "catalog-ext-version" });
  assert.equal(files.length, 1);
  assert.equal(requests[0].version, "sunburst");
  assert.equal(requests[0].resolution, "2K");
  assert.equal(requests[0].quality, undefined);
});

test("model-specific limits reject invalid paid requests before any network call", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("must not fetch"); });
  await assert.rejects(generateWithAsyncTask(config("gemini-nano-banana-2.1-ext"), { prompt: "fixture", n: 2 }), /accepts n=1/);
  await assert.rejects(generateWithAsyncTask(config("z-image-turbo"), { prompt: "fixture", imageUrls: ["https://fixture.invalid/ref.png"] }), /at most 0 reference/);
  await assert.rejects(generateWithAsyncTask(config("wan2.7-image-pro"), { prompt: "fixture", resolution: "4K", imageUrls: ["https://fixture.invalid/ref.png"] }), /editing supports at most 2K/);
  assert.equal(calls, 0);
});

test("LaoZhang Gemini uses native generation with ratio, resolution and image decoding", async (t) => {
  const requests: { url: string; body: any }[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1120 } }, { headers: { "x-request-id": "catalog-gemini" } });
  });
  const files = await generateWithSync({ ...config("gemini-nano-banana-2.1", "sync"), genSize: "16:9", genResolution: "4K" }, { prompt: "fixture" });
  assert.equal(files.length, 1);
  assert.deepEqual(await readFile(files[0]), png);
  assert.equal(requests[0].url, "https://api.laozhang.ai/v1beta/models/gemini-nano-banana-2.1:generateContent");
  assert.deepEqual(requests[0].body.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "4K" });
  assert.equal(requests[0].body.quality, undefined);
});

test("HTTP 200 without an image preserves billing evidence and is never retried", async (t) => {
  let calls = 0;
  const observed: any[] = [];
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json({ candidates: [{ content: { parts: [{ text: "no image" }] } }] },
    { headers: { "x-request-id": "catalog-no-image" } }); });
  await assert.rejects(generateWithSync(config("gemini-nano-banana-2.1", "sync"), { prompt: "fixture", onUsage: (_usage, billing) => observed.push(billing) }), /returned no image/);
  assert.equal(calls, 1);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].requestId, "catalog-no-image");
  assert.equal(observed[0].returnedImages, 0);
});

test("partial catalogs preserve unspecified capabilities and explicit empty arrays across sources", async () => {
  const agent = join(root, "partial-agent"), project = join(root, "partial-project");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(agent, { recursive: true }); await mkdir(join(project, ".pi"), { recursive: true });
  await writeFile(join(agent, "image-models.json"), JSON.stringify([
    { id: "gpt-image-2", ratios: [], maxImages: 2 },
    { id: "new-async-model", ratios: ["3:4"] },
    { id: "new-invalid-backend-model", backends: ["invalid"], ratios: ["3:4"] },
  ]));
  await writeFile(join(agent, "image-generation.json"), JSON.stringify({ models: { "gpt-image-2": { maxReferences: 7 } },
    providers: { fixture: { baseUrl: "https://fixture.invalid/v1", models: [{ id: "gpt-image-2", versions: [] }] } } }));
  await writeFile(join(project, ".pi/image-models.json"), JSON.stringify({ "gpt-image-2": { maxImages: 3 } }));
  await writeFile(join(project, ".pi/image-generation.json"), JSON.stringify({ models: [{ id: "gpt-image-2", resolutions: [] }],
    providers: { fixture: { baseUrl: "https://fixture.invalid/v1", models: [{ id: "gpt-image-2", maxReferences: 9 }] } } }));
  const catalog = loadDynamicModelCatalog(agent, project);
  const model = catalog["gpt-image-2"];
  assert.deepEqual(model.backends, ["async-task"]); assert.deepEqual(model.ratios, []);
  assert.deepEqual(model.resolutions, []); assert.deepEqual(model.versions, []);
  assert.equal(model.maxImages, 3); assert.equal(model.maxReferences, 9);
  assert.deepEqual(catalog["new-async-model"].backends, ["async-task"]);
  assert.deepEqual(catalog["new-invalid-backend-model"].backends, ["sync"]);
});

test("dynamic config-driven catalog decouples models from plugin code", async () => {
  const customAgentDir = join(root, "agent-dynamic");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(customAgentDir, { recursive: true });

  // 1. Write an image-models.json with a brand new model
  await writeFile(join(customAgentDir, "image-models.json"), JSON.stringify([
    {
      id: "brand-new-custom-model",
      note: "配置驱动声明的新模型",
      backends: ["async-task"],
      resolutions: ["1K", "2K"],
      ratios: ["1:1", "16:9"],
      maxImages: 2,
      maxReferences: 8,
    }
  ]));

  // 2. Write image-generation.json with models map and provider-level models
  await writeFile(join(customAgentDir, "image-generation.json"), JSON.stringify({
    models: {
      "gpt-image-2": {
        note: "配置自定义覆盖说明",
        maxImages: 3,
      }
    },
    providers: {
      laozhang: {
        baseUrl: "https://api.laozhang.ai/v1",
        models: [
          {
            id: "laozhang-special-model",
            note: "老张新模型",
            backends: ["sync"],
            pixelSizes: ["1024x1024", "2048x2048"],
            qualities: ["standard", "hd"],
            maxImages: 1,
            maxReferences: 0,
          }
        ]
      }
    }
  }));

  const catalog = loadDynamicModelCatalog(customAgentDir);
  assert.ok(catalog["brand-new-custom-model"], "new model must be present");
  assert.equal(catalog["brand-new-custom-model"].maxImages, 2);
  assert.equal(catalog["brand-new-custom-model"].note, "配置驱动声明的新模型");

  assert.equal(catalog["gpt-image-2"].maxImages, 3, "existing model field should be overridden");
  assert.equal(catalog["gpt-image-2"].note, "配置自定义覆盖说明");
  assert.deepEqual(catalog["gpt-image-2"].backends, GEN_CAPABILITIES["gpt-image-2"].backends);
  assert.deepEqual(catalog["gpt-image-2"].ratios, GEN_CAPABILITIES["gpt-image-2"].ratios);
  assert.equal(catalog["gpt-image-2"].maxReferences, GEN_CAPABILITIES["gpt-image-2"].maxReferences);

  assert.ok(catalog["laozhang-special-model"], "provider-level model must be present");
  assert.equal(catalog["laozhang-special-model"].maxReferences, 0);

  const panel = generationPanelCapabilities("apimart", customAgentDir);
  assert.ok(panel["brand-new-custom-model"]);
  assert.deepEqual(panel["brand-new-custom-model"].resolutions, ["1K", "2K"]);
  const chatPanel = generationPanelCapabilities("cpa", customAgentDir, undefined, "chat-completions");
  assert.deepEqual(chatPanel["gemini-3.1-flash-image"].resolutions, ["0.5K", "1K", "2K", "4K"]);
  assert.ok(chatPanel["gemini-3.1-flash-image"].ratios?.includes("16:9"));
  assert.equal(chatPanel["gemini-3.1-flash-image"].pixelSizes, undefined);
  assert.equal(chatPanel["gemini-3.1-flash-image"].qualities, undefined);

  // Parameters resolve according to the dynamic model's config
  const resolved = resolveGenParams("brand-new-custom-model", "16:9", "2K", "any");
  assert.equal(resolved.size, "16:9");
  assert.equal(resolved.resolution, "2K");
});
