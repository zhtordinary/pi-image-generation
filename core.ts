export * from "./config.ts";
import { expandLeadingTilde, getAgentDir, generationCapabilities, resolveGenParams, isOpenAiImagesModel, type EffectiveGenConfig, type GenerationAction, type GenerationReferenceMode, type GenerationReference, type GenerationOwner } from "./config.ts";
import { mkdir, readFile, stat, writeFile, open, lstat, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { extname, join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { GenerationTaskStore, generationTaskId, checkTaskOwner, isGenerationTaskSettled, isGenerationTaskExpired, SETTLED_TASK_TTL_MS, UNSETTLED_TASK_TTL_MS, type GenerationTask, type TaskPruneOptions } from "./tasks.ts";
export { GenerationTaskStore, isGenerationTaskSettled, isGenerationTaskExpired, SETTLED_TASK_TTL_MS, UNSETTLED_TASK_TTL_MS, type GenerationTask, type TaskPruneOptions } from "./tasks.ts";
import { createRequire } from "node:module";

import { apimartTaskBilling, billingRequestId, generationBillingProvider, queryLaozhangCharge, type GenerationReceipt, type GenerationUsage, type ImageGenerationBilling } from "./billing.ts";

const dependencyRequire = createRequire(join(getAgentDir(), "npm", "package.json"));
const proxyAgents = new Map<string, unknown>();

export function generationErrorMessage(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message || "unknown error"}`;
	if (typeof error === "string") return error;
	try {
		const text = JSON.stringify(error);
		return typeof text === "string" ? text.slice(0, 500) : "unknown error";
	} catch {
		return "unknown error";
	}
}

export class GenerationStageError extends Error {
	readonly stage: string;
	readonly endpoint: string;

	constructor(stage: string, endpoint: string, error: unknown) {
		super(`${stage} failed${endpoint ? ` (${endpoint})` : ""}: ${generationErrorMessage(error)}`);
		this.name = "GenerationStageError";
		this.stage = stage;
		this.endpoint = endpoint;
	}
}

function generationEndpoint(input: string | URL): string {
	try { return new URL(String(input)).host; } catch { return "local client"; }
}

function wrapGenerationStage(stage: string, input: string | URL, error: unknown): GenerationStageError {
	return error instanceof GenerationStageError ? error : new GenerationStageError(stage, generationEndpoint(input), error);
}

function notifyUsage(
	onUsage: ((usage: ImageGenerationUsage, billing?: ImageGenerationBilling, receiptId?: string) => void) | undefined,
	usage: ImageGenerationUsage,
	billing?: ImageGenerationBilling,
	receiptId?: string,
): void {
	try { onUsage?.(usage, billing, receiptId); } catch { /* Ledger failures must not mask generation errors or saved images. */ }
}

async function fetchGeneration(input: string | URL, init: RequestInit, phase: string, proxyUrl?: string): Promise<Response> {
	const request: RequestInit & { dispatcher?: unknown } = { ...init };
	try {
		if (proxyUrl) {
			if (!proxyAgents.has(proxyUrl)) {
				const { ProxyAgent } = dependencyRequire("undici");
				proxyAgents.set(proxyUrl, new ProxyAgent(proxyUrl));
			}
			request.dispatcher = proxyAgents.get(proxyUrl);
		}
		return await fetch(input, request);
	} catch (error) {
		if (init.signal?.aborted) throw error;
		const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
		const detail = typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "network error";
		const advice = proxyUrl ? "Check the image-generation proxy." : "Check connectivity or set proxyUrl in image-generation.local.json.";
		throw new Error(`Image ${phase} request failed (${detail}). ${advice} Cause: ${generationErrorMessage(error)}`);
	}
}

// ── Types ──────────────────────────────────────────────────────────────────

// ── Image Encoding & Reference Helpers ─────────────────────────────────────

export function dataUriToBytes(dataUri: string): { bytes: Uint8Array<ArrayBuffer>; mimeType: string } {
	const m = /^data:([^;,]+);base64,(.+)$/s.exec(dataUri);
	if (!m) throw new Error("Invalid data URI");
	return {
		bytes: new Uint8Array(Buffer.from(m[2]!, "base64")),
		mimeType: m[1]!.trim(),
	};
}

/**
 * Prepare reference images before any request-body construction or upload.
 *
 * Large phone photos become even larger base64 strings, and older Bun
 * runtimes can overflow their JS stack while handling those payloads. Keep
 * the original file on disk, but send a bounded, EXIF-upright copy to the
 * generation provider. The cache avoids re-encoding the same attachment on a
 * retry in the same process.
 */
export const REFERENCE_MAX_SIDE = 2048;
export const REFERENCE_MAX_BYTES = 2 * 1024 * 1024;
const REFERENCE_CACHE_MAX = 16;

export type GenerationReferenceInput =
	| { index: number; path: string; cwd: string }
	| { index: number; data: string; mimeType: string }
	| { index: number; url: string }
	| { index: number; dataUri: string };
export type ReferenceDecision = "shrink" | "keep" | "cancel";
export interface ReferenceWarning { index: number; bytes: number; code: "unverified" }
export interface ReferenceDecisionRequest {
	images: Array<{ index: number; bytes: number; mimeType: string }>;
	canShrink: boolean;
	canKeep: boolean;
}
export class ReferenceDecisionRequired extends Error {
	readonly request: ReferenceDecisionRequest;
	constructor(request: ReferenceDecisionRequest) {
		super("Reference images exceed 2 MiB; a user decision is required before upload or generation.");
		this.name = "ReferenceDecisionRequired";
		this.request = request;
	}
}

type PreparedReferenceBytes = { bytes: Buffer; mimeType: string; changed: boolean; verified: boolean };
const preparedReferences = new Map<string, PreparedReferenceBytes>();

function preparedReferenceBytesKey(mimeType: string, bytes: Uint8Array): string {
	return `${mimeType}|${createHash("sha256").update(bytes).digest("hex")}`;
}

function rememberPreparedReference(key: string, value: PreparedReferenceBytes): void {
	preparedReferences.delete(key);
	preparedReferences.set(key, value);
	while (preparedReferences.size > REFERENCE_CACHE_MAX) {
		const oldest = preparedReferences.keys().next().value;
		if (oldest !== undefined) preparedReferences.delete(oldest);
	}
}

async function prepareReferenceBytes(input: Buffer, mimeType: string): Promise<PreparedReferenceBytes> {
	if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
		return { bytes: input, mimeType, changed: false, verified: true };
	}
	const key = preparedReferenceBytesKey(mimeType, input);
	const cached = preparedReferences.get(key);
	if (cached) return cached;

	try {
		const sharp = dependencyRequire("sharp");
		const metadata = await sharp(input).metadata();
		if (!metadata.width || !metadata.height) throw new Error("Reference image dimensions are unavailable.");
		const needsRotate = (metadata.orientation ?? 1) !== 1;
		const longSide = Math.max(metadata.width ?? 0, metadata.height ?? 0);
		const needsScale = longSide > REFERENCE_MAX_SIDE;
		if (!needsRotate && !needsScale && input.length <= REFERENCE_MAX_BYTES) {
			const value = { bytes: input, mimeType, changed: false, verified: true };
			rememberPreparedReference(key, value);
			return value;
		}

		let pipeline = sharp(input);
		if (needsRotate) pipeline = pipeline.rotate();
		if (needsScale) {
			const swaps = needsRotate && [5, 6, 7, 8].includes(metadata.orientation ?? 1);
			const width = swaps ? (metadata.height ?? 0) : (metadata.width ?? 0);
			const height = swaps ? (metadata.width ?? 0) : (metadata.height ?? 0);
			const scale = REFERENCE_MAX_SIDE / Math.max(width, height);
			pipeline = pipeline.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), fit: "inside" });
		}

		const output = metadata.hasAlpha === true
			? await pipeline.png({ compressionLevel: 9 }).toBuffer()
			: await pipeline.jpeg({ quality: 90 }).withMetadata({ orientation: 1 }).toBuffer();
		const outputMime = metadata.hasAlpha === true ? "image/png" : "image/jpeg";
		const prepared = { bytes: output, mimeType: outputMime, changed: true, verified: true };
		rememberPreparedReference(key, prepared);
		rememberPreparedReference(preparedReferenceBytesKey(outputMime, output), { ...prepared, changed: false });
		return prepared;
	} catch (error) {
		if (input.length > REFERENCE_MAX_BYTES) throw new Error(`Reference image preprocessing failed: ${generationErrorMessage(error)}`);
		return { bytes: input, mimeType, changed: false, verified: false };
	}
}

export function referenceWarningText(warning: ReferenceWarning): string {
	return `Reference ${warning.index + 1} (${warning.bytes} bytes) could not be verified for dimensions or orientation; its original bytes were retained.`;
}

function emitReferenceWarning(warning: ReferenceWarning, onWarning?: (warning: ReferenceWarning) => void): void {
	try {
		if (onWarning) { onWarning(warning); return; }
	} catch { /* Fall back to the host warning channel. */ }
	process.emitWarning(referenceWarningText(warning), { code: "IMAGE_REFERENCE_UNVERIFIED" });
}

export async function prepareReferenceForUpload(dataUri: string): Promise<string> {
	if (!dataUri.startsWith("data:")) return dataUri;
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUri);
	if (!match) return dataUri;
	const mimeType = match[1]!.trim().toLowerCase();
	const prepared = await prepareReferenceBytes(Buffer.from(match[2]!, "base64"), mimeType);
	if (!prepared.verified) emitReferenceWarning({ index: 0, bytes: prepared.bytes.length, code: "unverified" });
	return prepared.changed ? `data:${prepared.mimeType};base64,${prepared.bytes.toString("base64")}` : dataUri;
}

export function sniffImageExt(bytes: Uint8Array, fallback = ".png"): string {
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return ".png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ".jpg";
	if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF"
		&& Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP") return ".webp";
	if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return ".bmp";
	if (/^GIF8[79]a$/.test(Buffer.from(bytes.subarray(0, 6)).toString("ascii"))) return ".gif";
	return fallback;
}

export function extForMime(mime: string): string {
	const lower = mime.toLowerCase();
	if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
	if (lower.includes("webp")) return ".webp";
	if (lower.includes("gif")) return ".gif";
	if (lower.includes("bmp")) return ".bmp";
	return ".png";
}

export function mimeForExt(ext: string): string {
	const lower = ext.toLowerCase();
	if (lower === ".jpg" || lower === ".jpeg") return "image/jpeg";
	if (lower === ".webp") return "image/webp";
	if (lower === ".gif") return "image/gif";
	if (lower === ".bmp") return "image/bmp";
	return "image/png";
}

async function readLocalReference(filePath: string, cwd: string): Promise<{ bytes: Buffer; mimeType: string }> {
	const fullPath = resolve(cwd, expandLeadingTilde(filePath));
	const info = await stat(fullPath);
	if (!info.isFile()) throw new Error("Reference image must be a regular file.");
	if (info.size > 50 * 1024 * 1024) throw new Error("Reference image exceeds the 50 MB limit.");
	const bytes = await readFile(fullPath);
	if (bytes.length > 50 * 1024 * 1024) throw new Error("Reference image exceeds the 50 MB limit.");
	const ext = sniffImageExt(bytes, "");
	if (!ext) throw new Error("Unsupported reference image format: expected PNG, JPEG, WebP, GIF, or BMP.");
	return { bytes, mimeType: mimeForExt(ext) };
}

export async function localImageToDataUri(filePath: string, cwd: string): Promise<string> {
	const { bytes, mimeType } = await readLocalReference(filePath, cwd);
	const prepared = await prepareReferenceBytes(bytes, mimeType);
	if (!prepared.verified) emitReferenceWarning({ index: 0, bytes: prepared.bytes.length, code: "unverified" });
	return `data:${prepared.mimeType};base64,${prepared.bytes.toString("base64")}`;
}

type PreparedGenerationReference =
	| { index: number; url: string }
	| { index: number; image: PreparedReferenceBytes; originalDataUri?: string; originalBase64?: string; wireMimeType: string };

function assertReferenceActive(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new Error("Image request was cancelled before submission.");
}

async function awaitReferenceDecision(
	decide: NonNullable<SyncGenerationOptions["onReferenceDecision"]>, request: ReferenceDecisionRequest, signal?: AbortSignal,
): Promise<ReferenceDecision> {
	assertReferenceActive(signal);
	const pending = Promise.resolve().then(() => decide(request, signal));
	if (!signal) return pending;
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (value?: ReferenceDecision, error?: unknown) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", abort);
			if (error !== undefined) reject(error); else resolve(value!);
		};
		const abort = () => finish(undefined, signal.reason ?? new Error("Image request was cancelled before submission."));
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		pending.then((value) => finish(value), (error) => finish(undefined, error));
	});
}

async function shrinkReference(image: PreparedReferenceBytes, signal?: AbortSignal): Promise<PreparedReferenceBytes> {
	const sharp = dependencyRequire("sharp");
	const metadata = await sharp(image.bytes).metadata();
	const width = metadata.width ?? 0, height = metadata.height ?? 0;
	if (!width || !height) throw new Error("Reference image dimensions are unavailable.");
	for (let attempt = 1; attempt <= 8; attempt++) {
		assertReferenceActive(signal);
		const scale = Math.pow(0.75, attempt);
		const pipeline = sharp(image.bytes).resize({ width: Math.max(1, Math.floor(width * scale)),
			height: Math.max(1, Math.floor(height * scale)), fit: "inside", withoutEnlargement: true });
		const bytes = metadata.hasAlpha === true ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
			: await pipeline.jpeg({ quality: 90 }).withMetadata({ orientation: 1 }).toBuffer();
		if (bytes.length <= REFERENCE_MAX_BYTES) return { bytes, mimeType: metadata.hasAlpha === true ? "image/png" : "image/jpeg", changed: true, verified: true };
	}
	throw new Error("Reference image could not be reduced to 2 MiB; no image request was sent.");
}

async function prepareGenerationReferences(
	config: EffectiveGenConfig, opts: SyncGenerationOptions, signal?: AbortSignal, replayDecision?: "none" | "shrink" | "keep",
): Promise<{ imageUrls: string[]; decision: "none" | "shrink" | "keep" }> {
	if (opts.referenceInputs !== undefined && opts.imageUrls?.length) throw new Error("referenceInputs and imageUrls cannot be combined.");
	const inputs: GenerationReferenceInput[] = opts.referenceInputs ?? (opts.imageUrls ?? []).map((value, index) =>
		/^https?:\/\//i.test(value) ? { index, url: value } : { index, dataUri: value });
	const prepared: PreparedGenerationReference[] = [];
	for (const input of inputs) {
		assertReferenceActive(signal);
		if (!Number.isSafeInteger(input.index) || input.index < 0) throw new Error("Reference source index must be a non-negative integer.");
		if ("url" in input) { prepared.push({ index: input.index, url: input.url }); continue; }
		try {
			let bytes: Buffer, mimeType: string, originalDataUri: string | undefined, originalBase64: string | undefined;
			if ("path" in input) ({ bytes, mimeType } = await readLocalReference(input.path, input.cwd));
			else if ("data" in input) { bytes = Buffer.from(input.data, "base64"); mimeType = input.mimeType; originalBase64 = input.data; }
			else { const decoded = dataUriToBytes(input.dataUri); bytes = Buffer.from(decoded.bytes); mimeType = decoded.mimeType; originalDataUri = input.dataUri; }
			const image = await prepareReferenceBytes(bytes, mimeType.toLowerCase());
			if (!image.verified) emitReferenceWarning({ index: input.index, bytes: image.bytes.length, code: "unverified" }, opts.onReferenceWarning);
			prepared.push({ index: input.index, image, originalDataUri, originalBase64, wireMimeType: (originalDataUri || originalBase64) && !image.changed ? mimeType.trim() : image.mimeType });
		} catch (error) { throw new GenerationStageError("reference preparation", "local reference", error); }
	}
	assertReferenceActive(signal);
	const asyncBackend = config.genBackend === "async-task";
	const chatCompletionsBackend = config.genBackend === "chat-completions";
	const geminiSync = !asyncBackend && !chatCompletionsBackend && config.genModelId?.startsWith("gemini-")
		&& generationBillingProvider(config.providers[config.genProvider!]?.baseUrl ?? "") === "laozhang";
	const maxBytes = asyncBackend ? generationCapabilities("async-task", config.genModelId!, undefined, config.genProvider)?.maxReferenceBytes ?? 20 * 1024 * 1024
		: geminiSync || chatCompletionsBackend ? 20 * 1024 * 1024 : undefined;
	const allowed = asyncBackend ? ["image/png", "image/jpeg", "image/webp", "image/gif"]
		: geminiSync || chatCompletionsBackend ? ["image/png", "image/jpeg", "image/webp"] : undefined;
	for (const item of prepared) if ("image" in item) {
		if (!item.image.bytes.length) throw new Error("Reference image is empty.");
		if (allowed && !allowed.includes(item.wireMimeType)) throw new Error(asyncBackend
			? "APIMart reference upload format must be PNG, JPEG, WebP, or GIF."
			: chatCompletionsBackend ? "Chat-completions references must be PNG, JPEG or WebP up to 20MB." : "Gemini references must be PNG, JPEG or WebP up to 20MB.");
	}
	const oversized = prepared.filter((item): item is Extract<PreparedGenerationReference, { image: PreparedReferenceBytes }> =>
		"image" in item && item.image.bytes.length > REFERENCE_MAX_BYTES);
	const canShrink = oversized.every((item) => item.image.verified && ["image/png", "image/jpeg", "image/webp"].includes(item.image.mimeType));
	const canKeep = prepared.every((item) => !("image" in item) || (item.image.bytes.length > 0 && (maxBytes === undefined || item.image.bytes.length <= maxBytes)));
	let decision: "none" | "shrink" | "keep" = replayDecision ?? "none";
	if (oversized.length > 0) {
		if (replayDecision === "none") throw new Error("Existing image task inputs cannot be verified; use generation_task to recover the original task.");
		if (!replayDecision) {
			const request = { images: oversized.map((item) => ({ index: item.index, bytes: item.image.bytes.length, mimeType: item.image.mimeType })), canShrink, canKeep };
			if (!canShrink && !canKeep) throw new Error("Reference images cannot be uploaded within the backend limits.");
			if (!opts.onReferenceDecision) throw new ReferenceDecisionRequired(request);
			let selected: ReferenceDecision;
			try { selected = await awaitReferenceDecision(opts.onReferenceDecision, request, signal); }
			catch (error) {
				if (error instanceof ReferenceDecisionRequired) throw error;
				throw new Error("Reference image decision was cancelled or unavailable; no image request was sent.");
			}
			assertReferenceActive(signal);
			if (selected !== "shrink" && selected !== "keep") throw new Error("Reference image decision was cancelled; no image request was sent.");
			decision = selected;
		}
		if (decision === "shrink") {
			if (!canShrink) throw new Error("These reference images cannot be reduced without changing their format or animation.");
			for (const item of oversized) { assertReferenceActive(signal); item.image = await shrinkReference(item.image, signal); item.originalDataUri = undefined; item.originalBase64 = undefined; item.wireMimeType = item.image.mimeType; }
		} else if (!canKeep) throw new Error("Reference image exceeds the backend upload limit.");
	}
	assertReferenceActive(signal);
	for (const item of prepared) if ("image" in item && (!item.image.bytes.length || (maxBytes !== undefined && item.image.bytes.length > maxBytes))) {
		throw new Error(asyncBackend ? `APIMart reference upload must be non-empty and at most ${maxBytes! / 1024 / 1024} MB.`
			: chatCompletionsBackend ? "Chat-completions references must be PNG, JPEG or WebP up to 20MB." : "Gemini references must be PNG, JPEG or WebP up to 20MB.");
	}
	return { imageUrls: prepared.map((item) => {
		if ("url" in item) return item.url;
		if (!item.image.changed && item.originalDataUri) return item.originalDataUri;
		if (!item.image.changed && item.originalBase64) return `data:${item.wireMimeType};base64,${item.originalBase64}`;
		return `data:${item.image.mimeType};base64,${item.image.bytes.toString("base64")}`;
	}), decision };
}

function readableFilenameLabel(prefix: string): string {
	const label = Array.from(prefix.normalize("NFKC").trim()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, ""))
		.slice(0, 80)
		.join("");
	return label || "generated-image";
}

function padTimePart(value: number): string {
	return String(value).padStart(2, "0");
}

export function imageFilenameStem(prefix: string, at = new Date()): string {
	const timestamp = [
		at.getFullYear(),
		padTimePart(at.getMonth() + 1),
		padTimePart(at.getDate()),
	].join("-") + "_" + [
		padTimePart(at.getHours()),
		padTimePart(at.getMinutes()),
		padTimePart(at.getSeconds()),
	].join("-");
	return `${readableFilenameLabel(prefix)}_${timestamp}`;
}

export async function saveImageBytes(dir: string, prefix: string, bytes: Uint8Array, ext: string, at = new Date()): Promise<string> {
	await mkdir(dir, { recursive: true });
	const stem = imageFilenameStem(prefix, at);
	for (let index = 1; ; index++) {
		const suffix = index === 1 ? "" : `-${index}`;
		const fullPath = join(dir, `${stem}${suffix}${ext}`);
		try {
			await writeFile(fullPath, bytes, { flag: "wx" });
			return fullPath;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST") throw error;
		}
	}
}

export async function downloadToFile(url: string, dir: string, prefix: string, signal?: AbortSignal, proxyUrl?: string): Promise<string> {
	let res: Response | undefined;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			res = await fetchGeneration(url, { signal }, "download", proxyUrl);
			if (res.ok) break;
		} catch (e) {
			if (signal?.aborted) throw e;
			if (attempt === 3) throw e;
			await new Promise((r) => setTimeout(r, 500 * attempt));
		}
	}
	if (!res || !res.ok) {
		throw new Error(`Failed to download image from ${url} (${res?.status ?? "no response"})`);
	}
	const arrayBuf = await res.arrayBuffer();
	const bytes = new Uint8Array(arrayBuf);
	const ct = res.headers.get("content-type") ?? "image/png";
	const ext = ct.includes("jpeg") ? ".jpg" : ct.includes("webp") ? ".webp" : ".png";
	return saveImageBytes(dir, prefix, bytes, sniffImageExt(bytes, ext));
}

export async function readGeneratedImageContent(filePath: string): Promise<{ type: "image"; data: string; mimeType: string }> {
	const bytes = await readFile(filePath);
	const ext = extname(filePath);
	return {
		type: "image",
		data: Buffer.from(bytes).toString("base64"),
		mimeType: mimeForExt(ext),
	};
}

/** Capture explicit user references without reading files or rewriting the prompt. */
export function collectGenerationReferences(
	prompt: string,
	images: Array<{ data: string; mimeType: string }>,
): GenerationReference[] {
	const references: GenerationReference[] = images.map(({ data, mimeType }) => ({ data, mimeType }));
	const paths = new Set<string>();
	const userText = prompt.replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gi, "");
	const mentions = /(?:^|[\s(])@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`<>()[\]]+))/g;
	for (const match of userText.matchAll(mentions)) {
		const path = (match[1] ?? match[2] ?? match[3]).replace(/[，。；！？,;!?]+$/u, "");
		if (/^[a-z][a-z0-9+.-]*:/i.test(path) || !/\.(?:png|jpe?g|webp|gif|bmp)$/i.test(path) || paths.has(path)) continue;
		paths.add(path);
		references.push({ path });
	}
	return references;
}

export function resolveGenerationReferences<T>(
	action: GenerationAction | undefined,
	mode: GenerationReferenceMode | undefined,
	indices: readonly number[] | undefined,
	currentTurnImages: readonly T[],
	recentTurnImages: readonly T[],
): { images: Array<{ image: T }>; source: "none" | "current_turn" | "recent_turn" } {
	const effectiveAction = action ?? (mode && mode !== "none" ? "edit" : "generate");
	const effectiveMode = mode ?? (effectiveAction === "edit" ? "auto_current" : "none");
	if (effectiveAction === "edit" && effectiveMode === "none") {
		throw new Error('action="edit" requires a reference image or explicit image_urls.');
	}
	if (indices?.length && effectiveMode !== "selected_current") {
		throw new Error('reference_indices is only valid with reference_mode="selected_current".');
	}
	if (effectiveMode === "none") return { images: [], source: "none" };

	const useRecent = effectiveMode === "auto_current" && currentTurnImages.length === 0 && recentTurnImages.length > 0;
	const available = useRecent ? recentTurnImages : currentTurnImages;
	const source = useRecent ? "recent_turn" : "current_turn";
	if (available.length === 0) throw new Error("No image reference is available. Attach an image or pass explicit image_urls.");
	if (effectiveMode !== "selected_current") {
		return { images: available.map((image) => ({ image })), source };
	}
	if (!indices?.length) throw new Error('reference_mode="selected_current" requires reference_indices.');
	const seen = new Set<number>();
	const selected = indices.map((index) => {
		if (!Number.isInteger(index) || index < 0 || index >= available.length || seen.has(index)) {
			throw new Error(`reference_indices contains invalid or duplicate index ${index}.`);
		}
		seen.add(index);
		return { image: available[index] };
	});
	return { images: selected, source };
}

export type ImageGenerationUsage = GenerationUsage;

export function normalizeImageGenerationUsage(value: unknown, modelId?: string): ImageGenerationUsage {
	const raw = value as { input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown;
		input_tokens_details?: { text_tokens?: unknown; image_tokens?: unknown };
		output_tokens_details?: { text_tokens?: unknown; image_tokens?: unknown } } | undefined;
	const input = raw?.input_tokens;
	const output = raw?.output_tokens;
	const total = raw?.total_tokens;
	const text = raw?.input_tokens_details?.text_tokens;
	const image = raw?.input_tokens_details?.image_tokens;
	const outputImage = raw?.output_tokens_details?.image_tokens ?? (modelId?.startsWith("gemini-") ? undefined : output);
	const outputText = raw?.output_tokens_details?.text_tokens;
	const valid = [input, output, total, text, image, outputImage].every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
		&& (text as number) + (image as number) === input && (input as number) + (output as number) === total
		&& (outputImage as number) <= (output as number)
		&& (outputText === undefined || (Number.isSafeInteger(outputText) && (outputText as number) >= 0 && (outputText as number) + (outputImage as number) === output));
	return valid
		? { input: input as number, output: output as number, inputImage: image as number,
			outputImage: outputImage as number, totalTokens: total as number, usageAvailable: true }
		: { input: 0, output: 0, inputImage: 0, outputImage: 0, totalTokens: 0, usageAvailable: false };
}

export function recordGenerationUsage(
	appendEntry: (type: string, data: unknown) => unknown,
	config: EffectiveGenConfig,
	usage: ImageGenerationUsage,
	billing?: ImageGenerationBilling,
	id = "image-generation:" + randomUUID(),
): string | undefined {
	// One event owns the request; subsequent ledger observations replace its amount.
	try {
		appendEntry("image-generation-usage", {
			version: 2, provider: config.genProvider, model: config.genModelId, usage,
			...(billing ? { billing } : {}),
			usageEvent: { version: 1, id, relation: "origin" },
		});
		return undefined;
	} catch (error) {
		return generationErrorMessage(error);
	}
}

export function generationUsageRecorder(appendEntry: (type: string, data: unknown) => unknown, config: EffectiveGenConfig, toolCallId?: string) {
	const receipts = new Map<string, GenerationReceipt>();
	const usagePersistenceErrors: string[] = [];
	return {
		receipts,
		usagePersistenceErrors,
		onUsage(usage: ImageGenerationUsage, billing?: ImageGenerationBilling, receiptId?: string) {
			const key = billing?.taskId ?? "request";
			const previous = receipts.get(key);
			if (previous?.billing?.status === "confirmed" && billing?.status !== "confirmed") return;
			const receipt: GenerationReceipt = { id: previous?.id ?? receiptId ?? "image-generation:" + randomUUID(),
				provider: config.genProvider!, model: config.genModelId!, usage,
				...(billing ? { billing: { ...billing, ...(toolCallId ? { toolCallId } : {}) } } : {}) };
			receipts.set(key, receipt);
			const persistenceError = recordGenerationUsage(appendEntry, config, usage, receipt.billing, receipt.id);
			if (persistenceError) usagePersistenceErrors.push(persistenceError);
		},
	};
}

function validateGenerationLimits(config: EffectiveGenConfig, opts: SyncGenerationOptions): void {
	if (config.genEnabled !== "on") throw new Error("Image generation is OFF; no paid request was sent.");
	const cap = generationCapabilities(config.genBackend ?? "sync", config.genModelId!, undefined, config.genProvider);
	const count = opts.n ?? 1;
	const max = cap?.maxImages ?? 4;
	if (!Number.isInteger(count) || count < 1 || count > max) throw new Error(config.genModelId + " accepts n=1" + (max > 1 ? "–" + max : "") + ".");
	if (config.genModelId === "wan2.7-image-pro" && (opts.referenceInputs?.length || opts.imageUrls?.length)
		&& (config.genResolution ?? opts.resolution)?.toLowerCase() === "4k") throw new Error("wan2.7-image-pro editing supports at most 2K; no paid request was sent.");
	const maxReferences = cap?.maxReferences ?? (isOpenAiImagesModel(config.genModelId!, "sync", undefined, config.genProvider) ? 16 : 15);
	if ((opts.referenceInputs?.length ?? opts.imageUrls?.length ?? 0) > maxReferences) throw new Error(config.genModelId + " accepts at most " + maxReferences + " reference images.");
}

export async function reconcileGenerationReceipt(receipt: GenerationReceipt, config: EffectiveGenConfig, signal?: AbortSignal): Promise<GenerationReceipt> {
	const billing = receipt.billing;
	const provider = config.providers[receipt.provider];
	if (!billing || billing.status === "confirmed" || !provider) return receipt;
	if (billing.source === "laozhang-log") {
		return { ...receipt, billing: await queryLaozhangCharge(billing, receipt.model, provider.baseUrl, fetchGeneration, config.proxyUrl, undefined, signal) };
	}
	if (billing.source !== "apimart-task" || !billing.taskId || generationBillingProvider(provider.baseUrl) !== "apimart") return receipt;
	try {
		const url = new URL("tasks/" + encodeURIComponent(billing.taskId), provider.baseUrl.endsWith("/") ? provider.baseUrl : provider.baseUrl + "/");
		const timeout = AbortSignal.timeout(8_000);
		const res = await fetchGeneration(url, { headers: { authorization: "Bearer " + (provider.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "") },
			redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, "billing query", config.proxyUrl);
		if (!res.ok) return receipt;
		const payload: any = await res.json();
		const task = payload.data ?? payload;
		if (!task || typeof task !== "object" || (task.id && task.id !== billing.taskId)) return receipt;
		const usage = normalizeImageGenerationUsage(task.usage, receipt.model);
		return { ...receipt, usage: usage.usageAvailable ? usage : receipt.usage, billing: apimartTaskBilling(task, billing) };
	} catch { return receipt; }
}

// ── Backend Execution ──────────────────────────────────────────────────────

function generationOutputOptions(modelId: string, opts: SyncGenerationOptions, providerName?: string): Record<string, string | number> {
	if (opts.output_compression !== undefined && (
		!Number.isInteger(opts.output_compression) || opts.output_compression < 0 || opts.output_compression > 100
	)) {
		throw new Error("output_compression must be an integer from 0 to 100.");
	}
	if (opts.background === "transparent" && opts.output_format === "jpeg") {
		throw new Error("Transparent backgrounds require png or webp output.");
	}
	if (!isOpenAiImagesModel(modelId, "sync", undefined, providerName)) {
		const unsupported = opts.background === "transparent" ? "transparent background"
			: opts.output_format && opts.output_format !== "png" ? `output_format=${opts.output_format}` : undefined;
		if (unsupported) throw new Error(`The configured backend for ${modelId} does not expose ${unsupported}. Use its default PNG/opaque output or a compatible backend.`);
		// Default PNG/opaque output does not require backend-specific control fields.
		return {};
	}
	const outputOptions: Record<string, string | number> = {};
	if (opts.background !== undefined) outputOptions.background = opts.background;
	if (opts.output_format !== undefined) outputOptions.output_format = opts.output_format;
	// PNG does not use compression quality; keep its format and omit that field.
	if (opts.output_compression !== undefined && (opts.output_format === "jpeg" || opts.output_format === "webp")) {
		outputOptions.output_compression = opts.output_compression;
	}
	return outputOptions;
}

export const DEFAULT_GENERATION_WAIT_MS = 300_000;
export class GenerationPendingError extends Error {
	readonly task: GenerationTask;
	constructor(task: GenerationTask) {
		super(`Image task ${task.id} is still pending; the foreground wait ended, not the provider task. Use generation_task to query or recover it; do not submit again.`);
		this.name = "GenerationPendingError";
		this.task = task;
	}
}
export function generationTaskStore(config: EffectiveGenConfig): GenerationTaskStore {
	return new GenerationTaskStore(config.taskDir ?? join(getAgentDir(), "image-generation-tasks"));
}
export function generationRequestParams(config: EffectiveGenConfig, opts: SyncGenerationOptions & { resolution?: string }) {
	const params = resolveGenParams(config.genModelId!, config.genSize, config.genResolution, config.genQuality,
		opts.size, opts.resolution, opts.quality, config.genBackend ?? "async-task", config.genProvider);
	const versions = generationCapabilities(config.genBackend ?? "async-task", config.genModelId!, undefined, config.genProvider)?.versions;
	const version = versions ? config.genVersion ?? opts.version ?? versions[0] : undefined;
	if ((version && !versions?.includes(version)) || (opts.version && !versions)) throw new Error("Unsupported image model version; no paid request was sent.");
	if (config.genBackend === "sync" && !params.size) params.size = isOpenAiImagesModel(config.genModelId!, "sync", undefined, config.genProvider) || config.genModelId?.startsWith("gemini-") ? "auto" : "1024x1024";
	return { ...params, ...(version ? { version } : {}), sources: Object.fromEntries((["size", "resolution", "quality", ...(version ? ["version" as const] : [])] as const).map((field) => {
		const configured = ({ size: config.genSize, resolution: config.genResolution, quality: config.genQuality, version: config.genVersion })[field];
		return [field, configured !== undefined ? config.parameterSources?.[field] ?? "config" : opts[field] !== undefined ? "tool" : "provider"];
	})) };
}
function taskProvider(config: EffectiveGenConfig, task: GenerationTask) {
	const provider = config.providers[task.provider];
	if (!provider || provider.baseUrl.replace(/\/$/, "") !== task.baseUrl.replace(/\/$/, "")) {
		throw new Error("The original image task provider endpoint is unavailable or changed; no request was sent.");
	}
	return provider;
}
export interface GenerationRecoveryOptions {
	owner?: GenerationOwner;
	waitMs?: number;
	download?: boolean;
	onUsage?: SyncGenerationOptions["onUsage"];
	onTask?: (task: GenerationTask) => void;
}
function reportTask(task: GenerationTask, options: GenerationRecoveryOptions) {
	options.onTask?.(task);
	for (const item of task.tasks) notifyUsage(options.onUsage, item.usage, item.billing, item.receiptId);
}
async function fetchTaskResult(task: GenerationTask, config: EffectiveGenConfig, signal?: AbortSignal): Promise<void> {
	const provider = taskProvider(config, task);
	const previousState = task.state;
	for (const item of task.tasks) {
		if (item.terminal && item.billing.status !== "pending") continue;
		const wasTerminal = item.terminal;
		const url = new URL("tasks/" + encodeURIComponent(item.id), task.baseUrl.endsWith("/") ? task.baseUrl : task.baseUrl + "/");
		url.searchParams.set("language", "en");
		const timeout = AbortSignal.timeout(20_000);
		const res = await fetchGeneration(url, { headers: { authorization: "Bearer " + (provider.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "") },
			redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, "task polling", config.proxyUrl);
		if (!res.ok) throw new GenerationStageError("APIMart task polling", url.host, new Error(`APIMart task query failed (${res.status}); original task ${task.id} remains recoverable.`));
		const payload: any = await res.json();
		const data = payload.data ?? payload;
		if (data.id && data.id !== item.id) throw new Error("APIMart task response identity mismatch; billing remains pending.");
		const status = String(data.status ?? "");
		const urls = (data.result?.images ?? []).flatMap((image: any) => Array.isArray(image?.url) ? image.url : [image?.url]).filter((url: unknown) => typeof url === "string");
		if (!["completed", "success", "failed", "error", "canceled", "cancelled"].includes(status) && urls.length === 0) continue;
		const billing = generationBillingProvider(task.baseUrl) === "apimart"
			? apimartTaskBilling(data, { ...item.billing, returnedImages: urls.length }) : { ...item.billing, returnedImages: urls.length };
		if (item.billing.status !== "confirmed" || billing.status === "confirmed") item.billing = billing;
		const usage = normalizeImageGenerationUsage(data.usage, task.model);
		if (usage.usageAvailable || !item.usage.usageAvailable) item.usage = usage;
		if (wasTerminal) continue;
		item.terminal = true;
		if (["failed", "error", "canceled", "cancelled"].includes(status)) { task.state = "failed"; continue; }
		if (urls.length === 0) { item.terminal = false; throw new Error(`APIMart task ${task.id} completed but no image URLs found; query the original task again.`); }
		for (const value of urls) {
			const image = new URL(value);
			if (!["http:", "https:"].includes(image.protocol) || image.username || image.password) throw new Error("Invalid image result URL.");
			task.images.push({ url: value });
		}
	}
	if (task.state !== "failed") task.state = task.tasks.every((item) => item.terminal) ? previousState === "saved" ? "saved" : "ready" : "pending";
}
async function saveTaskImages(task: GenerationTask, store: GenerationTaskStore, config: EffectiveGenConfig, signal?: AbortSignal): Promise<void> {
	for (const image of task.images.slice(0, task.count)) {
		if (signal?.aborted) throw signal.reason ?? new Error("Image recovery interrupted.");
		if (image.file) {
			try {
				const file = await open(image.file, constants.O_RDONLY | constants.O_NOFOLLOW);
				let bytes: Uint8Array;
				try { bytes = await file.readFile(); } finally { await file.close(); }
				if (bytes.length) {
					const digest = createHash("sha256").update(bytes).digest("hex");
					if (!sniffImageExt(bytes, "") || (image.sha256 && image.sha256 !== digest)) throw new Error("Saved image changed; recovery will not overwrite it.");
					image.sha256 = digest;
					continue;
				}
			} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
		const timeout = AbortSignal.timeout(60_000);
		const response = await fetchGeneration(image.url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, "result download", config.proxyUrl);
		if (!response.ok) throw new Error(`Image result download failed (${response.status}); recover task ${task.id} without resubmitting.`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		const ext = sniffImageExt(bytes, "");
		if (!ext) throw new Error("Image result download returned no supported image bytes.");
		if (!image.file) {
			await mkdir(task.outputDir, { recursive: true });
			const stem = imageFilenameStem(task.filename, new Date(task.createdAt));
			for (let index = 1; ; index++) {
				const file = join(task.outputDir, `${stem}${index === 1 ? "" : "-" + index}${ext}`);
				try { const handle = await open(file, "wx", 0o600); await handle.close(); image.file = file; break; }
				catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
			}
			await store.write(task);
		}
		const temp = image.file + "." + randomUUID() + ".tmp";
		try {
			await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
			try { const current = await lstat(image.file!); if (!current.isFile() || current.size !== 0) throw new Error("Image destination changed; recovery will not overwrite it."); }
			catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
			await rename(temp, image.file!);
		} finally { await unlink(temp).catch((e) => { if (e.code !== "ENOENT") throw e; }); }
		image.sha256 = createHash("sha256").update(bytes).digest("hex");
		await store.write(task);
	}
	task.state = "saved";
	await store.write(task);
}
async function recoverTask(task: GenerationTask, store: GenerationTaskStore, config: EffectiveGenConfig, options: GenerationRecoveryOptions, signal?: AbortSignal): Promise<GenerationTask> {
	checkTaskOwner(task, options.owner);
	if (task.state === "submitting" || task.state === "submission_unknown") {
		throw new Error(`Image task ${task.id} has an unconfirmed submission; never resubmit automatically. Provider reconciliation is required.`);
	}
	const deadline = Date.now() + Math.max(0, options.waitMs ?? 0);
	try {
		if (task.state !== "pending" && !signal?.aborted && task.tasks.some((item) => item.billing.status === "pending")) {
			try { await fetchTaskResult(task, config, signal); } catch { /* Unconfirmed billing must not block an available image. */ }
			await store.write(task);
		}
		while (task.state === "pending") {
			if (signal?.aborted) break;
			try { await fetchTaskResult(task, config, signal); }
			finally { await store.write(task); reportTask(task, options); }
			if (task.state !== "pending" || Date.now() >= deadline) break;
			await new Promise<void>((done) => {
				const complete = () => { clearTimeout(timer); signal?.removeEventListener("abort", complete); done(); };
				const timer = setTimeout(complete, Math.min(2_000, Math.max(0, deadline - Date.now())));
				signal?.addEventListener("abort", complete, { once: true });
			});
		}
		if ((task.state === "ready" || task.state === "saved") && options.download !== false && !signal?.aborted) await saveTaskImages(task, store, config, signal);
		return task;
	} finally { reportTask(task, options); }
}
export async function recoverGenerationTask(config: EffectiveGenConfig, id: string, options: GenerationRecoveryOptions = {}, signal?: AbortSignal): Promise<GenerationTask> {
	const store = generationTaskStore(config);
	return store.withLock(id, async () => {
		const task = await store.read(id);
		if (!task) throw new Error("Image task was not found on this device.");
		return recoverTask(task, store, config, options, signal);
	});
}
export async function importGenerationReceipt(config: EffectiveGenConfig, receipt: GenerationReceipt, owner?: GenerationOwner): Promise<GenerationTask> {
	if (receipt.billing?.source !== "apimart-task" || !receipt.billing.taskId || !billingRequestId(receipt.billing.taskId)) throw new Error("Only an identified APIMart task can be recovered.");
	const provider = config.providers[receipt.provider];
	if (!provider || generationBillingProvider(provider.baseUrl) !== "apimart") throw new Error("Original task provider is unavailable.");
	const id = generationTaskId(provider.baseUrl + ":" + receipt.billing.taskId);
	const store = generationTaskStore(config);
	return store.withLock(id, async () => {
		const existing = await store.read(id);
		if (existing) { checkTaskOwner(existing, owner); return existing; }
		const task: GenerationTask = { version: 1, id, state: "pending", createdAt: receipt.billing!.startedAt, updatedAt: Date.now(),
			provider: receipt.provider, model: receipt.model, baseUrl: provider.baseUrl, outputDir: resolve(config.outputDir), filename: "recovered-image",
			count: receipt.billing!.requestedImages ?? 1, owner, params: { size: receipt.billing!.size, resolution: receipt.billing!.resolution, quality: receipt.billing!.quality, adjustments: [] },
			tasks: [{ id: receipt.billing!.taskId!, receiptId: receipt.id, usage: receipt.usage, billing: receipt.billing! }], images: [] };
		await store.write(task); return task;
	});
}
const activeGenerationRequests = new Set<string>();

export async function generateWithAsyncTask(config: EffectiveGenConfig, opts: SyncGenerationOptions & { resolution?: string }, signal?: AbortSignal): Promise<string[]> {
	const prov = config.providers[config.genProvider!];
	if (!prov) throw new Error(`Generation provider "${config.genProvider}" not found in image-generation.json`);
	// Reject invalid model/options before decoding large references; a bad option must not reach the image path.
	validateGenerationLimits({ ...config, genBackend: "async-task" }, opts);
	const params = generationRequestParams({ ...config, genBackend: "async-task" }, opts);
	const outputOptions = generationOutputOptions(config.genModelId!, opts, config.genProvider);
	const store = generationTaskStore(config);
	const id = generationTaskId(opts.requestKey);
	const activeKey = `${store.directory}:${id}`;
	if (opts.requestKey && activeGenerationRequests.has(activeKey)) throw new Error("Image task is busy in another operation; use generation_task to query it.");
	if (opts.requestKey) activeGenerationRequests.add(activeKey);
	try {
		const previous = await store.withLock(id, () => store.read(id));
		if (previous) {
			checkTaskOwner(previous, opts.owner);
			if (previous.state === "submitting" || previous.state === "submission_unknown") throw new Error(`Image task ${id} has an unconfirmed submission; never resubmit automatically. Provider reconciliation is required.`);
			if (previous.fingerprintVersion !== 2) throw new Error(`Image task ${id} cannot verify the original output options; use generation_task to recover it.`);
			if (previous.state === "failed") throw new Error(`APIMart task ${id} failed; check the billing record before retrying.`);
		}
		let prepared: Awaited<ReturnType<typeof prepareGenerationReferences>>;
		try { prepared = await prepareGenerationReferences({ ...config, genBackend: "async-task" }, opts, signal, previous?.referenceDecision); }
		catch (error) {
			if (previous && !signal?.aborted) throw new Error(`Image task ${id} exists but its inputs cannot be verified; use generation_task to recover it.`);
			throw error;
		}
		opts = { ...opts, imageUrls: prepared.imageUrls, referenceInputs: undefined };
		opts.onParams?.(params);
		const fingerprint = createHash("sha256").update(JSON.stringify([2, config.genProvider, config.genModelId, prov.baseUrl, opts.prompt,
			opts.imageUrls, params, opts.n ?? 1, outputOptions, resolve(config.outputDir), opts.filename ?? "generated-image", prepared.decision])).digest("hex");
		return await store.withLock(id, async () => {
		let task = await store.read(id);
		if (task) {
			checkTaskOwner(task, opts.owner);
			if (task.state === "submitting" || task.state === "submission_unknown") throw new Error(`Image task ${id} has an unconfirmed submission; never resubmit automatically. Provider reconciliation is required.`);
			if (task.fingerprintVersion !== 2 || task.fingerprint !== fingerprint) throw new Error("Image submission identity was reused with different inputs or cannot be verified; use generation_task to recover the original task.");
		}
		assertReferenceActive(signal);
		if (!task) {
			const startedAt = Date.now();
			const apiKey = prov.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "";
			const baseUrl = prov.baseUrl.endsWith("/") ? prov.baseUrl : prov.baseUrl + "/";
			const payload: Record<string, unknown> = { model: config.genModelId, prompt: opts.prompt, ...outputOptions };
			for (const key of ["size", "resolution", "quality", "version"] as const) if (params[key]) payload[key] = params[key];
			if (opts.n && opts.n > 1) payload.n = opts.n;
			if (opts.imageUrls?.length) {
				const references: string[] = [];
				for (const [index, ref] of opts.imageUrls.entries()) {
					assertReferenceActive(signal);
					if (/^https?:\/\//i.test(ref)) { references.push(ref); continue; }
					const { bytes, mimeType } = dataUriToBytes(ref);
					const url = new URL("uploads/images", baseUrl);
					try {
						const form = new FormData(); form.append("file", new Blob([bytes], { type: mimeType }), `reference${index}${extForMime(mimeType)}`);
						const res = await fetchGeneration(url, { method: "POST", headers: { authorization: "Bearer " + apiKey }, body: form, signal }, "reference upload", config.proxyUrl);
						const text = await res.text(); let json: any = {}; try { json = text ? JSON.parse(text) : {}; } catch {}
						if (!res.ok) throw new Error(`APIMart reference upload failed (${res.status}): ${text.slice(0, 300)}`);
						const reference = json.url ?? json.data?.url;
						if (typeof reference !== "string" || !/^https?:\/\//i.test(reference)) throw new Error("APIMart upload returned no valid HTTP(S) URL.");
						references.push(reference);
					} catch (error) { throw wrapGenerationStage("APIMart reference upload", url, error); }
				}
				payload.image_urls = references;
			}
			assertReferenceActive(signal);
			task = { version: 1, id, state: "submitting", createdAt: startedAt, updatedAt: startedAt, provider: config.genProvider!, model: config.genModelId!,
				baseUrl: prov.baseUrl, outputDir: resolve(config.outputDir), filename: opts.filename ?? "generated-image", count: opts.n ?? 1,
				owner: opts.owner, fingerprint, fingerprintVersion: 2, referenceDecision: prepared.decision, params, tasks: [], images: [] };
			await store.write(task); opts.onTask?.(task);
			const submitUrl = new URL("images/generations", baseUrl);
			try {
				const res = await fetchGeneration(submitUrl, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + apiKey }, body: JSON.stringify(payload), signal }, "task submission", config.proxyUrl);
				const text = await res.text(); let json: any = {}; try { json = text ? JSON.parse(text) : {}; } catch {}
				if (!res.ok) throw new Error(`APIMart submit failed (${res.status}): ${text.slice(0, 300)}`);
				const submitted = Array.isArray(json.data) ? json.data : [json.data ?? json];
				const taskIds = [...new Set(submitted.map((item: any) => billingRequestId(item?.task_id ?? item?.id)).filter(Boolean))] as string[];
				if (!taskIds.length) throw new Error("APIMart submit: no task_id in response");
				const known = generationBillingProvider(prov.baseUrl) === "apimart";
				task.tasks = taskIds.map((taskId) => ({ id: taskId, receiptId: "image-generation:" + generationTaskId(prov.baseUrl + ":" + taskId), usage: normalizeImageGenerationUsage(undefined),
					billing: { status: known ? "pending" : "unavailable", source: known ? "apimart-task" : undefined, currency: "USD", taskId, startedAt,
						size: params.size, resolution: params.resolution, quality: params.quality, requestedImages: taskIds.length > 1 ? 1 : opts.n ?? 1, reason: known ? "task-pending" : "unsupported-provider" } }));
				task.state = "pending";
				await store.write(task); reportTask(task, opts);
			} catch (error) {
				task.state = "submission_unknown"; await store.write(task);
				notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined), { status: "unavailable", currency: "USD", startedAt, reason: "request-id-missing", size: params.size, resolution: params.resolution, requestedImages: opts.n ?? 1 });
				throw wrapGenerationStage("APIMart task submission", submitUrl, error);
			}
		}
		const recovered = await recoverTask(task, store, config, { ...opts, waitMs: opts.waitMs ?? DEFAULT_GENERATION_WAIT_MS }, signal);
		if (recovered.state === "failed") throw new Error(`APIMart task ${id} failed; check the billing record before retrying.`);
		if (recovered.state !== "saved") throw new GenerationPendingError(recovered);
		return recovered.images.slice(0, recovered.count).map((image) => image.file!);
		});
	} finally {
		if (opts.requestKey) activeGenerationRequests.delete(activeKey);
		await store.pruneIfDue().catch(() => undefined);
	}
}

export interface SyncGenerationOptions {
	prompt: string;
	resolution?: string;
	version?: "flare" | "sunburst";
	size?: string;
	quality?: string;
	n?: number;
	imageUrls?: string[];
	referenceInputs?: GenerationReferenceInput[];
	onReferenceDecision?: (request: ReferenceDecisionRequest, signal?: AbortSignal) => Promise<ReferenceDecision>;
	onReferenceWarning?: (warning: ReferenceWarning) => void;
	filename?: string;
	background?: "auto" | "opaque" | "transparent";
	output_format?: "png" | "jpeg" | "webp";
	output_compression?: number;
	onUsage?: (usage: ImageGenerationUsage, billing?: ImageGenerationBilling, receiptId?: string) => void;
	owner?: GenerationOwner;
	requestKey?: string;
	waitMs?: number;
	onTask?: (task: GenerationTask) => void;
	onParams?: (params: ReturnType<typeof generationRequestParams>) => void;
}

export async function generateWithSync(
	config: EffectiveGenConfig,
	opts: SyncGenerationOptions,
	signal?: AbortSignal,
): Promise<string[]> {
	const prov = config.providers[config.genProvider!];
	if (!prov) throw new Error(`Generation provider "${config.genProvider}" not found in image-generation.json`);
	// Reject invalid model/options before decoding large references; a bad option must not reach the image path.
	validateGenerationLimits({ ...config, genBackend: "sync" }, opts);
	const params = generationRequestParams({ ...config, genBackend: "sync" }, opts);
	const outputOptions = generationOutputOptions(config.genModelId!, opts, config.genProvider);
	const prepared = await prepareGenerationReferences({ ...config, genBackend: "sync" }, opts, signal);
	opts = { ...opts, imageUrls: prepared.imageUrls, referenceInputs: undefined };
	const apiKey = prov.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "";
	const baseUrl = prov.baseUrl.endsWith("/") ? prov.baseUrl : prov.baseUrl + "/";

	const startedAt = Date.now();
	opts.onParams?.(params);
	const { size, quality } = resolveGenParams(
		config.genModelId!,
		config.genSize,
		undefined,
		config.genQuality,
		opts.size,
		undefined,
		opts.quality,
		"sync",
		config.genProvider,
	);

	const headers: Record<string, string> = {};
	if (apiKey) headers.authorization = `Bearer ${apiKey}`;

	const readBilling = (res: Response): ImageGenerationBilling => {
		const isLaozhang = generationBillingProvider(prov.baseUrl) === "laozhang";
		const requestId = billingRequestId(res.headers.get("x-oneapi-request-id")) ?? billingRequestId(res.headers.get("x-request-id"));
		const reason = !isLaozhang ? "unsupported-provider" : !requestId ? "request-id-missing"
			: !process.env.PI_IMAGE_GEN_LAOZHANG_ACCESS_TOKEN ? "credentials-required" : "log-pending";
		return { status: reason === "log-pending" ? "pending" : "unavailable", currency: "USD", source: isLaozhang ? "laozhang-log" : undefined,
			requestId, startedAt, size, quality, requestedImages: opts.n ?? 1, reason };
	};

	const unobservedRequest = (error: unknown): never => {
		notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined), { currency: "USD", status: "unavailable", startedAt,
			source: generationBillingProvider(prov.baseUrl) === "laozhang" ? "laozhang-log" : undefined,
			 size, quality, requestedImages: opts.n ?? 1, reason: "request-id-missing" });
		throw error;
	};

	if (config.genModelId?.startsWith("gemini-") && generationBillingProvider(prov.baseUrl) === "laozhang") {
		const parts: Record<string, unknown>[] = [{ text: opts.prompt }];
		for (const ref of opts.imageUrls ?? []) {
			let image = ref;
			if (/^https?:\/\//i.test(ref)) {
				const timeout = AbortSignal.timeout(20_000);
				const response = await fetchGeneration(ref, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, "reference download", config.proxyUrl);
				if (!response.ok || Number(response.headers.get("content-length")) > 20 * 1024 * 1024) throw new Error("Gemini reference download failed or exceeds 20MB.");
				const reader = response.body?.getReader();
				if (!reader) throw new Error("Gemini reference download returned no body.");
				const chunks: Uint8Array[] = []; let length = 0;
				try {
					for (;;) {
						const { done, value } = await reader.read(); if (done) break;
						length += value.length;
						if (length > 20 * 1024 * 1024) { await reader.cancel(); throw new Error("Gemini reference exceeds 20MB."); }
						chunks.push(value);
					}
				} finally { reader.releaseLock(); }
				if (!length) throw new Error("Gemini reference is empty.");
				const bytes = Buffer.concat(chunks);
				image = `data:${response.headers.get("content-type")?.split(";")[0] ?? "image/png"};base64,${Buffer.from(bytes).toString("base64")}`;
			}
			const { bytes, mimeType } = dataUriToBytes(image);
			if (!bytes.length || bytes.length > 20 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp"].includes(mimeType)) throw new Error("Gemini references must be PNG, JPEG or WebP up to 20MB.");
			parts.push({ inlineData: { mimeType, data: Buffer.from(bytes).toString("base64") } });
		}
		const url = new URL(`/v1beta/models/${encodeURIComponent(config.genModelId)}:generateContent`, baseUrl);
		const res = await fetchGeneration(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, signal,
			body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseModalities: ["TEXT", "IMAGE"],
				imageConfig: { ...(params.size && params.size !== "auto" ? { aspectRatio: params.size } : {}), imageSize: params.resolution ?? "1K" } } }) }, "Gemini generation", config.proxyUrl).catch(unobservedRequest);
		const unparsed = (error: unknown): never => { if (res.ok) notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined), readBilling(res)); throw error; };
		const text = await res.text().catch(unparsed);
		if (!res.ok) throw new Error(`Gemini generation failed (${res.status}): ${text.slice(0, 300)}`);
		let json: any; try { json = JSON.parse(text); } catch (error) { return unparsed(error); }
		const images = (Array.isArray(json?.candidates) ? json.candidates : []).flatMap((candidate: any) => Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []).map((part: any) => part?.inlineData ?? part?.inline_data).filter((image: any) => typeof image?.data === "string" && image.data && typeof image.mimeType === "string" && image.mimeType.startsWith("image/"));
		notifyUsage(opts.onUsage, normalizeImageGenerationUsage({ input_tokens: json?.usageMetadata?.promptTokenCount, output_tokens: json?.usageMetadata?.candidatesTokenCount }, config.genModelId), { ...readBilling(res), resolution: params.resolution, returnedImages: images.length });
		if (!images.length) throw new Error("Gemini returned no image; check the billing record before retrying.");
		const files: string[] = [];
		for (const image of images.slice(0, opts.n ?? 1)) {
			const bytes = new Uint8Array(Buffer.from(image.data, "base64"));
			if (!bytes.length) throw new Error("Gemini returned an empty image.");
			files.push(await saveImageBytes(config.outputDir, opts.filename ?? "generated-image", bytes, sniffImageExt(bytes, ".png")));
		}
		return files;
	}

	// Edit mode (multipart) if imageUrls present
	if (opts.imageUrls?.length) {
		const form = new FormData();
		form.append("model", config.genModelId!);
		form.append("prompt", opts.prompt);
		form.append("n", String(opts.n ?? 1));
		if (size) form.append("size", size);
		if (quality) form.append("quality", quality);
		for (const [key, value] of Object.entries(outputOptions)) form.append(key, String(value));
		for (const [i, ref] of opts.imageUrls.entries()) {
			const { bytes, mimeType } = dataUriToBytes(ref);
			form.append(isOpenAiImagesModel(config.genModelId!, "sync", undefined, config.genProvider) ? "image[]" : "image", new Blob([bytes], { type: mimeType }), `image${i}${extForMime(mimeType)}`);
		}
		const editUrl = new URL("images/edits", baseUrl);
		try {
			const res = await fetchGeneration(editUrl, {
				method: "POST",
				headers,
				body: form,
				signal,
			}, "edit", config.proxyUrl).catch(unobservedRequest);
			return await parseOpenAiGenResponse(res, opts.n ?? 1, config.outputDir, opts.filename ?? "edited-image", opts.onUsage, signal, config.proxyUrl, readBilling(res));
		} catch (error) {
			throw wrapGenerationStage("image edit", editUrl, error);
		}
	}

	const payload: Record<string, unknown> = {
		model: config.genModelId,
		prompt: opts.prompt,
		n: opts.n ?? 1,
		size: size ?? (isOpenAiImagesModel(config.genModelId!, "sync", undefined, config.genProvider) ? "auto" : "1024x1024"),
		...(isOpenAiImagesModel(config.genModelId!, "sync", undefined, config.genProvider) ? {} : { response_format: "b64_json" }),
		...outputOptions,
	};
	if (quality) payload.quality = quality;
	headers["content-type"] = "application/json";

	const generationUrl = new URL("images/generations", baseUrl);
	try {
		const res = await fetchGeneration(generationUrl, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal,
		}, "generation", config.proxyUrl).catch(unobservedRequest);
		return await parseOpenAiGenResponse(res, opts.n ?? 1, config.outputDir, opts.filename ?? "generated-image", opts.onUsage, signal, config.proxyUrl, readBilling(res));
	} catch (error) {
		throw wrapGenerationStage("image generation", generationUrl, error);
	}
}

function chatCompletionImageUrl(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object") return undefined;
	const imageUrl = (value as { image_url?: unknown }).image_url;
	if (typeof imageUrl === "string") return imageUrl;
	return imageUrl && typeof imageUrl === "object" && typeof (imageUrl as { url?: unknown }).url === "string"
		? (imageUrl as { url: string }).url : undefined;
}

/**
 * CPA's Gemini image models use its OpenAI-compatible chat endpoint rather
 * than the OpenAI Images API. CPA returns generated images in
 * choices[].message.images[].image_url; supported Gemini image controls are
 * translated to the chat endpoint's image_config fields.
 */
export async function generateWithChatCompletions(
	config: EffectiveGenConfig,
	opts: SyncGenerationOptions,
	signal?: AbortSignal,
): Promise<string[]> {
	const prov = config.providers[config.genProvider!];
	if (!prov) throw new Error(`Generation provider "${config.genProvider}" not found in image-generation.json`);
	validateGenerationLimits({ ...config, genBackend: "chat-completions" }, opts);
	const params = generationRequestParams({ ...config, genBackend: "chat-completions" }, opts);
	void generationOutputOptions(config.genModelId!, opts, config.genProvider);
	if (params.quality) throw new Error("CPA chat-completions image generation does not support quality; clear quality before retrying.");
	const imageConfig = {
		...(params.size && params.size !== "auto" ? { aspect_ratio: params.size } : {}),
		...(params.resolution ? { image_size: params.resolution } : {}),
	};
	const prepared = await prepareGenerationReferences({ ...config, genBackend: "chat-completions" }, opts, signal);
	opts = { ...opts, imageUrls: prepared.imageUrls, referenceInputs: undefined };
	const apiKey = prov.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "";
	const baseUrl = prov.baseUrl.endsWith("/") ? prov.baseUrl : prov.baseUrl + "/";
	const requestUrl = new URL("chat/completions", baseUrl);
	const startedAt = Date.now();
	const billing: ImageGenerationBilling = {
		status: "unavailable", currency: "USD", startedAt, requestedImages: opts.n ?? 1, reason: "unsupported-provider",
	};
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (apiKey) headers.authorization = `Bearer ${apiKey}`;
	const content = opts.imageUrls?.length
		? [{ type: "text", text: opts.prompt }, ...opts.imageUrls.map((url) => ({ type: "image_url", image_url: { url } }))]
		: opts.prompt;
	const payload = {
		model: config.genModelId,
		messages: [{ role: "user", content }],
		...(Object.keys(imageConfig).length ? { image_config: imageConfig } : {}),
	};
	opts.onParams?.(params);
	try {
		const res = await fetchGeneration(requestUrl, { method: "POST", headers, body: JSON.stringify(payload), signal }, "generation", config.proxyUrl);
		const text = await res.text().catch((error) => {
			if (res.ok) notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined, config.genModelId), billing);
			throw error;
		});
		if (!res.ok) throw new Error(`CPA chat completions failed (${res.status}): ${text.slice(0, 300)}`);
		let json: any;
		try { json = text ? JSON.parse(text) : {}; }
		catch (error) {
			notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined, config.genModelId), billing);
			throw error;
		}
		const imageUrls = (Array.isArray(json?.choices) ? json.choices : [])
			.flatMap((choice: any) => Array.isArray(choice?.message?.images) ? choice.message.images : [])
			.map(chatCompletionImageUrl)
			.filter((url: unknown): url is string => typeof url === "string" && (/^data:image\//i.test(url) || /^https?:\/\//i.test(url)));
		notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined, config.genModelId), { ...billing, returnedImages: imageUrls.length });
		if (!imageUrls.length) throw new Error("CPA chat completions returned no image in choices[].message.images.");
		const files: string[] = [];
		for (const imageUrl of imageUrls.slice(0, opts.n ?? 1)) {
			if (/^data:/i.test(imageUrl)) {
				const { bytes } = dataUriToBytes(imageUrl);
				if (!bytes.length) throw new Error("CPA returned an empty image.");
				try { files.push(await saveImageBytes(config.outputDir, opts.filename ?? (opts.imageUrls?.length ? "edited-image" : "generated-image"), bytes, sniffImageExt(bytes, ".png"))); }
				catch (error) { throw new GenerationStageError("image file save", "local output directory", error); }
			} else {
				files.push(await downloadToFile(imageUrl, config.outputDir, opts.filename ?? (opts.imageUrls?.length ? "edited-image" : "generated-image"), signal, config.proxyUrl));
			}
		}
		return files;
	} catch (error) {
		throw wrapGenerationStage(opts.imageUrls?.length ? "image edit" : "image generation", requestUrl, error);
	}
}

async function parseOpenAiGenResponse(res: Response, count: number, dir: string, prefix: string,
	onUsage?: (usage: ImageGenerationUsage, billing?: ImageGenerationBilling) => void, signal?: AbortSignal, proxyUrl?: string, billing?: ImageGenerationBilling): Promise<string[]> {
	const text = await res.text().catch((error) => {
		if (res.ok) notifyUsage(onUsage, normalizeImageGenerationUsage(undefined), billing);
		throw error;
	});
	let json: any = {};
	try { json = JSON.parse(text); } catch {}
	if (!res.ok) {
		throw new Error(`Generation failed (${res.status}): ${text.slice(0, 300)}`);
	}
	// Preserve charged usage even if decoding or writing the returned image fails.
	const data = Array.isArray(json.data) ? json.data : [];
	notifyUsage(onUsage, normalizeImageGenerationUsage(json.usage), billing ? { ...billing, returnedImages: data.length } : undefined);
	if (data.length === 0) throw new Error("No image data returned from provider");

	const out: string[] = [];
	for (const item of data.slice(0, count)) {
		if (item.b64_json) {
			try {
				const bytes = new Uint8Array(Buffer.from(item.b64_json, "base64"));
				const ext = sniffImageExt(bytes, ".png");
				out.push(await saveImageBytes(dir, prefix, bytes, ext));
			} catch (error) {
				throw new GenerationStageError("image file save", "local output directory", error);
			}
		} else if (item.url) {
			try {
				out.push(await downloadToFile(item.url, dir, prefix, signal, proxyUrl));
			} catch (error) {
				throw wrapGenerationStage("image result download", item.url, error);
			}
		}
	}
	return out;
}
