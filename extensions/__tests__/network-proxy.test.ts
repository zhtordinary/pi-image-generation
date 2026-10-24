import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateWithAsyncTask, generateWithSync, resolveEffectiveConfig } from "../internal.ts";

const root = await mkdtemp(join(tmpdir(), "pi-image-network-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
after(async () => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(root, { recursive: true, force: true });
});
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const reference = `data:image/png;base64,${png.toString("base64")}`;
const config = { genEnabled: "on" as const, genProvider: "apimart", genModelId: "gpt-image-2",
	outputDir: root, providers: { apimart: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" } } };

describe("device-local generation proxy", () => {
	it("reads only the local proxy without changing shared models or provider settings", async (t) => {
		const path = join(root, "image-generation.local.json");
		t.after(() => rm(path, { force: true }));
		assert.equal(resolveEffectiveConfig([], root).proxyUrl, undefined);
		await writeFile(path, JSON.stringify({ proxyUrl: "http://127.0.0.1:7897", defaultModelId: "must-not-override" }));
		const result = resolveEffectiveConfig([], root);
		assert.equal(result.proxyUrl, "http://127.0.0.1:7897");
		assert.equal(result.genModelId, undefined);
		assert.equal(result.genProvider, undefined);
	});

	it("rejects malformed or unsafe explicit proxy configuration before any request", async (t) => {
		const path = join(root, "image-generation.local.json");
		t.after(() => rm(path, { force: true }));
		for (const proxyUrl of [42, "socks5://127.0.0.1:7897", "file:///tmp/proxy", "not-a-url", "http://localhost:7897/path", "http://localhost:7897?secret=fixture"]) {
			await writeFile(path, JSON.stringify({ proxyUrl }));
			assert.throws(() => resolveEffectiveConfig([], root), /HTTP\(S\) proxy URL/);
		}
		await writeFile(path, "{broken");
		assert.throws(() => resolveEffectiveConfig([], root), /image-generation\.local\.json/);
	});

	it("keeps unconfigured requests on the original fetch dispatcher", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
			assert.equal(Object.hasOwn(init ?? {}, "dispatcher"), false);
			return Response.json({ data: [{ b64_json: png.toString("base64") }] });
		});
		const files = await generateWithSync(config, { prompt: "fixture" });
		assert.equal(fetch.mock.callCount(), 1);
		assert.deepEqual(await readFile(files[0]), png);
	});

	it("identifies the upload stage and preserves the transport error without submitting or falling back", async (t) => {
		const fetch = t.mock.method(globalThis, "fetch", async () => {
			throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
		});
		await assert.rejects(generateWithAsyncTask({ ...config, proxyUrl: "http://127.0.0.1:1" },
			{ prompt: "fixture", imageUrls: [reference] }), /reference upload.*ECONNREFUSED.*proxy/i);
		assert.equal(fetch.mock.callCount(), 1);
	});

	it("uses CONNECT for HTTPS and does not bypass a proxy refusal", async (t) => {
		const authorities: string[] = [];
		const proxy = createServer();
		proxy.on("connect", (req, socket) => {
			authorities.push(req.url!);
			socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
		});
		await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
		await assert.rejects(generateWithAsyncTask({ ...config,
			proxyUrl: `http://127.0.0.1:${(proxy.address() as any).port}`,
			providers: { apimart: { baseUrl: "https://generation.fixture.invalid/v1" } },
		}, { prompt: "fixture" }), /task submission.*proxy/i);
		assert.deepEqual(authorities, ["generation.fixture.invalid:443"]);
	});

	it("routes upload, submission, polling, downloads, sync generation and editing through a real HTTP proxy", async (t) => {
		const paths: string[] = [];
		const sockets = new Set<any>();
		let origin = "";
		const backend = createServer(async (req, res) => {
			paths.push(req.url!);
			for await (const _chunk of req) { /* Drain request bodies before responding. */ }
			if (req.url === "/result.png") {
				assert.equal(req.headers.authorization, undefined);
				res.writeHead(200, { "content-type": "image/png" }); return res.end(png);
			}
			assert.equal(req.headers.authorization, "Bearer fixture-key");
			res.setHeader("content-type", "application/json");
			if (req.url === "/v1/uploads/images") return res.end(JSON.stringify({ url: `${origin}/reference.png` }));
			if (req.url!.startsWith("/v1/tasks/")) return res.end(JSON.stringify({ data: {
				status: "completed", result: { images: [{ url: [`${origin}/result.png`] }] },
			} }));
			res.end(JSON.stringify(paths.includes("/v1/tasks/fixture-task?language=en")
				? { data: [{ url: `${origin}/result.png` }] } : { task_id: "fixture-task" }));
		});
		let proxyRequests = 0;
		const proxy = createServer((req, res) => {
			const url = new URL(req.url!);
			assert.equal(url.hostname, "generation.fixture.invalid");
			assert.equal(Number(url.port), (backend.address() as any).port);
			proxyRequests++;
			const upstream = request({ host: "127.0.0.1", port: (backend.address() as any).port,
				path: url.pathname + url.search, method: req.method, headers: req.headers }, response => {
				res.writeHead(response.statusCode!, response.headers); response.pipe(res);
			});
			upstream.on("error", () => res.destroy()); req.pipe(upstream);
		});
		proxy.on("connect", (req, client, head) => {
			assert.equal(req.url, `generation.fixture.invalid:${(backend.address() as any).port}`);
			proxyRequests++;
			const upstream = connect((backend.address() as any).port, "127.0.0.1", () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) upstream.write(head);
				client.pipe(upstream); upstream.pipe(client);
			});
			sockets.add(upstream); sockets.add(client);
			upstream.on("error", () => client.destroy()); client.on("error", () => upstream.destroy());
		});
		for (const server of [backend, proxy]) {
			server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
			await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		}
		t.after(async () => {
			for (const socket of sockets) socket.destroy();
			await Promise.all([backend, proxy].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
		});
		origin = `http://generation.fixture.invalid:${(backend.address() as any).port}`;
		const proxied = { ...config, proxyUrl: `http://127.0.0.1:${(proxy.address() as any).port}`,
			providers: { apimart: { baseUrl: `${origin}/v1`, apiKey: "fixture-key" } } };
		const originalFetch = globalThis.fetch;
		const env = { ...process.env };
		const files = await generateWithAsyncTask(proxied, { prompt: "fixture", imageUrls: [reference] });
		assert.deepEqual(await readFile(files[0]), png);
		for (const imageUrls of [undefined, [reference]]) {
			const syncFiles = await generateWithSync(proxied, { prompt: "fixture", imageUrls });
			assert.deepEqual(await readFile(syncFiles[0]), png);
		}
		assert.deepEqual(paths, ["/v1/uploads/images", "/v1/images/generations", "/v1/tasks/fixture-task?language=en",
			"/result.png", "/v1/images/generations", "/result.png", "/v1/images/edits", "/result.png"]);
		assert.ok(proxyRequests > 0);
		assert.equal(globalThis.fetch, originalFetch);
		assert.deepEqual({ ...process.env }, env);
	});
});
