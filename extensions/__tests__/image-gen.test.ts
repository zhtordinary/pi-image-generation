import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	extForMime,
	GenerationPendingError,
	generateWithAsyncTask,
	generateWithChatCompletions,
	generateWithSync,
	generationCapabilities,
	imageFilenameStem,
	mimeForExt,
	normalizeImageGenerationUsage,
	recordGenerationUsage,
	resolveEffectiveConfig,
	resolveGenerationReferences,
	resolveGenParams,
	prepareReferenceForUpload,
	localImageToDataUri,
	REFERENCE_MAX_BYTES,
	saveImageBytes,
	sniffImageExt,
} from "../../core.ts";

// Config tests never read the real agent directory or credentials.
const agentDir = await mkdtemp(join(tmpdir(), "pi-image-gen-test-"));
const sharedRequire = createRequire(join(homedir(), ".pi/agent/npm/package.json"));
const sharp = sharedRequire("sharp");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(async () => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(agentDir, { recursive: true, force: true });
});

describe("image output filenames", () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	const at = new Date("2026-10-26T12:34:56");

	it("keeps readable Unicode labels and uses a human-readable timestamp", async (t) => {
		const outputDir = await mkdtemp(join(tmpdir(), "pi-image-filename-"));
		t.after(() => rm(outputDir, { recursive: true, force: true }));
		const file = await saveImageBytes(outputDir, "圣家堂 旅行地图叠加", png, ".png", at);
		assert.equal(basename(file), "圣家堂-旅行地图叠加_2026-10-26_12-34-56.png");
	});

	it("uses a readable fallback and avoids overwriting the same timestamp", async (t) => {
		const outputDir = await mkdtemp(join(tmpdir(), "pi-image-filename-"));
		t.after(() => rm(outputDir, { recursive: true, force: true }));
		const first = await saveImageBytes(outputDir, "!!!", png, ".png", at);
		const second = await saveImageBytes(outputDir, "!!!", png, ".png", at);
		assert.equal(basename(first), "generated-image_2026-10-26_12-34-56.png");
		assert.equal(basename(second), "generated-image_2026-10-26_12-34-56-2.png");
	});
});

describe("resolveGenParams", () => {
	for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]) {
		it(`${model}: accepts custom dimensions and new quality tiers`, () => {
			for (const quality of ["auto", "low", "medium", "high", "xhigh", "max"]) {
				const result = resolveGenParams(model, "1536x864", "4k", quality, undefined, undefined, undefined, "sync");
				assert.equal(result.size, "1536x864");
				assert.equal(result.quality, quality);
				assert.equal(result.resolution, undefined);
			}
			for (const size of ["1024x640", "3840x2160", "2160x3840", "auto"]) {
				assert.equal(resolveGenParams(model, size, undefined, "max", undefined, undefined, undefined, "sync").size, size);
			}
		});
		it(`${model}: normalizes inherited ratio defaults after switching from APIMart`, () => {
			const result = resolveGenParams(model, "16:9", "2k", "high", undefined, undefined, undefined, "sync");
			assert.equal(result.size, "auto");
			assert.equal(result.resolution, undefined);
			assert.equal(result.quality, "high");
			assert.deepEqual(result.adjustments[0], { parameter: "size", requested: "16:9", resolved: "auto" });
		});
		it(`${model}: rejects invalid custom dimensions rather than silently downgrading`, () => {
			for (const size of ["16:9", "1025x1024", "512x512", "3840x3840", "4096x1024", "3072x512", "0x1024", "banana"]) {
				assert.throws(() => resolveGenParams(model, undefined, undefined, undefined, size, undefined, undefined, "sync"), /OpenAI Images size/);
			}
		});
	}

	it("does not forward new quality tiers to older known models", () => {
		assert.equal(resolveGenParams("gpt-image-2-vip", undefined, undefined, "max", undefined, undefined, undefined, "sync").quality, undefined);
	});
	it("resolves APIMart gpt-image-2 valid params", () => {
		const res = resolveGenParams("gpt-image-2", "16:9", "2k", undefined, undefined, undefined, undefined, "async-task");
		assert.equal(res.size, "16:9");
		assert.equal(res.resolution, "2k");
		assert.equal(res.adjustments.length, 0);
	});

	it("falls back to default ratio/resolution when invalid for gpt-image-2", () => {
		const res = resolveGenParams("gpt-image-2", "99:99", "8k", undefined, undefined, undefined, undefined, "async-task");
		assert.equal(res.size, "auto"); // first ratio
		assert.equal(res.resolution, "1k"); // first resolution
		assert.equal(res.adjustments.length, 2);
	});

	it("supports laozhang gpt-image-2-vip sync pixel sizes", () => {
		const res = resolveGenParams("gpt-image-2-vip", "2048x2048", undefined, "high", undefined, undefined, undefined, "sync");
		assert.equal(res.size, "2048x2048");
		assert.equal(res.quality, "high");
		assert.equal(res.resolution, undefined);
		assert.equal(res.adjustments.length, 0);
	});
});

describe("APIMart GPT Image 2.5 protocol", () => {
	it("selects the provider's asynchronous protocol instead of the model's native sync default", () => {
		for (const genModelId of ["gpt-image-2.5-flare", "gpt-image-2.5-sunburst"]) {
			const config = resolveEffectiveConfig([{ type: "custom", customType: "image-generation-config", data: {
				genProvider: "apimart", genModelId, genBackend: "sync",
			} }], agentDir);
			assert.equal(config.genBackend, "async-task");
			assert.ok(generationCapabilities("async-task", genModelId)?.ratios?.includes("3:4"));
			const params = resolveGenParams(genModelId, "3:4", "2k", "max", undefined, undefined, undefined, "async-task");
			assert.equal(params.size, "3:4");
			assert.equal(params.resolution, "2k");
			assert.equal(params.quality, "max");
		}
	});

	it("reports a stage when a local stack overflow occurs during reference upload", async (t) => {
		const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2.5-flare",
			outputDir: agentDir, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };
		t.mock.method(globalThis, "fetch", async () => { throw new RangeError("Maximum call stack size exceeded"); });
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", imageUrls: ["data:image/png;base64,iVBORw0KGgo="] }),
			/APIMart reference upload failed.*RangeError: Maximum call stack size exceeded/);
	});

	it("does not submit a paid task when reference upload fails or omits its URL", async (t) => {
		const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2.5-flare",
			outputDir: agentDir, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };
		const png = "data:image/png;base64,iVBORw0KGgo=";
		let calls = 0;
		t.mock.method(globalThis, "fetch", async (url) => {
			assert.equal(String(url), "https://fixture.invalid/v1/uploads/images"); calls++;
			return calls === 1 ? Response.json({ error: "fixture upload failure" }, { status: 400 }) : Response.json({});
		});
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", imageUrls: [png] }), /upload failed/i);
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", imageUrls: [png] }), /valid.*URL/i);
		assert.equal(calls, 2);
	});

	it("validates reference count and upload formats before network access", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
		const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2.5-flare",
			outputDir: agentDir, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", imageUrls: Array(17).fill("https://fixture.invalid/ref.png") }), /16 reference/);
		await assert.rejects(generateWithAsyncTask({ ...config, genModelId: "gpt-image-2" }, { prompt: "fixture", imageUrls: Array(16).fill("https://fixture.invalid/ref.png") }), /15 reference/);
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", imageUrls: ["data:text/plain;base64,c2VjcmV0"] }), /reference.*format/i);
		assert.equal(fetch.mock.callCount(), 0);
	});
});

describe("reference preparation", () => {
	it("prepares a large local JPEG before converting it to base64", async () => {
		const file = join(agentDir, "large-local-reference.jpg");
		const source = await sharp({
			create: { width: 3456, height: 4608, channels: 3, background: { r: 24, g: 36, b: 48 } },
		}).jpeg().toBuffer();
		await writeFile(file, source);
		const uri = await localImageToDataUri(file, agentDir);
		const bytes = Buffer.from(uri.split(",")[1]!, "base64");
		const metadata = await sharp(bytes).metadata();
		assert.ok(Math.max(metadata.width!, metadata.height!) <= 2048);
		assert.ok(bytes.length <= REFERENCE_MAX_BYTES);
	});

	it("rejects an unsupported model version before preprocessing a large reference", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
		const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2",
			outputDir: agentDir, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };
		const oversizedJpeg = Buffer.alloc(REFERENCE_MAX_BYTES + 1).toString("base64");
		await assert.rejects(
			generateWithAsyncTask(config, { prompt: "fixture", version: "flare", imageUrls: [`data:image/jpeg;base64,${oversizedJpeg}`] }),
			/Unsupported image model version/,
		);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("fails closed when an oversized reference cannot be preprocessed", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
		const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2",
			outputDir: agentDir, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };
		const invalidOversizedJpeg = Buffer.alloc(REFERENCE_MAX_BYTES + 1).toString("base64");
		await assert.rejects(
			generateWithAsyncTask(config, { prompt: "fixture", imageUrls: [`data:image/jpeg;base64,${invalidOversizedJpeg}`] }),
			/Reference image preprocessing failed/,
		);
		assert.equal(fetch.mock.callCount(), 0);
	});

	it("scales oversized references and makes the second preparation a no-op", async () => {
		const originalBytes = await sharp({
			create: { width: 3456, height: 4608, channels: 3, background: { r: 24, g: 36, b: 48 } },
		}).jpeg().toBuffer();
		const original = `data:image/jpeg;base64,${originalBytes.toString("base64")}`;
		const prepared = await prepareReferenceForUpload(original);
		assert.notEqual(prepared, original);
		const preparedBytes = Buffer.from(prepared.split(",")[1]!, "base64");
		const metadata = await sharp(preparedBytes).metadata();
		assert.ok(Math.max(metadata.width!, metadata.height!) <= 2048);
		assert.ok(preparedBytes.length <= 2 * 1024 * 1024);
		assert.ok(Math.abs(metadata.width! / metadata.height! - 3456 / 4608) < 0.01);
		assert.equal(await prepareReferenceForUpload(prepared), prepared);
	});

	it("applies EXIF orientation while preparing a reference", async () => {
		const rotated = await sharp({
			create: { width: 1200, height: 1600, channels: 3, background: { r: 5, g: 5, b: 5 } },
		}).withMetadata({ orientation: 6 }).jpeg().toBuffer();
		const prepared = await prepareReferenceForUpload(`data:image/jpeg;base64,${rotated.toString("base64")}`);
		const metadata = await sharp(Buffer.from(prepared.split(",")[1]!, "base64")).metadata();
		assert.equal(metadata.orientation ?? 1, 1);
		assert.equal(metadata.width, 1600);
		assert.equal(metadata.height, 1200);
	});

	it("normalizes before APIMart upload instead of sending the original phone photo", async (t) => {
		const originalBytes = await sharp({
			create: { width: 3456, height: 4608, channels: 3, background: { r: 90, g: 70, b: 50 } },
		}).jpeg().toBuffer();
		const reference = `data:image/jpeg;base64,${originalBytes.toString("base64")}`;
		let uploaded: Uint8Array | undefined;
		t.mock.method(globalThis, "fetch", async (url, init) => {
			if (String(url).endsWith("/uploads/images")) {
				const file = (init!.body as FormData).get("file") as Blob;
				uploaded = new Uint8Array(await file.arrayBuffer());
				return Response.json({ url: "https://fixture.invalid/uploaded.jpg" });
			}
			if (String(url).endsWith("/images/generations")) return Response.json({ data: [{ task_id: "fixture-task" }] });
			if (String(url).includes("/tasks/")) return Response.json({ data: { status: "processing" } });
			throw new Error(`unexpected URL: ${String(url)}`);
		});
		const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2",
			outputDir: agentDir, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };
		await assert.rejects(generateWithAsyncTask(config, { prompt: "fixture", imageUrls: [reference], waitMs: 0 }), GenerationPendingError);
		assert.ok(uploaded);
		assert.ok(uploaded!.length <= 2 * 1024 * 1024);
		const metadata = await sharp(uploaded!).metadata();
		assert.ok(Math.max(metadata.width!, metadata.height!) <= 2048);
	});
});

describe("resolveEffectiveConfig", () => {
	for (const [name, local, shared, session, expected] of [
		["local on fallback", "on", undefined, undefined, "on"],
		["local off fallback", "off", undefined, undefined, "off"],
		["shared on without local flag", undefined, "on", undefined, "on"],
		["shared off overrides local on", "on", "off", undefined, "off"],
		["shared on overrides local off", "off", "on", undefined, "on"],
		["invalid shared flag stays off", "on", null, undefined, "off"],
		["session on overrides shared off", "off", "off", "on", "on"],
		["session off overrides shared on", "on", "on", "off", "off"],
	] as const) {
		it(`switch precedence: ${name}`, async (t) => {
			const localPath = join(agentDir, "multimodal-proxy.json");
			const sharedPath = join(agentDir, "multimodal-proxy.shared.json");
			t.after(async () => {
				await Promise.all([localPath, sharedPath].map((path) => rm(path, { force: true })));
			});
			await writeFile(localPath, JSON.stringify({ genEnabled: local }));
			await writeFile(sharedPath, JSON.stringify({ genEnabled: shared }));
			for (const customType of ["vision-proxy-config", "image-generation-config", "image-gen-config"]) {
				const entries = [{ type: "custom", customType, data: { genEnabled: session } }];
				assert.equal(resolveEffectiveConfig(entries, agentDir).genEnabled, expected, customType);
			}
			if (session === undefined) {
				assert.equal(resolveEffectiveConfig([], agentDir).genEnabled, expected, "fresh session");
			}
		});
	}

	it("keeps the local fallback when the shared file is malformed", async (t) => {
		const localPath = join(agentDir, "multimodal-proxy.json");
		const sharedPath = join(agentDir, "multimodal-proxy.shared.json");
		t.after(async () => {
			await Promise.all([localPath, sharedPath].map((path) => rm(path, { force: true })));
		});
		await writeFile(localPath, JSON.stringify({ genEnabled: "on" }));
		await writeFile(sharedPath, "{invalid json");
		assert.equal(resolveEffectiveConfig([], agentDir).genEnabled, "on");
	});

	it("respects session custom entry with legacy vision-proxy-config type", () => {
		const entries = [
			{
				type: "custom",
				customType: "vision-proxy-config",
				data: {
					genEnabled: "on",
					genProvider: "apimart",
					genModelId: "gpt-image-2",
					genSize: "16:9",
					genResolution: "2k",
				},
			},
		];
		const config = resolveEffectiveConfig(entries, "/tmp");
		assert.equal(config.genEnabled, "on");
		assert.equal(config.genProvider, "apimart");
		assert.equal(config.genModelId, "gpt-image-2");
		assert.equal(config.genSize, "16:9");
		assert.equal(config.genResolution, "2k");
	});

	it("respects session custom entry with new image-generation-config type", () => {
		const entries = [
			{
				type: "custom",
				customType: "image-generation-config",
				data: {
					genEnabled: "on",
					genProvider: "laozhang",
					genModelId: "gpt-image-2-vip",
				},
			},
		];
		const config = resolveEffectiveConfig(entries, "/tmp");
		assert.equal(config.genEnabled, "on");
		assert.equal(config.genProvider, "laozhang");
		assert.equal(config.genModelId, "gpt-image-2-vip");
		assert.equal(config.genBackend, "sync");
	});

	it("derives sync backend for GPT Image 2.5 and preserves max quality", () => {
		const config = resolveEffectiveConfig([{ type: "custom", customType: "vision-proxy-config", data: {
			genProvider: "openai", genModelId: "gpt-image-2.5-flare", genQuality: "max",
		} }], agentDir);
		assert.equal(config.genBackend, "sync");
		assert.equal(config.genQuality, "max");
	});

	it("uses a provider chat-completions backend over a legacy session registry value", async (t) => {
		const configPath = join(agentDir, "image-generation.json");
		await writeFile(configPath, JSON.stringify({ providers: {
			cpa: { baseUrl: "https://fixture.invalid/v1", backend: "chat-completions", models: ["gemini-3.1-flash-image"] },
		} }));
		t.after(() => rm(configPath, { force: true }));
		const config = resolveEffectiveConfig([{ type: "custom", customType: "image-generation-config", data: {
			genProvider: "cpa", genModelId: "gemini-3.1-flash-image", genBackend: "registry",
		} }], agentDir);
		assert.equal(config.genBackend, "chat-completions");
		assert.ok(generationCapabilities("chat-completions", "gemini-3.1-flash-image"));
		assert.equal(generationCapabilities("chat-completions", "gpt-image-2.5-flare"), undefined);
	});

	it("defaults genEnabled to off when missing", () => {
		const config = resolveEffectiveConfig([], "/tmp");
		assert.equal(config.genEnabled, "off");
	});
});

describe("resolveGenerationReferences", () => {
	const img1 = { data: "abc", mimeType: "image/png" };
	const img2 = { data: "def", mimeType: "image/jpeg" };

	it("returns empty when mode is none", () => {
		const res = resolveGenerationReferences("generate", "none", undefined, [img1], []);
		assert.equal(res.images.length, 0);
		assert.equal(res.source, "none");
	});

	it("selects all current turn images for edit or all_current", () => {
		const res = resolveGenerationReferences("edit", "all_current", undefined, [img1, img2], []);
		assert.equal(res.images.length, 2);
		assert.equal(res.source, "current_turn");
	});

	it("selects specific index for selected_current", () => {
		const res = resolveGenerationReferences("generate", "selected_current", [1], [img1, img2], []);
		assert.equal(res.images.length, 1);
		assert.equal(res.images[0].image.data, "def");
		assert.equal(res.source, "current_turn");
	});
});

describe("GPT Image 2.5/2.6 sync requests", () => {
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]) {
		for (const edit of [false, true]) {
			it(`${model}: ${edit ? "multipart edit" : "JSON generation"} sends supported fields and saves base64 output`, async (t) => {
				const outputDir = await mkdtemp(join(tmpdir(), "pi-image-gen-output-"));
				t.after(() => rm(outputDir, { recursive: true, force: true }));
				t.mock.method(globalThis, "fetch", async (url, init) => {
					assert.equal(String(url), `https://api.openai.com/v1/images/${edit ? "edits" : "generations"}`);
					if (edit) {
						const form = init!.body as FormData;
						assert.equal(form.get("model"), model);
						assert.equal(form.get("quality"), "max");
						assert.equal(form.get("size"), "1536x864");
						assert.equal(form.get("background"), "transparent");
						assert.equal(form.get("output_format"), "webp");
						assert.equal(form.get("output_compression"), "0");
						assert.equal(form.getAll("image[]").length, 2);
						assert.equal(form.has("response_format"), false);
					} else {
						const body = JSON.parse(init!.body as string);
						assert.equal(body.model, model);
						assert.equal(body.quality, "max");
						assert.equal(body.size, "1536x864");
						assert.equal(body.background, "transparent");
						assert.equal(body.output_format, "webp");
						assert.equal(body.output_compression, 0);
						assert.equal(body.response_format, undefined);
					}
					return Response.json({ data: [{ b64_json: png.toString("base64") }] });
				});
				const files = await generateWithSync({
					genEnabled: "on", genProvider: "openai", genModelId: model, outputDir,
					providers: { openai: { baseUrl: "https://api.openai.com/v1" } },
				}, {
					prompt: "test", quality: "max", size: "1536x864", background: "transparent",
					output_format: "webp", output_compression: 0,
					...(edit ? { imageUrls: [1, 2].map(() => `data:image/png;base64,${png.toString("base64")}`) } : {}),
				});
				assert.equal(files.length, 1);
				assert.deepEqual(await readFile(files[0]), png);
			});
		}
	}
	it("does not let usage-ledger errors mask a successful image response", async (t) => {
		const outputDir = await mkdtemp(join(tmpdir(), "pi-usage-ledger-error-"));
		t.after(() => rm(outputDir, { recursive: true, force: true }));
		t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ b64_json: png.toString("base64") }] }));
		const files = await generateWithSync({ genEnabled: "on", genProvider: "fixture", genModelId: "gpt-image-2.5-flare",
			outputDir, providers: { fixture: { baseUrl: "https://fixture.invalid/v1" } } },
			{ prompt: "ledger failure must not hide image", onUsage: () => { throw new RangeError("Maximum call stack size exceeded"); } });
		assert.equal(files.length, 1);
		assert.deepEqual(await readFile(files[0]), png);
	});

	for (const edit of [false, true]) {
		for (const output_format of [undefined, "png"] as const) {
			it(`omits PNG-only compression (${edit ? "edit" : "generation"}, format=${output_format ?? "default"})`, async (t) => {
				const outputDir = await mkdtemp(join(tmpdir(), "pi-png-compression-"));
				t.after(() => rm(outputDir, { recursive: true, force: true }));
				const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
					if (edit) {
						const form = init!.body as FormData;
						assert.equal(form.has("output_compression"), false);
						assert.equal(form.get("output_format"), output_format ?? null);
					} else {
						const body = JSON.parse(init!.body as string);
						assert.equal(Object.hasOwn(body, "output_compression"), false);
						assert.equal(body.output_format, output_format);
					}
					return Response.json({ data: [{ b64_json: png.toString("base64") }] });
				});
				for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]) {
					for (const output_compression of [0, 90]) {
						const files = await generateWithSync({
							genEnabled: "on", genProvider: "fixture", genModelId: model, outputDir,
							providers: { fixture: { baseUrl: "https://fixture.invalid/v1" } },
						}, { prompt: "PNG compression regression", output_format, output_compression,
							...(edit ? { imageUrls: [`data:image/png;base64,${png.toString("base64")}`] } : {}),
						});
						assert.equal(files.length, 1);
					}
				}
				assert.equal(fetch.mock.callCount(), 8);
			});
		}
	}
	it("omits harmless default output controls on older sync backends instead of blocking generation", async (t) => {
		const outputDir = await mkdtemp(join(tmpdir(), "pi-legacy-output-"));
		t.after(() => rm(outputDir, { recursive: true, force: true }));
		const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
			const body = JSON.parse(init!.body as string);
			assert.equal(body.model, "gpt-image-2-vip");
			for (const field of ["background", "output_format", "output_compression"]) assert.equal(Object.hasOwn(body, field), false);
			return Response.json({ data: [{ b64_json: png.toString("base64") }] });
		});
		for (const background of [undefined, "auto", "opaque"] as const) {
			for (const output_format of [undefined, "png"] as const) {
				for (const output_compression of [0, 90]) {
					const files = await generateWithSync({ genEnabled: "on", genProvider: "fixture", genModelId: "gpt-image-2-vip",
						outputDir, providers: { fixture: { baseUrl: "https://fixture.invalid/v1" } },
					}, { prompt: "legacy default output", background, output_format, output_compression });
					assert.equal(files.length, 1);
				}
			}
		}
		assert.equal(fetch.mock.callCount(), 12);
	});

	it("rejects incompatible output options before calling the provider", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not fetch"); });
		const config = { genEnabled: "on" as const, genProvider: "openai", genModelId: "gpt-image-2.5-flare",
			outputDir: agentDir, providers: { openai: { baseUrl: "https://api.openai.com/v1" } } };
		await assert.rejects(generateWithSync(config, { prompt: "test", background: "transparent", output_format: "jpeg" }), /Transparent/);
		for (const output_compression of [-1, 101, 1.5]) {
			for (const output_format of [undefined, "png", "jpeg", "webp"] as const) {
				await assert.rejects(generateWithSync(config, { prompt: "test", output_format, output_compression }), /output_compression/);
			}
		}
		const legacy = { ...config, genModelId: "gpt-image-2-vip" };
		await assert.rejects(generateWithSync(legacy, { prompt: "test", background: "transparent" }), /Output options|does not expose/);
		for (const output_format of ["jpeg", "webp"] as const) {
			await assert.rejects(generateWithSync(legacy, { prompt: "test", output_format }), /Output options|does not expose/);
		}
		for (const output_compression of [-1, 101, 1.5]) {
			await assert.rejects(generateWithSync(legacy, { prompt: "test", background: "opaque", output_format: "png", output_compression }), /output_compression/);
		}
		assert.equal(fetch.mock.callCount(), 0);
	});
});

describe("CPA chat-completions image requests", () => {
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	for (const edit of [false, true]) {
		it(`${edit ? "sends reference images for editing" : "sends a text prompt"} and saves CPA message.images`, async (t) => {
			const outputDir = await mkdtemp(join(tmpdir(), "pi-cpa-chat-image-"));
			t.after(() => rm(outputDir, { recursive: true, force: true }));
			const reference = `data:image/png;base64,${png.toString("base64")}`;
			t.mock.method(globalThis, "fetch", async (url, init) => {
				assert.equal(String(url), "https://fixture.invalid/v1/chat/completions");
				assert.equal((init?.headers as Record<string, string>).authorization, "Bearer fixture-key");
				const body = JSON.parse(init?.body as string);
				assert.equal(body.model, "gemini-3.1-flash-image");
				assert.equal(body.messages[0].role, "user");
				if (edit) {
					assert.equal(body.messages[0].content[0].text, "edit this image");
					assert.equal(body.messages[0].content[1].image_url.url, reference);
				} else {
					assert.equal(body.messages[0].content, "make an image");
				}
				return Response.json({ choices: [{ message: { content: null, images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] } }] });
			});
			const files = await generateWithChatCompletions({ genEnabled: "on", genProvider: "cpa", genModelId: "gemini-3.1-flash-image", outputDir,
				providers: { cpa: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key", backend: "chat-completions" } } },
				{ prompt: edit ? "edit this image" : "make an image", ...(edit ? { imageUrls: [reference] } : {}) });
			assert.equal(files.length, 1);
			assert.deepEqual(await readFile(files[0]), png);
		});
	}

	it("maps supported size and resolution to CPA image_config", async (t) => {
		const outputDir = await mkdtemp(join(tmpdir(), "pi-cpa-chat-options-"));
		t.after(() => rm(outputDir, { recursive: true, force: true }));
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const params: any[] = [];
		t.mock.method(globalThis, "fetch", async (_url, init) => {
			const body = JSON.parse(init?.body as string);
			assert.equal(body.model, "gemini-3.1-flash-image");
			assert.equal(body.messages[0].content, "make an image");
			assert.deepEqual(body.image_config, { aspect_ratio: "16:9", image_size: "4K" });
			assert.equal(Object.hasOwn(body, "size"), false);
			assert.equal(Object.hasOwn(body, "resolution"), false);
			assert.equal(Object.hasOwn(body, "quality"), false);
			return Response.json({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] } }] });
		});
		const files = await generateWithChatCompletions({
			genEnabled: "on", genProvider: "cpa", genModelId: "gemini-3.1-flash-image",
			genSize: "16:9", genResolution: "4K", genQuality: "max", outputDir,
			providers: { cpa: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key", backend: "chat-completions" } },
		}, { prompt: "make an image", size: "1:1", resolution: "2K", quality: "high", onParams: (value) => params.push(value) });
		assert.equal(files.length, 1);
		assert.equal(params.length, 1);
		assert.equal(params[0].size, "16:9");
		assert.equal(params[0].resolution, "4K");
		assert.equal(params[0].quality, undefined);
	});
});

describe("image usage persistence", () => {
	const rawUsage = { input_tokens: 100, output_tokens: 1000, total_tokens: 1100,
		input_tokens_details: { text_tokens: 60, image_tokens: 40 } };
	it("validates text/image subsets instead of estimating absent usage", () => {
		assert.deepEqual(normalizeImageGenerationUsage(rawUsage), {
			input: 100, output: 1000, totalTokens: 1100, inputImage: 40, outputImage: 1000, usageAvailable: true,
		});
		for (const usage of [undefined, {}, { ...rawUsage, total_tokens: 1099 },
			{ ...rawUsage, input_tokens_details: { text_tokens: 60, image_tokens: -1 } },
			{ ...rawUsage, output_tokens: 1.5 }]) {
			assert.equal(normalizeImageGenerationUsage(usage).usageAvailable, false);
		}
	});
	for (const withUsage of [true, false]) {
		it(`persists one auditable record before image postprocessing fails (usage=${withUsage})`, async (t) => {
			const entries: any[] = [];
			const appendEntry = (type: string, data: unknown) => entries.push({ type, data });
			const config = { genEnabled: "on" as const, genProvider: "openai", genModelId: "gpt-image-2.5-flare",
				outputDir: agentDir, providers: { openai: { baseUrl: "https://api.openai.com/v1" } } };
			t.mock.method(globalThis, "fetch", async () => Response.json({ data: [], ...(withUsage ? { usage: rawUsage } : {}) }));
			await assert.rejects(generateWithSync(config, { prompt: "test", onUsage: (usage) => recordGenerationUsage(appendEntry, config, usage) }), /No image data/);
			assert.equal(entries.length, 1);
			assert.equal(entries[0].type, "image-generation-usage");
			assert.equal(entries[0].data.provider, "openai");
			assert.equal(entries[0].data.model, "gpt-image-2.5-flare");
			assert.equal(entries[0].data.usage.usageAvailable, withUsage);
			assert.match(entries[0].data.usageEvent.id, /^image-generation:/);
			assert.equal(entries[0].data.usageEvent.relation, "origin");
		});
	}
	it("does not fabricate a billed usage record from an HTTP error", async (t) => {
		let calls = 0;
		t.mock.method(globalThis, "fetch", async () => Response.json({ error: "rejected" }, { status: 400 }));
		await assert.rejects(generateWithSync({ genEnabled: "on", genProvider: "openai", genModelId: "gpt-image-2.5-flare",
			outputDir: agentDir, providers: { openai: { baseUrl: "https://api.openai.com/v1" } } },
		{ prompt: "test", onUsage: () => { calls++; } }), /Generation failed/);
		assert.equal(calls, 0);
	});
});

describe("mime & extension helpers", () => {
	it("maps extensions and mimes correctly", () => {
		assert.equal(extForMime("image/jpeg"), ".jpg");
		assert.equal(extForMime("image/png"), ".png");
		assert.equal(mimeForExt(".jpg"), "image/jpeg");
		assert.equal(mimeForExt(".png"), "image/png");
	});

	it("sniffs png signatures", () => {
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		assert.equal(sniffImageExt(png), ".png");
		const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
		assert.equal(sniffImageExt(jpg), ".jpg");
	});
});
