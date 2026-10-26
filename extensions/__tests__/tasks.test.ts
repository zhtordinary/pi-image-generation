import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
	DEFAULT_GENERATION_WAIT_MS, GenerationPendingError, GenerationTaskStore, generateWithAsyncTask,
	generationTaskStore, recoverGenerationTask, importGenerationReceipt, generationUsageRecorder,
	resolveEffectiveConfig, generationRequestParams, projectGenerationConfigPath, type EffectiveGenConfig, type GenerationTask,
} from "../../core.ts";
import { generationTaskId } from "../../tasks.ts";
import { latestGenerationReceipts } from "../../billing.ts";
const root = await mkdtemp(join(tmpdir(), "image-task-regression-"));
after(() => rm(root, { recursive: true, force: true }));
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const owner = { project: root, sessionId: "source-session" };
const config: EffectiveGenConfig = { genEnabled: "on", genProvider: "apimart", genModelId: "gpt-image-2", genBackend: "async-task",
	outputDir: join(root, "images"), taskDir: join(root, "tasks"), providers: { apimart: { baseUrl: "https://api.apimart.ai/v1", apiKey: "fixture-secret-not-persisted" } } };
let sequence = 0;
function options(extra: Record<string, unknown> = {}) { return { prompt: "private prompt should not be persisted", owner, requestKey: "fixture-" + ++sequence, ...extra }; }
function complete(id = "upstream-task", extra: Record<string, unknown> = {}) {
	return Response.json({ data: { id, status: "completed", cost: 0.0085, credits_cost: 0.085, result: { images: [{ url: ["https://images.fixture/result.png"] }] }, ...extra } });
}
function provider(t: any, handler?: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>) {
	let submissions = 0, polls = 0, downloads = 0;
	t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
		const url = new URL(input);
		if (init?.method === "POST") { submissions++; return Response.json({ data: [{ task_id: "upstream-task" }] }); }
		if (url.hostname === "images.fixture") { downloads++; assert.equal(init?.headers, undefined); return handler ? handler(url, init) : new Response(png); }
		polls++; return handler ? handler(url, init) : complete();
	});
	return { get submissions() { return submissions; }, get polls() { return polls; }, get downloads() { return downloads; } };
}
async function pending(t: any, extra: Record<string, unknown> = {}) {
	const p = provider(t, () => Response.json({ data: { id: "upstream-task", status: "processing" } }));
	let task!: GenerationTask;
	const opts = options({ waitMs: 0, onTask: (value: GenerationTask) => { task = value; }, ...extra });
	await assert.rejects(generateWithAsyncTask(config, opts), GenerationPendingError);
	assert.equal(p.submissions, 1); assert.equal(task.state, "pending");
	return { p, task, opts };
}

describe("independent image task lifecycle", () => {
	it("exposes a host-neutral core without importing Pi or Reader", async () => {
		const src = await readFile(new URL("../../core.ts", import.meta.url), "utf8");
		assert.doesNotMatch(src, /from ["'](?:@earendil|.*reader|.*extensions\/)/);
		assert.equal(DEFAULT_GENERATION_WAIT_MS, 300_000);
	});
	it("waits successfully for a simulated 205-second task instead of failing at 180 seconds", async (t) => {
		let now = 1_800_000;
		const start = now;
		t.mock.method(Date, "now", () => now);
		const nativeTimeout = globalThis.setTimeout;
		t.mock.method(globalThis, "setTimeout", (callback: any, delay: number, ...args: any[]) => {
			now += delay; return nativeTimeout(callback, 0, ...args);
		});
		const p = provider(t, (url) => url.hostname === "images.fixture" ? new Response(png)
			: now - start < 205_000 ? Response.json({ data: { id: "upstream-task", status: "processing" } }) : complete());
		const files = await generateWithAsyncTask(config, options());
		assert.equal(files.length, 1); assert.ok(now - start >= 205_000); assert.equal(p.submissions, 1); assert.ok(p.polls > 90);
	});
	it("persists pending state, original ownership and resolved parameter sources without prompts or credentials", async (t) => {
		const { task } = await pending(t);
		const raw = await readFile(join(config.taskDir!, task.id + ".json"), "utf8");
		assert.doesNotMatch(raw, /fixture-secret|private prompt|Bearer|data:image/);
		assert.deepEqual(JSON.parse(raw).owner, owner);
		assert.equal((await stat(join(config.taskDir!, task.id + ".json"))).mode & 0o777, 0o600);
	});
	it("recovers the original task from a new store instance with GET plus download and no second POST", async (t) => {
		const { task } = await pending(t);
		const p = provider(t);
		const recovered = await recoverGenerationTask({ ...config }, task.id, { owner });
		assert.equal(recovered.state, "saved"); assert.equal(p.submissions, 0); assert.equal(p.polls, 1); assert.equal(p.downloads, 1);
		assert.deepEqual(await readFile(recovered.images[0].file!), png);
		const again = await recoverGenerationTask(config, task.id, { owner });
		assert.equal(again.images[0].file, recovered.images[0].file); assert.equal(p.downloads, 1);
	});
	it("retries a failed result download without regenerating or losing confirmed billing", async (t) => {
		const opts = options(); let task!: GenerationTask;
		const p = provider(t, (url) => url.hostname === "images.fixture" ? new Response("unavailable", { status: 503 }) : complete());
		await assert.rejects(generateWithAsyncTask(config, { ...opts, onTask: (value) => { task = value; } }), /download.*503/);
		const saved = await generationTaskStore(config).read(task.id);
		assert.equal(saved?.state, "ready"); assert.equal(saved?.tasks[0].billing.amount, 0.0085);
		const next = provider(t);
		await recoverGenerationTask(config, task.id, { owner });
		assert.equal(next.submissions, 0); assert.equal(next.polls, 0); assert.equal(next.downloads, 1); assert.equal(p.submissions, 1);
	});
	it("replays an admitted request identity without a second paid submission", async (t) => {
		const p = provider(t); const opts = options();
		const first = await generateWithAsyncTask(config, opts);
		const second = await generateWithAsyncTask(config, opts);
		assert.deepEqual(second, first); assert.equal(p.submissions, 1); assert.equal(p.downloads, 1);
		await assert.rejects(generateWithAsyncTask(config, { ...opts, prompt: "changed prompt" }), /different inputs/);
		assert.equal(p.submissions, 1);
	});
	it("retains a lost submission response and refuses blind paid retries", async (t) => {
		let calls = 0; t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("socket closed"); });
		const opts = options();
		await assert.rejects(generateWithAsyncTask(config, opts), /task submission/);
		await assert.rejects(generateWithAsyncTask(config, opts), /unconfirmed submission/);
		assert.equal(calls, 1);
	});
	it("leaves a polling network error recoverable and never treats it as a failed provider task", async (t) => {
		let task!: GenerationTask;
		t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
			if (init?.method === "POST") return Response.json({ task_id: "upstream-task" });
			throw new Error("GET disconnected");
		});
		await assert.rejects(generateWithAsyncTask(config, options({ onTask: (value: GenerationTask) => { task = value; } })), /polling|GET disconnected/);
		assert.equal((await generationTaskStore(config).read(task.id))?.state, "pending");
	});
	it("preserves one receipt identity across a fresh recorder and repeated recovery", async (t) => {
		const events: any[] = [];
		const append = (customType: string, data: any) => events.push({ type: "custom", customType, data });
		const a = generationUsageRecorder(append, config, "original");
		const { task } = await pending(t, { onUsage: a.onUsage });
		provider(t); const b = generationUsageRecorder(append, config, "recovery");
		await recoverGenerationTask(config, task.id, { owner, onUsage: b.onUsage });
		await recoverGenerationTask(config, task.id, { owner, onUsage: b.onUsage });
		const receipts = latestGenerationReceipts(events);
		assert.equal(receipts.length, 1); assert.equal(receipts[0].billing?.amount, 0.0085);
	});
	it("queries status without downloading and can later save the ready task", async (t) => {
		const { task } = await pending(t); const p = provider(t);
		assert.equal((await recoverGenerationTask(config, task.id, { owner, download: false })).state, "ready");
		assert.equal(p.downloads, 0);
		assert.equal((await recoverGenerationTask(config, task.id, { owner })).state, "saved");
		assert.equal(p.polls, 1); assert.equal(p.downloads, 1);
	});
	it("allows safe nonpaid recovery while generation is off and refuses paid calls", async (t) => {
		const { task } = await pending(t); const p = provider(t);
		await assert.rejects(generateWithAsyncTask({ ...config, genEnabled: "off" }, options()), /OFF/);
		await recoverGenerationTask({ ...config, genEnabled: "off" }, task.id, { owner });
		assert.equal(p.submissions, 0);
	});
	it("rejects cross-project recovery, provider changes and path traversal before network access", async (t) => {
		const { task } = await pending(t); const p = provider(t);
		await assert.rejects(recoverGenerationTask(config, task.id, { owner: { project: "/other-project" } }), /another project/);
		await assert.rejects(recoverGenerationTask({ ...config, providers: { apimart: { baseUrl: "https://other.invalid/v1" } } }, task.id, { owner }), /endpoint/);
		await assert.rejects(recoverGenerationTask(config, "../credentials", { owner }), /Invalid image task ID/);
		assert.equal(p.submissions + p.polls + p.downloads, 0);
	});
	it("keeps the original owner when another session explicitly retrieves a project task", async (t) => {
		const { task } = await pending(t); provider(t);
		const result = await recoverGenerationTask(config, task.id, { owner: { ...owner, sessionId: "other-session" } });
		assert.deepEqual(result.owner, owner);
	});
	it("rejects concurrent task operations, then releases the lock", async () => {
		const store = generationTaskStore(config), id = generationTaskId();
		await store.withLock(id, async () => { await assert.rejects(store.withLock(id, async () => true), /busy/); });
		assert.equal(await store.withLock(id, async () => true), true);
	});
	it("reclaims a terminated process's lock without inventing a new task", async () => {
		const store = generationTaskStore(config), id = generationTaskId();
		const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
		assert.equal(child.status, 0);
		await writeFile(join(config.taskDir!, id + ".json.lock"), JSON.stringify({ pid: Number(child.stdout), token: "dead-owner" }));
		assert.equal(await store.withLock(id, async () => "recovered"), "recovered");
	});
	it("refuses changed saved images instead of overwriting user data", async (t) => {
		const p = provider(t); let task!: GenerationTask;
		const [file] = await generateWithAsyncTask(config, options({ onTask: (value: GenerationTask) => { task = value; } }));
		await writeFile(file, "user data");
		await assert.rejects(recoverGenerationTask(config, task.id, { owner }), /changed/); assert.equal(p.downloads, 1);
	});
	it("settles a saved task's delayed charge in the same task record without downloading twice", async (t) => {
		let task!: GenerationTask;
		provider(t, (url) => url.hostname === "images.fixture" ? new Response(png) : complete("upstream-task", { cost: undefined, credits_cost: undefined }));
		await generateWithAsyncTask(config, options({ onTask: (value: GenerationTask) => { task = value; } }));
		assert.equal(task.tasks[0].billing.status, "pending");
		const p = provider(t);
		const next = await recoverGenerationTask(config, task.id, { owner });
		assert.equal(next.state, "saved"); assert.equal(next.tasks[0].billing.amount, 0.0085);
		assert.equal(next.images.length, 1); assert.equal(p.downloads, 0); assert.equal(p.submissions, 0);
		assert.equal((await generationTaskStore(config).read(task.id))?.tasks[0].billing.status, "confirmed");
	});
	it("keeps failed provider state and its actual charge distinct from an expired wait", async (t) => {
		let task!: GenerationTask;
		const p = provider(t, () => complete("upstream-task", { status: "failed", cost: 0, credits_cost: 0, result: undefined }));
		await assert.rejects(generateWithAsyncTask(config, options({ onTask: (value: GenerationTask) => { task = value; } })), /failed/);
		assert.equal(task.state, "failed"); assert.equal(task.tasks[0].billing.amount, 0); assert.equal(p.downloads, 0);
		const next = await recoverGenerationTask(config, task.id, { owner }); assert.equal(next.state, "failed"); assert.equal(p.submissions, 1);
	});
	it("retains the original pending task when the caller stops waiting", async (t) => {
		const { task } = await pending(t); const p = provider(t);
		const controller = new AbortController(); controller.abort();
		const next = await recoverGenerationTask(config, task.id, { owner }, controller.signal);
		assert.equal(next.state, "pending"); assert.equal(p.polls, 0); assert.equal(p.submissions, 0);
	});
	it("rejects HTML download responses while preserving a recoverable result URL", async (t) => {
		let task!: GenerationTask;
		provider(t, (url) => url.hostname === "images.fixture" ? new Response("<html>login</html>") : complete());
		await assert.rejects(generateWithAsyncTask(config, options({ onTask: (value: GenerationTask) => { task = value; } })), /supported image bytes/);
		assert.equal((await generationTaskStore(config).read(task.id))?.state, "ready");
	});
	it("recovers a pending record in a separate Node process without a Reader or Pi SDK", async (t) => {
		const { task } = await pending(t);
		const program = `import { recoverGenerationTask } from ${JSON.stringify(new URL("../../core.ts", import.meta.url).href)};
		globalThis.fetch = async (url, init) => {
		  if (init?.method === 'POST') throw Error('paid POST forbidden');
		  return String(url).includes('/tasks/') ? Response.json({ data: { id: 'upstream-task', status: 'completed', cost: 0.0085, result: { images: [{ url: ['https://images.fixture/result.png'] }] } } }) : new Response(Buffer.from([137,80,78,71,13,10,26,10]));
		};
		const result = await recoverGenerationTask(${JSON.stringify(config)}, ${JSON.stringify(task.id)}, { owner: ${JSON.stringify(owner)} });
		process.stdout.write(result.state);`;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8" });
		assert.equal(child.status, 0, child.stderr); assert.equal(child.stdout, "saved");
		assert.equal((await generationTaskStore(config).read(task.id))?.state, "saved");
	});
	it("does not expose ownerless standalone tasks through a project-scoped listing", async (t) => {
		provider(t); let task!: GenerationTask;
		await generateWithAsyncTask(config, options({ owner: undefined, onTask: (value: GenerationTask) => { task = value; } }));
		assert.equal((await generationTaskStore(config).list(owner)).some((value) => value.id === task.id), false);
		await assert.rejects(recoverGenerationTask(config, task.id, { owner }), /another project/);
	});
	it("rejects a task file symlink", async () => {
		const store = generationTaskStore(config), id = generationTaskId();
		await symlink(join(root, "outside.json"), join(config.taskDir!, id + ".json"));
		await assert.rejects(store.read(id));
	});
	it("imports an identified session receipt with its stable cost event", async (t) => {
		const receipt = { id: "image-generation:historical-event", provider: "apimart", model: "gpt-image-2", usage: { input: 0, output: 0, inputImage: 0, outputImage: 0, totalTokens: 0, usageAvailable: false },
			billing: { status: "confirmed" as const, source: "apimart-task" as const, currency: "USD" as const, taskId: "historical-upstream", amount: 0.0085, startedAt: Date.now() } };
		const task = await importGenerationReceipt(config, receipt, owner);
		provider(t, (url) => url.hostname === "images.fixture" ? new Response(png) : complete("historical-upstream", { cost: undefined, credits_cost: undefined }));
		const result = await recoverGenerationTask(config, task.id, { owner });
		assert.equal(result.tasks[0].receiptId, receipt.id); assert.equal(result.state, "saved");
		assert.equal(result.tasks[0].billing.status, "confirmed"); assert.equal(result.tasks[0].billing.amount, 0.0085);
	});
});

describe("one parameter interpretation", () => {
	it("selects the currently effective project output owner across both supported config files", async () => {
		const project = await mkdtemp(join(root, "project-output-"));
		await mkdir(join(project, ".pi"));
		const canonical = join(project, ".pi/image-generation.json"), compatible = join(project, ".pi/multimodal-proxy.json");
		await writeFile(canonical, JSON.stringify({ defaultModelId: "keep", outputDir: "./primary" }));
		await writeFile(compatible, JSON.stringify({ outputDir: "./compatible" }));
		assert.equal(projectGenerationConfigPath(project), canonical);
		await writeFile(canonical, JSON.stringify({ defaultModelId: "keep" }));
		assert.equal(projectGenerationConfigPath(project), compatible);
		assert.equal(resolveEffectiveConfig([], project, root).outputDirProject, "./compatible");
	});
	it("retains layered session fields and reports why configured values override tool arguments", async () => {
		await writeFile(join(root, "multimodal-proxy.json"), JSON.stringify({ genSize: "auto", genResolution: "1k", genEnabled: "on" }));
		const cfg = resolveEffectiveConfig([
			{ type: "custom", customType: "vision-proxy-config", data: { genProvider: "apimart", genModelId: "gpt-image-2", genSize: "2:3" } },
			{ type: "custom", customType: "image-generation-config", data: { genEnabled: "on" } },
		], root, root);
		const result = generationRequestParams(cfg, { prompt: "fixture", size: "16:9", resolution: "2k" });
		assert.equal(result.size, "2:3"); assert.equal(result.resolution, "1k"); assert.equal(result.sources.size, "session"); assert.equal(result.sources.resolution, "global");
		const cleared = resolveEffectiveConfig([{ type: "custom", customType: "image-generation-config", data: { genProvider: "apimart", genModelId: "gpt-image-2", genOptionsUnset: ["size", "resolution"] } }], root, root);
		assert.equal(generationRequestParams(cleared, { prompt: "fixture", size: "2:3", resolution: "2k" }).resolution, "2k");
	});
});
