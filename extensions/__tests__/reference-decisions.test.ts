import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	REFERENCE_MAX_BYTES, ReferenceDecisionRequired, generateWithAsyncTask, generateWithSync,
	generationRequestParams, generationTaskStore, localImageToDataUri, prepareReferenceForUpload, recoverGenerationTask,
	type GenerationTask, type ReferenceDecisionRequest, type ReferenceWarning,
} from "../../core.ts";
import { generationTaskId } from "../../tasks.ts";

const sharp = createRequire(join(homedir(), ".pi/agent/npm/package.json"))("sharp");
const root = await mkdtemp(join(tmpdir(), "pi-reference-decisions-"));
after(() => rm(root, { recursive: true, force: true }));
const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#679abd" } }).png().toBuffer();
const noise = await sharp(randomBytes(1024 * 1024 * 4), { raw: { width: 1024, height: 1024, channels: 4 } }).png().toBuffer();
assert.ok(noise.length > REFERENCE_MAX_BYTES);
const photo = join(root, "large.png"); await writeFile(photo, noise);
const invalid = join(root, "small-invalid.jpg"); await writeFile(invalid, Buffer.from([0xff, 0xd8, 0xff, 0]));
const gif = join(root, "large.gif"); const gifBytes = Buffer.alloc(REFERENCE_MAX_BYTES + 8); gifBytes.write("GIF89a"); await writeFile(gif, gifBytes);
const bmp = join(root, "unsupported.bmp"); await writeFile(bmp, Buffer.from("BM"));
const owner = { project: await realpath(root), sessionId: "reference-tests" };
let sequence = 0;
function config(model = "gpt-image-2") {
	return { genEnabled: "on" as const, genProvider: "fixture", genModelId: model, genBackend: "async-task" as const,
		outputDir: join(root, "output"), taskDir: join(root, "tasks"), providers: { fixture: { baseUrl: "https://fixture.invalid/v1" } } };
}
function opts(extra: Record<string, unknown> = {}) {
	return { prompt: "reference fixture", owner, requestKey: `reference-${++sequence}`, waitMs: 0, ...extra };
}
function provider(t: any) {
	const uploads: Buffer[] = []; const bodies: any[] = []; let queries = 0;
	t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
		const url = String(input);
		if (url.endsWith("/uploads/images")) {
			uploads.push(Buffer.from(await (init.body as FormData).get("file").arrayBuffer()));
			return Response.json({ url: `https://fixture.invalid/reference-${uploads.length}` });
		}
		if (url.endsWith("/images/generations")) { bodies.push(JSON.parse(init.body)); return Response.json({ data: [{ task_id: "fixture-task" }] }); }
		if (url.includes("/tasks/")) { queries++; return Response.json({ data: { id: "fixture-task", status: "completed", result: { images: [{ url: ["https://fixture.invalid/result.png"] }] } } }); }
		return new Response(image, { headers: { "content-type": "image/png" } });
	});
	return { uploads, bodies, get queries() { return queries; } };
}
const largeInput = { index: 0, path: photo, cwd: root };

describe("reference size decisions", () => {
	it("asks before base64 encoding a large local prepared reference and cancels without network", async (t) => {
		const p = provider(t); let asked = 0;
		const original = Buffer.prototype.toString;
		t.mock.method(Buffer.prototype, "toString", function (this: Buffer, encoding?: BufferEncoding, ...args: any[]) {
			if (encoding === "base64" && this.length > REFERENCE_MAX_BYTES) throw new Error("large base64 was constructed before decision");
			return original.call(this, encoding, ...args);
		});
		await assert.rejects(generateWithAsyncTask(config(), opts({ referenceInputs: [largeInput], onReferenceDecision: async (request: ReferenceDecisionRequest) => {
			asked++; assert.equal(request.images[0].index, 0); assert.ok(request.images[0].bytes > REFERENCE_MAX_BYTES); return "cancel";
		} })), /cancelled.*no image request/i);
		assert.equal(asked, 1); assert.equal(p.uploads.length, 0); assert.equal(p.bodies.length, 0);
	});

	it("rejects an invalid configured variant before reading a local reference", async (t) => {
		const p = provider(t);
		const c = { ...config("gpt-image-2.5-ext"), genVersion: "invalid" as any };
		await assert.rejects(generateWithAsyncTask(c, opts({ referenceInputs: [{ index: 0, path: join(root, "missing.png"), cwd: root }] })), /Unsupported image model version/);
		assert.equal(p.uploads.length + p.bodies.length, 0);
	});

	it("requires an explicit decision without UI or callback", async (t) => {
		const p = provider(t);
		await assert.rejects(generateWithAsyncTask(config(), opts({ referenceInputs: [largeInput] })), (error: any) => {
			assert.ok(error instanceof ReferenceDecisionRequired); assert.equal(error.request.images[0].index, 0); return true;
		});
		assert.equal(p.uploads.length + p.bodies.length, 0);
	});

	it("shrinks transparent references, then replays the same task without another decision or POST", async (t) => {
		const p = provider(t); let decisions = 0; let task!: GenerationTask;
		const options = opts({ referenceInputs: [largeInput], onReferenceDecision: async () => { decisions++; return "shrink"; }, onTask: (value: GenerationTask) => { task = value; } });
		const first = await generateWithAsyncTask(config(), options);
		const second = await generateWithAsyncTask(config(), options);
		assert.deepEqual(first, second); assert.equal(decisions, 1); assert.equal(p.uploads.length, 1); assert.equal(p.bodies.length, 1);
		assert.ok(p.uploads[0].length <= REFERENCE_MAX_BYTES);
		const metadata = await sharp(p.uploads[0]).metadata(); assert.equal(metadata.hasAlpha, true);
		assert.equal(task.fingerprintVersion, 2); assert.equal(task.referenceDecision, "shrink");
	});

	it("directs a replay with a missing source to original-task recovery without a second POST", async (t) => {
		const p = provider(t); const c = config(); const path = join(root, "deleted-reference.png"); await writeFile(path, noise);
		let task!: GenerationTask;
		const options = opts({ referenceInputs: [{ index: 0, path, cwd: root }], onReferenceDecision: async () => "shrink", onTask: (value: GenerationTask) => { task = value; } });
		await generateWithAsyncTask(c, options); await rm(path);
		await assert.rejects(generateWithAsyncTask(c, options), /cannot be verified.*generation_task/i);
		assert.equal((await recoverGenerationTask(c, task.id, { owner })).state, "saved");
		assert.equal(p.uploads.length, 1); assert.equal(p.bodies.length, 1);
	});

	it("keeps an oversized reference only after a decision and within backend limits", async (t) => {
		const p = provider(t);
		await generateWithAsyncTask(config(), opts({ referenceInputs: [largeInput], onReferenceDecision: async () => "keep" }));
		const expected = await sharp(noise).png({ compressionLevel: 9 }).toBuffer();
		assert.deepEqual(p.uploads[0], expected); assert.ok(p.uploads[0].length > REFERENCE_MAX_BYTES); assert.equal(p.bodies.length, 1);
	});

	it("does not offer destructive resizing for an oversized GIF and retains its bytes", async (t) => {
		const p = provider(t); let seen!: ReferenceDecisionRequest;
		await generateWithAsyncTask(config(), opts({ referenceInputs: [{ index: 3, path: gif, cwd: root }], onReferenceDecision: async (request: ReferenceDecisionRequest) => {
			seen = request; return "keep";
		} }));
		assert.equal(seen.canShrink, false); assert.equal(seen.canKeep, true); assert.equal(seen.images[0].index, 3);
		assert.deepEqual(p.uploads[0], gifBytes); assert.equal(p.bodies.length, 1);
	});

	it("does not prompt for an exactly 2 MiB GIF", async (t) => {
		const p = provider(t); let decisions = 0;
		const exact = join(root, "exact.gif"); const bytes = Buffer.alloc(REFERENCE_MAX_BYTES); bytes.write("GIF89a"); await writeFile(exact, bytes);
		await generateWithAsyncTask(config(), opts({ referenceInputs: [{ index: 0, path: exact, cwd: root }], onReferenceDecision: async () => { decisions++; return "cancel"; } }));
		assert.equal(decisions, 0); assert.deepEqual(p.uploads[0], bytes); assert.equal(p.bodies.length, 1);
	});

	it("offers shrinking when a small GIF accompanies an oversized PNG", async (t) => {
		const p = provider(t); let request!: ReferenceDecisionRequest;
		const small = join(root, "small.gif"); const bytes = Buffer.from("GIF89a"); await writeFile(small, bytes);
		await generateWithAsyncTask(config(), opts({ referenceInputs: [{ index: 2, path: small, cwd: root }, largeInput],
			onReferenceDecision: async (value: ReferenceDecisionRequest) => { request = value; return "shrink"; } }));
		assert.equal(request.canShrink, true); assert.deepEqual(p.uploads[0], bytes); assert.ok(p.uploads[1].length <= REFERENCE_MAX_BYTES);
	});

	it("checks all local formats before prompting or uploading any reference", async (t) => {
		const p = provider(t); let decisions = 0;
		await assert.rejects(generateWithAsyncTask(config(), opts({ referenceInputs: [largeInput, { index: 1, path: bmp, cwd: root }],
			onReferenceDecision: async () => { decisions++; return "keep"; } })), /reference upload format/i);
		assert.equal(decisions + p.uploads.length + p.bodies.length, 0);
	});

	it("preserves a small-image warning if a later decision is cancelled", async (t) => {
		const p = provider(t); const warnings: ReferenceWarning[] = [];
		await assert.rejects(generateWithAsyncTask(config(), opts({ referenceInputs: [{ index: 2, path: invalid, cwd: root }, largeInput],
			onReferenceWarning: (value: ReferenceWarning) => warnings.push(value), onReferenceDecision: async () => "cancel" })), /cancelled/i);
		assert.deepEqual(warnings, [{ index: 2, bytes: 4, code: "unverified" }]); assert.equal(p.uploads.length + p.bodies.length, 0);
	});

	it("cancels an uncooperative decision callback and ignores its late response", async (t) => {
		const p = provider(t); const controller = new AbortController();
		let ready!: () => void, reply!: (value: "keep") => void;
		const started = new Promise<void>((resolve) => { ready = resolve; });
		const pending = generateWithAsyncTask(config(), opts({ referenceInputs: [largeInput], onReferenceDecision: async () => {
			ready(); return new Promise<"keep">((resolve) => { reply = resolve; });
		} }), controller.signal);
		await started; controller.abort();
		await assert.rejects(pending, /cancelled|unavailable/i); reply("keep"); await Promise.resolve();
		assert.equal(p.uploads.length + p.bodies.length, 0);
	});

	it("returns busy for concurrent use of the same request key while a decision is pending", async (t) => {
		const p = provider(t); let ready!: () => void, reply!: (value: "cancel") => void;
		const started = new Promise<void>((resolve) => { ready = resolve; });
		const options = opts({ referenceInputs: [largeInput], onReferenceDecision: async () => {
			ready(); return new Promise<"cancel">((resolve) => { reply = resolve; });
		} });
		const first = generateWithAsyncTask(config(), options); await started;
		await assert.rejects(generateWithAsyncTask(config(), options), /busy/i);
		reply("cancel"); await assert.rejects(first, /cancelled/i);
		assert.equal(p.uploads.length + p.bodies.length, 0);
	});

	it("does not submit when another process creates a different task during confirmation", async (t) => {
		const p = provider(t); const c = config();
		const options = opts({ referenceInputs: [largeInput] });
		await assert.rejects(generateWithAsyncTask(c, { ...options, onReferenceDecision: async () => {
			const now = Date.now();
			const task: GenerationTask = { version: 1, id: generationTaskId(options.requestKey), state: "saved", createdAt: now, updatedAt: now,
				provider: c.genProvider, model: c.genModelId, baseUrl: c.providers.fixture.baseUrl, outputDir: c.outputDir,
				filename: "generated-image", count: 1, owner, params: generationRequestParams(c, options), fingerprint: "a".repeat(64),
				fingerprintVersion: 2, referenceDecision: "keep", tasks: [], images: [] };
			await generationTaskStore(c).write(task); return "shrink";
		} }), /different inputs.*generation_task/i);
		assert.equal(p.uploads.length + p.bodies.length, 0);
	});

	it("falls back to a safe host warning if a warning callback fails", async (t) => {
		const p = provider(t); const emitted: any[] = [];
		t.mock.method(process, "emitWarning", (...args: any[]) => { emitted.push(args); });
		await generateWithAsyncTask(config(), opts({ referenceInputs: [{ index: 2, path: invalid, cwd: root }],
			onReferenceWarning: () => { throw new Error("sensitive callback failure"); } }));
		assert.equal(p.bodies.length, 1); assert.equal(emitted.length, 1);
		assert.match(String(emitted[0][0]), /Reference 3.*could not be verified/); assert.doesNotMatch(String(emitted[0][0]), /sensitive|small-invalid/);
	});

	it("honors the decision in synchronous editing without changing its public arguments", async (t) => {
		let posted = 0, uploaded!: Buffer;
		t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
			posted++; uploaded = Buffer.from(await (init.body as FormData).get("image[]").arrayBuffer());
			return Response.json({ data: [{ b64_json: image.toString("base64") }] });
		});
		const c = { ...config("gpt-image-2.5-flare"), genBackend: "sync" as const };
		const files = await generateWithSync(c, { prompt: "sync", referenceInputs: [largeInput], onReferenceDecision: async () => "shrink" });
		assert.equal(files.length, 1); assert.equal(posted, 1); assert.ok(uploaded.length <= REFERENCE_MAX_BYTES);
	});

	it("keeps existing public data-URI helper return types", async () => {
		const local = await localImageToDataUri(photo, root); assert.match(local, /^data:image\/png;base64,/);
		assert.equal(await prepareReferenceForUpload(local), local);
	});
});

describe("versioned request identity", () => {
	it("preserves supported multi-image counts in the provider payload", async (t) => {
		const p = provider(t); const c = config("gpt-image-2.5-flare");
		for (const n of [1, 2, 3, 4]) await generateWithAsyncTask(c, opts({ n }));
		assert.deepEqual(p.bodies.map((body) => body.n ?? 1), [1, 2, 3, 4]);
	});

	it("does not replay a PNG request as a different WebP request", async (t) => {
		const p = provider(t); const c = config("gpt-image-2.5-flare"); const options = opts({ output_format: "png" });
		const first = await generateWithAsyncTask(c, options);
		await assert.rejects(generateWithAsyncTask(c, { ...options, output_format: "webp" }), /different inputs.*generation_task/i);
		assert.equal(first.length, 1); assert.equal(p.bodies.length, 1); assert.equal(p.bodies[0].output_format, "png");
	});

	it("requires recovery for a legacy task whose output options were not recorded", async (t) => {
		const p = provider(t); const c = config(); let task!: GenerationTask;
		const options = opts({ onTask: (value: GenerationTask) => { task = value; } });
		await generateWithAsyncTask(c, options);
		const stored = await generationTaskStore(c).read(task.id); assert.ok(stored);
		delete stored.fingerprintVersion; delete stored.referenceDecision;
		await generationTaskStore(c).write(stored);
		await assert.rejects(generateWithAsyncTask(c, options), /cannot verify.*generation_task/i);
		const recovered = await recoverGenerationTask(c, task.id, { owner });
		assert.equal(recovered.state, "saved"); assert.equal(p.bodies.length, 1);
		assert.deepEqual(await readFile(recovered.images[0].file!), image);
	});
});
