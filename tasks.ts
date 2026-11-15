import { constants } from "node:fs";
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { GenerationOwner, ResolvedGenerationParams } from "./config.ts";
import type { GenerationUsage, ImageGenerationBilling } from "./billing.ts";

export type GenerationTaskState = "submitting" | "submission_unknown" | "pending" | "ready" | "saved" | "failed";
export interface GenerationTask {
	version: 1;
	id: string;
	state: GenerationTaskState;
	createdAt: number;
	updatedAt: number;
	provider: string;
	model: string;
	baseUrl: string;
	outputDir: string;
	filename: string;
	count: number;
	owner?: GenerationOwner;
	fingerprint?: string;
	fingerprintVersion?: 2;
	referenceDecision?: "none" | "shrink" | "keep";
	params: ResolvedGenerationParams & { sources?: Record<string, string> };
	tasks: Array<{ id: string; receiptId: string; billing: ImageGenerationBilling; usage: GenerationUsage; terminal?: boolean }>;
	images: Array<{ url: string; file?: string; sha256?: string }>;
}

export function generationTaskId(key?: string): string {
	return createHash("sha256").update(key ?? randomUUID()).digest("hex");
}

function validId(id: string): boolean { return /^[a-f0-9]{64}$/.test(id); }
export function checkTaskOwner(task: GenerationTask, owner?: GenerationOwner): void {
	if (Boolean(task.owner) !== Boolean(owner) || (task.owner && owner && resolve(task.owner.project) !== resolve(owner.project))) {
		throw new Error("Image task belongs to another project; recovery was not admitted.");
	}
}

function validateTask(value: unknown, id: string): GenerationTask {
	const task = value as GenerationTask;
	if (!task || task.version !== 1 || task.id !== id || !validId(id)
		|| !["submitting", "submission_unknown", "pending", "ready", "saved", "failed"].includes(task.state)
		|| !Number.isFinite(task.createdAt) || !Number.isFinite(task.updatedAt)
		|| typeof task.provider !== "string" || typeof task.model !== "string" || typeof task.filename !== "string"
		|| !Number.isInteger(task.count) || task.count < 1 || task.count > 4
		|| typeof task.outputDir !== "string" || !isAbsolute(task.outputDir) || !task.params
		|| !Array.isArray(task.tasks) || !Array.isArray(task.images)) throw new Error("Invalid persisted image task.");
	if (task.fingerprintVersion !== undefined && (task.fingerprintVersion !== 2 || !/^[a-f0-9]{64}$/.test(task.fingerprint ?? "")
		|| !["none", "shrink", "keep"].includes(task.referenceDecision ?? ""))) throw new Error("Invalid image task fingerprint.");
	const endpoint = new URL(task.baseUrl);
	if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
		throw new Error("Invalid image task endpoint.");
	}
	if (task.owner && (typeof task.owner.project !== "string" || !isAbsolute(task.owner.project))) throw new Error("Invalid image task owner.");
	for (const item of task.tasks) {
		if (!/^[a-zA-Z0-9_.:-]{1,200}$/.test(item.id) || typeof item.receiptId !== "string" || !item.receiptId.startsWith("image-generation:")
			|| !item.billing || !item.usage || item.billing.taskId !== item.id) throw new Error("Invalid image task receipt.");
	}
	for (const image of task.images) {
		const url = new URL(image.url);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid image result URL.");
		if (image.file && (!isAbsolute(image.file) || dirname(image.file) !== resolve(task.outputDir))) throw new Error("Invalid image result destination.");
		if (image.sha256 && !/^[a-f0-9]{64}$/.test(image.sha256)) throw new Error("Invalid image result checksum.");
	}
	return task;
}

/** Device-local metadata only: credentials, prompts and reference bytes are never stored. */
export class GenerationTaskStore {
	readonly directory: string;
	constructor(directory: string) { this.directory = resolve(directory); }
	private path(id: string): string {
		if (!validId(id)) throw new Error("Invalid image task ID.");
		return join(this.directory, id + ".json");
	}
	private async init(): Promise<void> {
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		if (!(await lstat(this.directory)).isDirectory()) throw new Error("Image task storage must be a physical directory.");
	}
	async read(id: string): Promise<GenerationTask | undefined> {
		let file;
		try { file = await open(this.path(id), constants.O_RDONLY | constants.O_NOFOLLOW); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
		try { return validateTask(JSON.parse(await file.readFile("utf8")), id); }
		finally { await file.close(); }
	}
	async write(task: GenerationTask): Promise<void> {
		validateTask(task, task.id);
		await this.init();
		const target = this.path(task.id);
		const temp = target + "." + randomUUID() + ".tmp";
		try {
			const file = await open(temp, "wx", 0o600);
			try { await file.writeFile(JSON.stringify({ ...task, updatedAt: Date.now() }) + "\n"); await file.sync(); }
			finally { await file.close(); }
			await rename(temp, target);
			const directory = await open(this.directory, process.platform === "win32" ? "r+" : "r");
			try { await directory.sync(); } finally { await directory.close(); }
		} finally { await unlink(temp).catch((e) => { if (e.code !== "ENOENT") throw e; }); }
	}
	async list(owner?: GenerationOwner): Promise<GenerationTask[]> {
		let names: string[];
		try { names = await readdir(this.directory); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
		const result: GenerationTask[] = [];
		for (const name of names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
			const task = await this.read(name.slice(0, -5));
			if (!task || Boolean(task.owner) !== Boolean(owner) || (task.owner && owner && resolve(task.owner.project) !== resolve(owner.project))) continue;
			result.push(task);
		}
		return result;
	}
	async withLock<T>(id: string, action: () => Promise<T>): Promise<T> {
		await this.init();
		const lock = this.path(id) + ".lock";
		const claim = lock + "." + randomUUID();
		const token = randomUUID();
		await writeFile(claim, JSON.stringify({ pid: process.pid, token }), { flag: "wx", mode: 0o600 });
		try {
			try { await link(claim, lock); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const before = await lstat(lock);
				if (!before.isFile()) throw new Error("Unsafe image task lock.");
				const previous = JSON.parse(await readFile(lock, "utf8"));
				if (!Number.isInteger(previous.pid) || previous.pid <= 0) throw new Error("Invalid image task lock owner.");
				let alive = true;
				try { process.kill(previous.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
				if (alive) throw new Error("Image task is busy in another operation; query it again after that operation settles.");
				const current = await lstat(lock);
				if (current.ino !== before.ino || current.dev !== before.dev) throw new Error("Image task lock changed; recovery was not admitted.");
				await unlink(lock);
				await link(claim, lock);
			}
			try { return await action(); }
			finally {
				const current = JSON.parse(await readFile(lock, "utf8"));
				if (current.token === token) await unlink(lock);
			}
		} finally { await unlink(claim); }
	}
}
