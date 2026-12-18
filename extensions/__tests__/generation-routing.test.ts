import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { localImageToDataUri, resolveGenerationReferences, generateWithAsyncTask, GenerationPendingError, resolveEffectiveConfig, generationTaskStore, SETTLED_TASK_TTL_MS, type GenerationTask } from "../../core.ts";
import { generationTaskId } from "../../tasks.ts";

// Resolve Pi's existing peer dependency; Node loads TypeScript without a test loader.
const runtime = createRequire(import.meta.url);
const typebox = runtime.resolve("typebox", { paths: [
	join(homedir(), ".pi/agent/npm"), join(homedir(), ".local/share/pi-web-reader/current"),
] });
const resolver = registerHooks({
	resolve(specifier, context, nextResolve) {
		return specifier === "typebox"
			? { url: pathToFileURL(typebox).href, shortCircuit: true }
			: nextResolve(specifier, context);
	},
});
const { default: activate } = await import("../index.ts").finally(() => resolver.deregister());
const sdkPath = [join(homedir(), ".local/share/pi-web-reader/current"), join(homedir(), ".pi/agent/npm")]
	.map((root) => join(root, "node_modules/@earendil-works/pi-coding-agent/dist/index.js")).find(existsSync);
assert.ok(sdkPath, "Pi SDK is required for native lifecycle regression tests");
const { ExtensionRunner, createExtensionRuntime } = await import(pathToFileURL(sdkPath).href);
const { validateToolArguments } = await import(pathToFileURL(join(dirname(sdkPath), "../../pi-ai/dist/utils/validation.js")).href);
const root = await mkdtemp(join(tmpdir(), "pi-generation-routing-"));
const agentDir = join(root, "agent");
await mkdir(agentDir);
await writeFile(join(agentDir, "image-generation.json"), JSON.stringify({
	defaultProvider: "fixture", defaultModelId: "gpt-image-2.5-flare",
	outputDir: join(root, "output"), providers: { fixture: { baseUrl: "https://fixture.invalid/v1" } },
}));
await writeFile(join(agentDir, "multimodal-proxy.json"), JSON.stringify({ genEnabled: "on" }));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(async () => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(root, { recursive: true, force: true });
});
const sharp = createRequire(join(homedir(), ".pi/agent/npm/package.json"))("sharp");
const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#476280" } }).png().toBuffer();
const photo = join(root, "圣家堂.png");
const spacedPhoto = join(root, "旅行 图.png");
await writeFile(photo, png);
const spacedPng = Buffer.concat([png, Buffer.from([1])]);
const attachmentPng = Buffer.concat([png, Buffer.from([2])]);
await writeFile(spacedPhoto, spacedPng);
let largePhoto: string | undefined;
async function largeReference(): Promise<string> {
	if (!largePhoto) {
		largePhoto = join(root, "large-reference.png");
		const bytes = await sharp(randomBytes(1024 * 1024 * 4), { raw: { width: 1024, height: 1024, channels: 4 } }).png().toBuffer();
		await writeFile(largePhoto, bytes);
	}
	return largePhoto;
}

function harness() {
	const hooks = new Map<string, any>();
	const tools: any[] = [];
	const commands: string[] = [];
	const entries: any[] = [];
	let activeTools = ["read", "edit", "image_gen_enable"];
	activate({
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
		on: (name: string, handler: any) => hooks.set(name, handler),
		registerTool: (tool: any) => tools.push(tool),
		registerCommand: (name: string) => commands.push(name),
		getAllTools: () => tools,
		getActiveTools: () => activeTools,
		setActiveTools: (next: string[]) => { activeTools = [...next]; },
	});
	const ctx = {
		cwd: root, signal: new AbortController().signal,
		sessionManager: { getEntries: () => [] },
	};
	return { hooks, tools, commands, entries, ctx, tool: tools.find((item) => item.name === "generate_image"), getActiveTools: () => activeTools };
}

function mockProvider(t: any) {
	return t.mock.method(globalThis, "fetch", async () =>
		Response.json({ data: [{ b64_json: png.toString("base64") }] }));
}

async function generate(h: ReturnType<typeof harness>, params: Record<string, unknown> = {}, ctx = h.ctx) {
	return h.tool.execute("fixture-call", {
		prompt: "photo-to-watercolor fixture", action: "generate", reference_mode: "auto_current", ...params,
	}, undefined, undefined, ctx);
}

function assertSuccess(result: any) {
	assert.match(result.content[0].text, /^Successfully generated 1 image/);
}

describe("generation-only tool routing", () => {
	it("exposes photo redraw and image-producing Skill execution with honest completion rules", async () => {
		const h = harness();
		const text = [h.tool.description, h.tool.promptSnippet, ...h.tool.promptGuidelines].join(" ");
		for (const pattern of [/style transfer/i, /redraw/i, /image-producing Skill/i,
			/reading.*preparation/i, /prompt-only/i, /successful.*saved/i]) assert.match(text, pattern);
		assert.deepEqual(h.tools.map((tool) => tool.name), ["image_gen_enable", "generate_image", "generation_task"]);
		const enable = h.tools.find((tool) => tool.name === "image_gen_enable");
		const taskTool = h.tools.find((tool) => tool.name === "generation_task");
		assert.equal(enable.exposure, "model-only");
		assert.notEqual(enable.defaultActive, false);
		assert.equal(h.tool.defaultActive, false);
		assert.equal(taskTool.defaultActive, false);
		const activated = await enable.execute("enable-call", {}, undefined, undefined, h.ctx);
		assert.equal(activated.isError, undefined);
		assert.deepEqual(h.getActiveTools(), ["read", "edit", "image_gen_enable", "generate_image", "generation_task"]);
		assert.equal(h.tool.parameters.properties.version, undefined);
		assert.deepEqual(h.commands, ["imagine", "image-gen"]);
	});

	it("rejects undeclared tool fields after SDK validation and preserves the per-run attempt limit", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: "fixture", images: [] }, h.ctx);
		const args = validateToolArguments(h.tool, { name: "generate_image", arguments: {
			prompt: "fixture", action: "generate", reference_mode: "none", version: "sunburst",
		} });
		assert.equal(args.version, "sunburst", "SDK must pass the undeclared field to the tool in this configuration");
		const first = await h.tool.execute("unknown-version", args, undefined, undefined, h.ctx);
		assert.equal(first.isError, true);
		assert.match(first.content[0].text, /does not accept version.*Reader\/session.*no image request/i);
		for (let i = 0; i < 4; i++) {
			const extra = await h.tool.execute(`unknown-${i}`, { prompt: "fixture", seed: 1 }, undefined, undefined, h.ctx);
			assert.equal(extra.isError, true); assert.match(extra.content[0].text, /undeclared parameter/i);
		}
		const limited = await generate(h, { reference_mode: "none" });
		assert.match(limited.content[0].text, /call limit reached/i);
		assert.equal(fetch.mock.callCount(), 0);
		await h.hooks.get("before_agent_start")({ prompt: "next run", images: [] }, h.ctx);
		assertSuccess(await generate(h, { reference_mode: "none" }));
		assert.equal(fetch.mock.callCount(), 1);
	});

	it("starts an idle session without appending to its history or requesting images", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("session_start")({}, h.ctx);
		assert.deepEqual(h.entries, []);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("cancels owned reconciliation timers on shutdown and session switches", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const stop of ["session_shutdown", "session_before_switch"]) {
			const h = harness();
			let reads = 0;
			h.ctx.sessionManager.getEntries = () => {
				reads++;
				return [{ type: "custom", customType: "image-generation-usage", data: { version: 2,
					provider: "fixture", model: "gpt-image-2", usage: { usageAvailable: false },
					usageEvent: { id: "image-generation:lifecycle" }, billing: { status: "pending", source: "apimart-task", currency: "USD", taskId: "task-fixture", startedAt: Date.now() } } }] as any;
			};
			await h.hooks.get("session_start")({}, h.ctx);
			const before = reads;
			await h.hooks.get(stop)({}, h.ctx);
			t.mock.timers.tick(60_000);
			await Promise.resolve();
			assert.equal(reads, before);
			assert.deepEqual(h.entries, []);
		}
	});

	it("captures references without analysis, file loading, network calls, or prompt/image rewriting", async (t) => {
		const h = harness();
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
		const event = { prompt: "只分析这张图 @/missing/reference.png", images: [], systemPrompt: "unchanged" };
		const original = structuredClone(event);
		const result = await h.hooks.get("before_agent_start")(event, h.ctx);
		assert.equal(result, undefined);
		assert.deepEqual(event, original);
		assert.equal(fetch.mock.callCount(), 0);
		assert.deepEqual([...h.hooks.keys()], ["session_start", "session_before_switch", "session_shutdown", "before_agent_start", "before_provider_request", "message_end"]);
	});

	it("binds Responses auto tool choice to the declared functions without changing model or user input", async () => {
		const h = harness(); const hook = h.hooks.get("before_provider_request");
		assert.equal(typeof hook, "function");
		const payload = { model: "gpt-6.1-sol", input: [{ role: "user", content: "Create the requested photo artwork." }],
			tools: [{ type: "function", name: "read", parameters: { type: "object" } },
				{ type: "function", name: "generate_image", parameters: { type: "object" } }], stream: true };
		const original = structuredClone(payload);
		const runner = new ExtensionRunner([{ path: "fixture", handlers: new Map([...h.hooks].map(([name, handler]) => [name, [handler]])) }],
			createExtensionRuntime(), root, h.ctx.sessionManager, {});
		runner.bindCore({}, { getModel: () => ({ api: "openai-responses" }) });
		for (const tool_choice of [undefined, "auto"]) {
			const request = { ...payload, ...(tool_choice ? { tool_choice } : {}) };
			const result = await hook({ payload: request }, { ...h.ctx, model: { api: "openai-responses" } });
			assert.deepEqual(result.tool_choice, { type: "allowed_tools", mode: "auto", tools: [
				{ type: "function", name: "read" }, { type: "function", name: "generate_image" },
			] });
			assert.equal(result.input, request.input); assert.equal(result.tools, request.tools);
			assert.equal(result.model, request.model); assert.equal(result.stream, request.stream);
			assert.deepEqual(await runner.emitBeforeProviderRequest(request), result);
		}
		assert.deepEqual(payload, original);
	});

	it("preserves explicit tool policies, other APIs, mixed tool loadouts and requests without this generation tool", async () => {
		const h = harness(); const hook = h.hooks.get("before_provider_request");
		assert.equal(typeof hook, "function");
		const base = { model: "gpt-6.1-sol", tools: [{ type: "function", name: "generate_image" }] };
		const ctx = { ...h.ctx, model: { api: "openai-responses" } };
		for (const tool_choice of ["none", "required", { type: "function", name: "read" }, { type: "allowed_tools", mode: "auto", tools: [] }]) {
			assert.equal(await hook({ payload: { ...base, tool_choice } }, ctx), undefined);
		}
		for (const tools of [[], [{ type: "function", name: "read" }], [...base.tools, { type: "image_generation" }],
			[...base.tools, { type: "custom", name: "codemode" }], [...base.tools, null], [...base.tools, { type: "function" }]]) {
			assert.equal(await hook({ payload: { ...base, tools } }, ctx), undefined);
		}
		for (const payload of [null, [], true, 1, "invalid", { tools: null }]) assert.equal(await hook({ payload }, ctx), undefined);
		assert.equal(await hook({ payload: base }, { ...h.ctx, model: { api: "google-generative-ai" } }), undefined);
		assert.equal(await hook({ payload: base }, h.ctx), undefined);
	});

	it("returns the saved image bytes and exact image Markdown as the successful delivery", async (t) => {
		const h = harness(); mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, h.ctx);
		const result = await generate(h);
		assertSuccess(result);
		assert.deepEqual(result.content.map((block: any) => block.type), ["text", "image"]);
		assert.deepEqual(result.content[1], { type: "image", mimeType: "image/png", data: png.toString("base64") });
		assert.equal(result.details.inlineImageCount, 1);
		assert.equal(result.details.model, "gpt-image-2.5-flare");
		assert.equal(result.details.files.length, 1);
		assert.equal(h.entries.length, 1);
		assert.equal(h.entries[0].customType, "image-generation-usage");
		assert.ok(result.content[0].text.includes(`](${result.details.files[0]})`));
		assert.match(result.content[0].text, /exact.*Markdown image link/i);
	});

	it("backfills images through the real SDK message_end dispatcher, not a made-up event", async (t) => {
		const h = harness(); mockProvider(t);
		const runner = new ExtensionRunner([{ path: "fixture", handlers: new Map([...h.hooks].map(([name, handler]) => [name, [handler]])) }],
			createExtensionRuntime(), root, h.ctx.sessionManager, {});
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, h.ctx);
		const generated = await generate(h);
		assert.equal(await runner.emitMessageEnd({ type: "message_end", message: { role: "toolResult", content: [] } }), undefined);
		assert.equal(await runner.emitMessageEnd({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [] } }), undefined);
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "A plain download link is not an image." }] };
		const original = structuredClone(message);
		const updated = await runner.emitMessageEnd({ type: "message_end", message });
		assert.deepEqual(message, original);
		assert.ok(updated, "SDK must dispatch the registered message_end transformer");
		assert.deepEqual(updated.content.map((block: any) => block.type), ["text", "text"]);
		assert.ok(updated.content[1].text.includes(`](${generated.details.files[0]})`));
		assert.match(updated.content[1].text, /!\[/);
		assert.equal(await runner.emitMessageEnd({ type: "message_end", message }), undefined);
	});

	it("keeps pending previews session-local, avoids duplicate images, and clears them on the next user turn", async (t) => {
		const h = harness(); mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, h.ctx);
		const result = await generate(h);
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `![Different caption](${result.details.files[0]})` }] };
		const hook = h.hooks.get("message_end"); assert.equal(typeof hook, "function");
		const other = { ...h.ctx, sessionManager: { getEntries: () => [], appendCustomEntry: () => undefined } };
		assert.equal(await hook({ message }, other), undefined);
		assert.equal(await hook({ message }, h.ctx), undefined);
		assert.equal(message.content[0].text.match(/!\[/g)?.length, 1);
		await generate(h);
		await h.hooks.get("before_agent_start")({ prompt: "Only discuss the result." }, h.ctx);
		assert.equal(await hook({ message: { role: "assistant", stopReason: "stop", content: [] } }, h.ctx), undefined);
	});

	it("passes an @CJK path from a drawing Skill request to the configured editing backend", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `<skill name="drawing">Example @/missing/decoy.png</skill>\n@${photo}` }, h.ctx);
		assertSuccess(await generate(h));
		assert.equal(String(fetch.mock.calls[0].arguments[0]), "https://fixture.invalid/v1/images/edits");
		const form = fetch.mock.calls[0].arguments[1].body as FormData;
		assert.equal(form.getAll("image[]").length, 1);
		assert.deepEqual(Buffer.from(await (form.get("image[]") as Blob).arrayBuffer()), png);
	});

	it("accepts the source drawing's PNG plus 90/0 compression without changing output format", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, h.ctx);
		for (const output_compression of [90, 0]) {
			assertSuccess(await generate(h, { reference_mode: "selected_current", reference_indices: [0],
				background: "opaque", output_format: "png", output_compression, quality: "high", n: 1 }));
		}
		assert.equal(fetch.mock.callCount(), 2);
		for (const call of fetch.mock.calls) {
			const form = call.arguments[1].body as FormData;
			assert.equal(form.get("model"), "gpt-image-2.5-flare");
			assert.equal(form.get("output_format"), "png");
			assert.equal(form.has("output_compression"), false);
			assert.equal(form.getAll("image[]").length, 1);
		}
	});

	for (const model of ["gpt-image-2", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst"]) {
		it(`uses APIMart upload -> JSON task -> poll -> download for ${model}`, async (t) => {
			const projectDir = join(root, ".pi"); await mkdir(projectDir, { recursive: true });
			const projectConfig = join(projectDir, "image-generation.json");
			await writeFile(projectConfig, JSON.stringify({ providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } }));
			t.after(() => rm(projectConfig, { force: true }));
			const h = harness();
			const ctx = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getEntries: () => [
				{ type: "custom", customType: "image-generation-config", data: { genProvider: "apimart", genModelId: model, genBackend: "sync" } },
			] } };
			const calls: string[] = [];
			t.mock.method(globalThis, "fetch", async (url, init) => {
				calls.push(String(url));
				if (calls.length === 1) {
					assert.equal(String(url), "https://fixture.invalid/v1/uploads/images");
					assert.equal((init!.body as FormData).getAll("file").length, 1);
					return Response.json({ url: "https://fixture.invalid/uploaded.jpg" });
				}
				if (calls.length === 2) {
					assert.equal(String(url), "https://fixture.invalid/v1/images/generations");
					const body = JSON.parse(init!.body as string);
					assert.equal(body.model, model); assert.equal(body.size, "3:4"); assert.equal(body.resolution, "2k");
					if (model === "gpt-image-2") {
						for (const field of ["background", "output_format", "output_compression"]) assert.equal(Object.hasOwn(body, field), false);
					} else {
						assert.equal(body.quality, "high"); assert.equal(body.output_format, "png");
						assert.equal(body.background, "opaque"); assert.equal(Object.hasOwn(body, "output_compression"), false);
					}
					assert.deepEqual(body.image_urls, ["https://fixture.invalid/uploaded.jpg"]);
					return Response.json({ data: [{ task_id: "fixture-task" }] });
				}
				if (calls.length === 3) {
					assert.equal(String(url), "https://fixture.invalid/v1/tasks/fixture-task?language=en");
					return Response.json({ data: { status: "completed", result: { images: [{ url: ["https://fixture.invalid/result.png"] }] } } });
				}
				assert.equal(calls.length, 4); assert.equal(String(url), "https://fixture.invalid/result.png");
				return new Response(png, { headers: { "content-type": "image/png" } });
			});
			await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, ctx);
			const result = await h.tool.execute("fixture-apimart", { prompt: "travel-journal fixture", action: "generate",
				reference_mode: "selected_current", reference_indices: [0], size: "3:4", resolution: "2k", quality: "high",
				background: "opaque", output_format: "png", output_compression: 90, n: 1,
			}, undefined, undefined, ctx);
			assertSuccess(result); assert.equal(calls.length, 4);
		});
	}

	it("keeps attachments first, deduplicates paths, and accepts quoted spaces and relative paths", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({
			prompt: `@"${spacedPhoto}" @"${spacedPhoto}" @./圣家堂.png`,
			images: [{ data: attachmentPng.toString("base64"), mimeType: "image/png" }],
		}, h.ctx);
		assertSuccess(await generate(h, { reference_mode: "selected_current", reference_indices: [2, 0, 1] }));
		const form = fetch.mock.calls[0].arguments[1].body as FormData;
		const uploaded = await Promise.all(form.getAll("image[]").map(async (image) => Buffer.from(await (image as Blob).arrayBuffer())));
		assert.deepEqual(uploaded, [png, attachmentPng, spacedPng]);
	});

	it("reuses the latest reference on a text-only retry, including edit's default mode", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, h.ctx);
		await h.hooks.get("before_agent_start")({ prompt: "继续" }, h.ctx);
		assertSuccess(await generate(h, { action: "edit", reference_mode: undefined }));
		assert.equal(String(fetch.mock.calls[0].arguments[0]), "https://fixture.invalid/v1/images/edits");
	});

	it("loads only selected paths and leaves reference_mode=none as pure text-to-image", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `@${photo} @/missing/unselected.png` }, h.ctx);
		assertSuccess(await generate(h, { reference_mode: "selected_current", reference_indices: [0] }));
		assertSuccess(await generate(h, { reference_mode: "none" }));
		assert.equal(String(fetch.mock.calls[1].arguments[0]), "https://fixture.invalid/v1/images/generations");
	});

	it("does not capture bare paths, remote URLs, or extension-prefix decoys", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `${photo} @https://example.invalid/photo.png @${photo}.bak @${photo}文件` }, h.ctx);
		const result = await generate(h);
		assert.match(result.content[0].text, /No image/i);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("keeps references isolated between sessions", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}` }, h.ctx);
		const other = { ...h.ctx, sessionManager: { getEntries: () => [], appendCustomEntry: () => undefined } };
		await h.hooks.get("before_agent_start")({ prompt: "继续" }, other);
		const result = await generate(h, {}, other);
		assert.match(result.content[0].text, /No image/i);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("shows a small-reference warning in both the tool result and final reply", async (t) => {
		const h = harness(); const fetch = mockProvider(t); const updates: any[] = [];
		const invalid = join(root, "small-invalid-reference.jpg"); await writeFile(invalid, Buffer.from([0xff, 0xd8, 0xff, 0]));
		await h.hooks.get("before_agent_start")({ prompt: `@${invalid}`, images: [] }, h.ctx);
		const result = await h.tool.execute("warn-reference", { prompt: "fixture", action: "edit", reference_mode: "auto_current" },
			undefined, (update: any) => updates.push(update), h.ctx);
		assertSuccess(result); assert.equal(fetch.mock.callCount(), 1);
		assert.match(result.content[0].text, /Warning: Reference 1.*without verifying|Warning: Reference 1.*could not be verified/i);
		assert.equal(result.details.referenceWarnings.length, 1); assert.ok(updates.some((item) => item.details?.referenceWarnings));
		assert.doesNotMatch(result.content[0].text, /small-invalid-reference/);
		const final = await h.hooks.get("message_end")({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } }, h.ctx);
		assert.match(final.message.content[1].text, /Warning: Reference 1/);
	});

	it("retains a small-reference warning when the provider fails", async (t) => {
		const h = harness(); const invalid = join(root, "small-invalid-failed.jpg"); await writeFile(invalid, Buffer.from([0xff, 0xd8, 0xff, 0]));
		t.mock.method(globalThis, "fetch", async () => new Response("fixture error", { status: 503 }));
		await h.hooks.get("before_agent_start")({ prompt: `@${invalid}`, images: [] }, h.ctx);
		const result = await generate(h, { action: "edit" });
		assert.equal(result.isError, true); assert.match(result.content[0].text, /Warning: Reference 1/);
		assert.equal(result.details.referenceWarnings.length, 1);
		const final = await h.hooks.get("message_end")({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Failed" }] } }, h.ctx);
		assert.match(final.message.content[1].text, /Warning: Reference 1/);
	});

	it("retains a small-reference warning when an asynchronous task remains pending", async (t) => {
		const h = harness(); const invalid = join(root, "small-invalid-pending.jpg"); await writeFile(invalid, Buffer.from([0xff, 0xd8, 0xff, 0]));
		const projectDir = join(root, ".pi"); await mkdir(projectDir, { recursive: true });
		const projectConfig = join(projectDir, "image-generation.json");
		await writeFile(projectConfig, JSON.stringify({ providers: { apimart: { baseUrl: "https://fixture.invalid/v1" } } }));
		t.after(() => rm(projectConfig, { force: true }));
		let now = 1_800_000; t.mock.method(Date, "now", () => { now += 310_000; return now; });
		t.mock.method(globalThis, "fetch", async (url: any) => {
			if (String(url).endsWith("/uploads/images")) return Response.json({ url: "https://fixture.invalid/reference.jpg" });
			if (String(url).endsWith("/images/generations")) return Response.json({ task_id: "warning-pending" });
			return Response.json({ data: { id: "warning-pending", status: "processing" } });
		});
		const ctx = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getEntries: () => [
			{ type: "custom", customType: "image-generation-config", data: { genProvider: "apimart", genModelId: "gpt-image-2" } },
		] } };
		await h.hooks.get("before_agent_start")({ prompt: `@${invalid}`, images: [] }, ctx);
		const result = await generate(h, { action: "edit" }, ctx);
		assert.match(result.content[0].text, /still pending/i); assert.match(result.content[0].text, /Warning: Reference 1/);
		assert.equal(result.details.referenceWarnings.length, 1);
		await h.hooks.get("session_shutdown")({}, ctx);
	});

	it("cancels an oversized reference without uploading or submitting a task", async (t) => {
		const h = harness(); const fetch = mockProvider(t); const photo = await largeReference(); let title = "";
		const ctx = { ...h.ctx, hasUI: true, ui: { select: async (value: string) => { title = value; return "取消"; } } };
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}`, images: [] }, ctx);
		const result = await generate(h, { action: "edit" }, ctx);
		assert.equal(result.isError, true); assert.match(result.content[0].text, /cancelled/i);
		assert.match(title, /#1.*MiB/); assert.equal(fetch.mock.callCount(), 0);
	});

	it("shows original attachment indices when selected references are reordered", async (t) => {
		const h = harness(); const fetch = mockProvider(t); const photo = await largeReference(); let title = "";
		const ctx = { ...h.ctx, hasUI: true, ui: { select: async (value: string) => { title = value; return "取消"; } } };
		const images = [{ data: png.toString("base64"), mimeType: "image/png" }, { data: png.toString("base64"), mimeType: "image/png" },
			{ data: (await readFile(photo)).toString("base64"), mimeType: "image/png" }];
		await h.hooks.get("before_agent_start")({ prompt: "fixture", images }, ctx);
		const result = await generate(h, { action: "edit", reference_mode: "selected_current", reference_indices: [2, 0, 1] }, ctx);
		assert.equal(result.isError, true); assert.match(title, /#3.*MiB/); assert.equal(fetch.mock.callCount(), 0);
	});

	it("requires an interactive choice for an oversized reference when the host has no UI", async (t) => {
		const h = harness(); const fetch = mockProvider(t); const photo = await largeReference();
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}`, images: [] }, h.ctx);
		const result = await generate(h, { action: "edit" });
		assert.equal(result.isError, true); assert.ok(result.details.decisionRequired); assert.equal(fetch.mock.callCount(), 0);
	});

	it("ignores a late UI response after the session switches", async (t) => {
		const h = harness(); const fetch = mockProvider(t); const photo = await largeReference();
		let ready!: () => void, reply!: (choice: string) => void;
		const started = new Promise<void>((resolve) => { ready = resolve; });
		const ctx = { ...h.ctx, hasUI: true, ui: { select: async () => {
			ready(); return new Promise<string>((resolve) => { reply = resolve; });
		} } };
		await h.hooks.get("before_agent_start")({ prompt: `@${photo}`, images: [] }, ctx);
		const pending = generate(h, { action: "edit" }, ctx); await started;
		await h.hooks.get("session_before_switch")({}, ctx);
		const result = await pending; reply("保持当前大小上传（可能失败）"); await Promise.resolve();
		assert.equal(result.isError, true); assert.match(result.content[0].text, /cancelled/i); assert.equal(fetch.mock.callCount(), 0);
	});

	it("labels local reference preparation failures before any provider request", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		const missing = join(root, "missing-stage.png");
		await h.hooks.get("before_agent_start")({ prompt: `@${missing}` }, h.ctx);
		const result = await generate(h);
		assert.match(result.content[0].text, /reference preparation.*ENOENT/i);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("reports missing, non-image, and oversized local references before any provider request", async (t) => {
		const h = harness(); const fetch = mockProvider(t);
		const invalid = join(root, "invalid.png"); await writeFile(invalid, "not an image");
		const oversized = join(root, "oversized.png"); await writeFile(oversized, png); await truncate(oversized, 50 * 1024 * 1024 + 1);
		const directory = join(root, "directory.png"); await mkdir(directory);
		const audio = join(root, "audio.png"); await writeFile(audio, "RIFF1234WAVE");
		for (const [path, error] of [[join(root, "missing.png"), /ENOENT/], [invalid, /image format/i],
			[oversized, /50 MB/i], [directory, /regular file/i], [audio, /image format/i]] as const) {
			await h.hooks.get("before_agent_start")({ prompt: `@${path}` }, h.ctx);
			const result = await generate(h);
			assert.match(result.content[0].text, error);
			assert.equal(result.isError, true);
		}
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("marks disabled generation and provider responses without saved files as failures", async (t) => {
		const h = harness();
		const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{}] }));
		const off = { ...h.ctx, sessionManager: { ...h.ctx.sessionManager, getEntries: () => [
			{ type: "custom", customType: "image-generation-config", data: { genEnabled: "off" } },
		] } };
		const disabled = await h.tool.execute("fixture-off", { prompt: "fixture", action: "generate", reference_mode: "none" }, undefined, undefined, off);
		assert.equal(disabled.isError, true);
		assert.equal(fetch.mock.callCount(), 0);
		const empty = await generate(h, { reference_mode: "none" });
		assert.match(empty.content[0].text, /No generated image files/);
		assert.equal(empty.isError, true);
		assert.equal(fetch.mock.callCount(), 1);
	});

	it("preserves supported image MIME types when reading selected local files", async () => {
		for (const [extension, bytes, mime] of [
			["gif", Buffer.from("GIF89a"), "image/gif"], ["bmp", Buffer.from("BM"), "image/bmp"],
			["webp", Buffer.from("RIFF1234WEBP"), "image/webp"], ["jpg", Buffer.from([255, 216, 255]), "image/jpeg"],
		] as const) {
			const file = join(root, `format.${extension}`); await writeFile(file, bytes);
			assert.equal(await localImageToDataUri(file, root), `data:${mime};base64,${bytes.toString("base64")}`);
		}
	});
});

describe("original task tool integration", () => {
	it("queries and recovers a pending task through the Pi tool without another paid request", async (t) => {
		const h = harness();
		const ctx = { ...h.ctx, sessionManager: { getEntries: () => [], getSessionId: () => "task-tool-session" } };
		let posts = 0, ready = false, task: any;
		t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
			if (init?.method === "POST") { posts++; return Response.json({ task_id: "tool-upstream" }); }
			if (String(input).includes("/tasks/")) return Response.json({ data: { id: "tool-upstream", status: ready ? "completed" : "processing",
				...(ready ? { result: { images: [{ url: ["https://fixture.invalid/tool-image.png"] }] } } : {}) } });
			return new Response(png);
		});
		const config = { ...resolveEffectiveConfig([], root), genBackend: "async-task" as const };
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", waitMs: 0,
			owner: { project: await realpath(root), sessionId: "task-tool-session" }, onTask: (value) => { task = value; } }), GenerationPendingError);
		const tool = h.tools.find((item) => item.name === "generation_task");
		const pending = await tool.execute("query", { task_id: task.id, action: "status" }, undefined, undefined, ctx);
		assert.equal(pending.isError, undefined); assert.equal(pending.details.task.state, "pending");
		ready = true;
		const restored = await tool.execute("recover", { task_id: task.id, action: "recover" }, undefined, undefined, ctx);
		assert.equal(restored.isError, undefined); assert.equal(restored.details.task.state, "saved");
		assert.equal(restored.content[1].type, "image"); assert.match(restored.content[0].text, /without regenerating/); assert.equal(posts, 1);
		const before = h.entries.length;
		const other = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "different-session" } };
		await tool.execute("other-session", { task_id: task.id, action: "recover" }, undefined, undefined, other);
		assert.equal(h.entries.length, before, "another session's task cannot move its billing into this session");
	});

	it("bounds background polling to 24 hours, prunes expired tasks on listing, and prioritizes unsettled tasks within 20 items", async (t) => {
		const taskDir = join(agentDir, "image-generation-tasks");
		await rm(taskDir, { recursive: true, force: true });
		t.after(() => rm(taskDir, { recursive: true, force: true }));
		const h = harness();
		await h.hooks.get("session_start")({}, { ...h.ctx, sessionManager: { getEntries: () => [], getSessionId: () => "no-tasks-session" } });
		assert.equal(existsSync(taskDir), false, "session_start must not create image-generation-tasks when unused");

		const project = await realpath(root);
		const now = Date.now();
		const writeTask = async (id: string, state: GenerationTask["state"], at: number, billingStatus: "confirmed" | "pending" = "confirmed") => {
			await mkdir(taskDir, { recursive: true });
			const record: GenerationTask = {
				version: 1, id, state, createdAt: at, updatedAt: at, provider: "fixture", model: "gpt-image-2",
				baseUrl: "https://fixture.invalid/v1", outputDir: join(root, "output"), filename: "fixture", count: 1,
				owner: { project, sessionId: "bounded-session" }, params: { adjustments: [] },
				tasks: [{ id: "up-" + id.slice(0, 8), receiptId: "image-generation:" + id,
					usage: { input: 0, output: 0, inputImage: 0, outputImage: 0, totalTokens: 0, usageAvailable: false },
					billing: { status: billingStatus, source: "apimart-task", currency: "USD", taskId: "up-" + id.slice(0, 8), startedAt: at } }],
				images: [],
			};
			await writeFile(join(taskDir, id + ".json"), JSON.stringify(record));
			return record;
		};

		const stalePending = await writeTask(generationTaskId("stale-pending"), "pending", now - 25 * 60 * 60 * 1000, "pending");
		const expiredSettled = await writeTask(generationTaskId("expired-settled"), "saved", now - SETTLED_TASK_TTL_MS - 60_000, "confirmed");
		for (let i = 0; i < 22; i++) {
			await writeTask(generationTaskId(`recent-saved-${i}`), "saved", now - (22 - i) * 1000, "confirmed");
		}

		t.mock.timers.enable({ apis: ["setTimeout"] });
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not poll tasks older than 24h"); });
		await h.hooks.get("session_start")({}, { ...h.ctx, sessionManager: { getEntries: () => [], getSessionId: () => "bounded-session" } });
		t.mock.timers.tick(5_000);
		await Promise.resolve();
		assert.equal(fetch.mock.callCount(), 0);

		const tool = h.tools.find((item) => item.name === "generation_task");
		const listed = await tool.execute("list", {}, undefined, undefined, { ...h.ctx, sessionManager: { getEntries: () => [], getSessionId: () => "bounded-session" } });
		assert.equal(listed.details.tasks.length, 20);
		assert.equal(listed.details.tasks[0].id, stalePending.id, "unsettled tasks must remain visible ahead of newer saved tasks");
		assert.equal(listed.details.tasks.some((item: any) => item.id === expiredSettled.id), false);
		assert.equal(existsSync(join(taskDir, expiredSettled.id + ".json")), false);
		assert.equal(await generationTaskStore(resolveEffectiveConfig([], root)).read(stalePending.id) !== undefined, true);
	});
});

describe("generation reference selection validation", () => {
	const image = { data: "fixture", mimeType: "image/png" };
	it("rejects edits with no reference and contradictory none mode", () => {
		assert.throws(() => resolveGenerationReferences("edit", undefined, undefined, [], []), /No image/);
		assert.throws(() => resolveGenerationReferences("edit", "none", undefined, [image], []), /requires a reference/);
	});
	it("rejects missing, out-of-range, duplicate, or misplaced indices", () => {
		for (const indices of [undefined, [], [-1], [1], [0, 0], [0.5]]) {
			assert.throws(() => resolveGenerationReferences("generate", "selected_current", indices, [image], []), /reference_indices/);
		}
		assert.throws(() => resolveGenerationReferences("generate", "all_current", [0], [image], []), /reference_indices/);
		assert.equal(resolveGenerationReferences("generate", "selected_current", [0], [image], []).images[0].image, image);
	});
});
