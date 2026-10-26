import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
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
	onUsage: ((usage: ImageGenerationUsage, billing?: ImageGenerationBilling) => void) | undefined,
	usage: ImageGenerationUsage,
	billing?: ImageGenerationBilling,
): void {
	try { onUsage?.(usage, billing); } catch { /* Ledger failures must not mask generation errors or saved images. */ }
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

export type GenerationBackend = "sync" | "async-task";

export interface GenProviderConfig {
	baseUrl: string;
	apiKey?: string;
	models?: (string | { id?: string; name?: string })[];
}

export interface GenConfigFile {
	outputDir?: string;
	defaultProvider?: string;
	defaultModelId?: string;
	defaultBackend?: GenerationBackend;
	providers?: Record<string, GenProviderConfig>;
}

export interface EffectiveGenConfig {
	genEnabled: "on" | "off";
	genProvider?: string;
	genModelId?: string;
	genBackend?: GenerationBackend;
	genSize?: string;
	genResolution?: string;
	genQuality?: "auto" | "low" | "medium" | "high" | "xhigh" | "max";
	proxyUrl?: string;
	outputDir: string;
	providers: Record<string, GenProviderConfig>;
}

export type GenerationAction = "generate" | "edit";
export type GenerationReferenceMode = "none" | "auto_current" | "all_current" | "selected_current";
export type GenerationReference = { data: string; mimeType: string } | { path: string };

export interface GenerationCapabilities {
	backends: readonly GenerationBackend[];
	ratios?: readonly string[];
	pixelSizes?: readonly string[];
	resolutions?: readonly string[];
	qualities?: readonly string[];
	maxImages?: number;
	maxReferences?: number;
	maxReferenceBytes?: number;
}

export interface GenerationAdjustment {
	parameter: "size" | "resolution" | "quality";
	requested: string;
	resolved?: string;
}

export interface ResolvedGenerationParams {
	size?: string;
	resolution?: string;
	quality?: string;
	adjustments: GenerationAdjustment[];
}

// ── Capability Table ───────────────────────────────────────────────────────
// Sources: OpenAI image-generation guide, APIMart and laozhang docs (2026-10-26).
const GPT_IMAGE_25: GenerationCapabilities = {
	backends: ["sync", "async-task"],
	pixelSizes: ["auto", "1024x1024", "1536x1024", "1024x1536", "2048x2048", "2048x1152", "3840x2160", "2160x3840"],
	qualities: ["auto", "low", "medium", "high", "xhigh", "max"],
};

function isGptImage25(modelId: string): boolean {
	return modelId === "gpt-image-2.5-sunburst" || modelId === "gpt-image-2.5-flare";
}

export const GEN_CAPABILITIES: Record<string, GenerationCapabilities> = {
	"gpt-image-2.5-sunburst": GPT_IMAGE_25,
	"gpt-image-2.5-flare": GPT_IMAGE_25,
	"gpt-image-2": {
		backends: ["async-task"], maxImages: 1, maxReferences: 15,
		ratios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5", "16:9", "9:16", "2:1", "1:2", "3:1", "1:3", "21:9", "9:21"],
		resolutions: ["1k", "2k", "4k"],
		qualities: [],
	},
	"gpt-image-2-official": {
		backends: ["async-task"], maxImages: 4, maxReferences: 16,
		ratios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5", "16:9", "9:16", "2:1", "1:2", "3:1", "1:3", "21:9", "9:21"],
		resolutions: ["1k", "2k", "4k"],
		qualities: ["auto", "low", "medium", "high"],
	},
	"gpt-image-2-vip": {
		backends: ["sync"],
		pixelSizes: ["1024x1024", "2048x2048", "3840x2160"],
		qualities: ["low", "medium", "high"],
	},
	"gemini-3.1-flash-image-preview": {
		backends: ["async-task"], maxImages: 1, maxReferences: 14, maxReferenceBytes: 10 * 1024 * 1024,
		ratios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "5:4", "4:5", "21:9", "1:4", "4:1", "1:8", "8:1"],
		resolutions: ["0.5K", "1K", "2K", "4K"],
		qualities: [],
	},
	"gemini-3.1-flash-lite-image": {
		backends: ["async-task"], maxImages: 4, maxReferences: 14,
		ratios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "5:4", "4:5", "21:9"],
		resolutions: ["1K"],
		qualities: [],
	},
	"gemini-3-pro-image-preview": {
		backends: ["async-task"], maxImages: 1, maxReferences: 14,
		ratios: ["auto", "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
		resolutions: ["1K", "2K", "4K"],
		qualities: [],
	},
};

export function generationCapabilities(backend: GenerationBackend, modelId: string): GenerationCapabilities | undefined {
	const cap = GEN_CAPABILITIES[modelId];
	if (!cap || !cap.backends.includes(backend)) return undefined;
	return isGptImage25(modelId) && backend === "async-task"
		? { ...cap, pixelSizes: undefined, ratios: GEN_CAPABILITIES["gpt-image-2"].ratios, resolutions: ["1k", "2k", "4k"] }
		: cap;
}

function matchingCapabilityValue(value: string, supported: readonly string[] | undefined): string | undefined {
	return supported?.find((candidate) => candidate === value || candidate.toLowerCase() === value.toLowerCase());
}

export function resolveGenParams(
	modelId: string,
	configSize: string | undefined,
	configResolution: string | undefined,
	configQuality: string | undefined,
	optsSize?: string,
	optsResolution?: string,
	optsQuality?: string,
	backend: GenerationBackend = "async-task",
): ResolvedGenerationParams {
	let size = configSize ?? optsSize;
	let resolution = configResolution ?? optsResolution;
	let quality = configQuality ?? optsQuality;
	const adjustments: GenerationAdjustment[] = [];
	const cap = generationCapabilities(backend, modelId);
	if (!cap) return { size, resolution, quality, adjustments };

	if (size) {
		// A model switch can leave a ratio default inherited from the async backend.
		if (backend === "sync" && isGptImage25(modelId) && configSize !== undefined && /^\d+:\d+$/.test(size)) {
			adjustments.push({ parameter: "size", requested: size, resolved: "auto" });
			size = "auto";
		}
		const supported = cap.ratios ?? cap.pixelSizes;
		const matched = matchingCapabilityValue(size, supported);
		if (matched) {
			size = matched;
		} else if (["gpt-image-2", "gpt-image-2-official"].includes(modelId) && /^\d+x\d+$/.test(size)) {
			const [width, height] = size.split("x").map(Number);
			if (!width || !height || Math.max(width, height) > 3840 || width * height > 8294400) throw new Error("GPT Image 2 pixel size exceeds the provider bounds.");
		} else if (isGptImage25(modelId)) {
			const dimensions = /^(\d+)x(\d+)$/.exec(size);
			const width = Number(dimensions?.[1]);
			const height = Number(dimensions?.[2]);
			if (!dimensions || width % 16 !== 0 || height % 16 !== 0
				|| Math.max(width, height) > 3840 || Math.min(width, height) <= 0
				|| Math.max(width, height) / Math.min(width, height) > 3
				|| width * height < 655360 || width * height > 8294400) {
				throw new Error("GPT Image 2.5 size must be auto or WIDTHxHEIGHT: multiples of 16, edges <=3840, aspect ratio <=3:1, 655360–8294400 pixels.");
			}
		} else {
			const fallback = cap.ratios?.[0] ?? cap.pixelSizes?.[0];
			adjustments.push(fallback
				? { parameter: "size", requested: size, resolved: fallback }
				: { parameter: "size", requested: size });
			size = fallback;
		}
	}
	if (resolution) {
		const matched = matchingCapabilityValue(resolution, cap.resolutions);
		if (matched) {
			resolution = matched;
		} else {
			const fallback = cap.resolutions?.[0];
			adjustments.push(fallback
				? { parameter: "resolution", requested: resolution, resolved: fallback }
				: { parameter: "resolution", requested: resolution });
			resolution = fallback;
		}
	}
	if (quality) {
		const matched = matchingCapabilityValue(quality, cap.qualities);
		if (matched) {
			quality = matched;
		} else {
			adjustments.push({ parameter: "quality", requested: quality });
			quality = undefined;
		}
	}
	return { size, resolution, quality, adjustments };
}

// ── Paths & Config ─────────────────────────────────────────────────────────

export const DEFAULT_OUTPUT_DIR = "~/Downloads/pi-generated/Pictures";
export const MAX_GEN_CALLS_PER_TURN = 5;

export function expandLeadingTilde(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
	return p;
}

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR
		? expandLeadingTilde(process.env.PI_CODING_AGENT_DIR)
		: join(homedir(), ".pi", "agent");
}

function readJsonSafe<T = Record<string, unknown>>(path: string): T {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return {} as T;
	}
}

/**
 * Load effective image generation configuration from:
 * 1. Global image-generation.json (~/.pi/agent/image-generation.json)
 * 2. Global multimodal-proxy.json, with the shared file taking precedence for genEnabled
 * 3. Project-scoped override (<cwd>/.pi/image-generation.json or <cwd>/.pi/multimodal-proxy.json)
 * 4. Session custom entry ("vision-proxy-config" or "image-generation-config")
 */
export function resolveEffectiveConfig(
	entries: unknown[],
	cwd: string,
): EffectiveGenConfig {
	const agentDir = getAgentDir();
	const localPath = join(agentDir, "image-generation.local.json");
	let proxyUrl: string | undefined;
	if (existsSync(localPath)) {
		let local: unknown;
		try { local = JSON.parse(readFileSync(localPath, "utf8")); }
		catch { throw new Error("Cannot read valid image-generation.local.json."); }
		const value = (local as { proxyUrl?: unknown } | null)?.proxyUrl;
		if (value !== undefined) {
			try {
				if (typeof value !== "string") throw new Error();
				const url = new URL(value);
				if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) throw new Error();
				proxyUrl = value;
			} catch { throw new Error("proxyUrl in image-generation.local.json must be an HTTP(S) proxy URL without a path, query or fragment."); }
		}
	}
	const globalGenFile = readJsonSafe<GenConfigFile>(join(agentDir, "image-generation.json"));
	const globalLegacyFile = readJsonSafe<Record<string, unknown>>(join(agentDir, "multimodal-proxy.json"));
	const sharedLegacyFile = readJsonSafe<Record<string, unknown>>(join(agentDir, "multimodal-proxy.shared.json"));

	// Project overrides
	const projectGenFile = readJsonSafe<GenConfigFile>(join(cwd, ".pi", "image-generation.json"));
	const projectLegacyFile = readJsonSafe<Record<string, unknown>>(join(cwd, ".pi", "multimodal-proxy.json"));

	// Find last session entry
	let sessionCfg: Record<string, unknown> = {};
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as { type?: string; customType?: string; data?: unknown } | null;
		if (
			e && e.type === "custom" &&
			(e.customType === "vision-proxy-config" || e.customType === "image-generation-config" || e.customType === "image-gen-config") &&
			e.data && typeof e.data === "object"
		) {
			sessionCfg = e.data as Record<string, unknown>;
			break;
		}
	}

	// Providers pool
	const providers: Record<string, GenProviderConfig> = {
		...(globalGenFile.providers ?? {}),
		...(projectGenFile.providers ?? {}),
	};

	// Output dir resolution (project > global > default)
	const rawOutputDir =
		(typeof projectGenFile.outputDir === "string" && projectGenFile.outputDir.trim()) ||
		(typeof projectLegacyFile.outputDir === "string" && projectLegacyFile.outputDir.trim()) ||
		(typeof globalGenFile.outputDir === "string" && globalGenFile.outputDir.trim()) ||
		DEFAULT_OUTPUT_DIR;
	const outputDir = resolve(cwd, expandLeadingTilde(rawOutputDir));

	// Model & Provider resolution
	const genProvider = (sessionCfg.genProvider as string)
		?? globalGenFile.defaultProvider
		?? (globalLegacyFile.genProvider as string);

	const genModelId = (sessionCfg.genModelId as string)
		?? globalGenFile.defaultModelId
		?? (globalLegacyFile.genModelId as string);

	// APIMart uses its task protocol even when the model also has a native sync API.
	let genBackend = genProvider === "apimart" ? "async-task" : (sessionCfg.genBackend as GenerationBackend);
	if (!genBackend && genModelId && GEN_CAPABILITIES[genModelId]?.backends?.length) {
		genBackend = GEN_CAPABILITIES[genModelId].backends[0];
	}
	if (!genBackend) {
		genBackend = globalGenFile.defaultBackend
			?? (globalLegacyFile.genBackend as GenerationBackend);
	}

	if ((genBackend as string) === "apimart") genBackend = "async-task";
	if ((genBackend as string) === "registry") genBackend = "sync";
	if (!genBackend) {
		genBackend = genProvider === "apimart" ? "async-task" : "sync";
	}

	// Switch state: session > shared default > local default > off.
	const defaultGenEnabled = sharedLegacyFile.genEnabled !== undefined
		? sharedLegacyFile.genEnabled
		: globalLegacyFile.genEnabled;
	let genEnabled: "on" | "off" = "off";
	if (sessionCfg.genEnabled === "on" || sessionCfg.genEnabled === "off") {
		genEnabled = sessionCfg.genEnabled;
	} else if (defaultGenEnabled === "on") {
		genEnabled = "on";
	}

	// Size, resolution, quality
	const unsets = Array.isArray(sessionCfg.genOptionsUnset) ? (sessionCfg.genOptionsUnset as string[]) : [];
	const genSize = unsets.includes("size")
		? undefined
		: (sessionCfg.genSize as string) ?? (globalLegacyFile.genSize as string);
	const genResolution = unsets.includes("resolution")
		? undefined
		: (sessionCfg.genResolution as string) ?? (globalLegacyFile.genResolution as string);
	const genQuality = unsets.includes("quality")
		? undefined
		: (sessionCfg.genQuality as EffectiveGenConfig["genQuality"]) ?? (globalLegacyFile.genQuality as any);

	return {
		genEnabled,
		genProvider,
		genModelId,
		genBackend,
		genSize,
		genResolution,
		genQuality,
		proxyUrl,
		outputDir,
		providers,
	};
}

// ── Image Encoding & Reference Helpers ─────────────────────────────────────

export function dataUriToBytes(dataUri: string): { bytes: Uint8Array<ArrayBuffer>; mimeType: string } {
	const m = /^data:([^;,]+);base64,(.+)$/s.exec(dataUri);
	if (!m) throw new Error("Invalid data URI");
	return {
		bytes: new Uint8Array(Buffer.from(m[2]!, "base64")),
		mimeType: m[1]!.trim(),
	};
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

export async function localImageToDataUri(filePath: string, cwd: string): Promise<string> {
	const fullPath = resolve(cwd, expandLeadingTilde(filePath));
	const info = await stat(fullPath);
	if (!info.isFile()) throw new Error("Reference image must be a regular file.");
	if (info.size > 50 * 1024 * 1024) throw new Error("Reference image exceeds the 50 MB limit.");
	const bytes = await readFile(fullPath);
	const ext = sniffImageExt(bytes, "");
	if (!ext) throw new Error("Unsupported reference image format: expected PNG, JPEG, WebP, GIF, or BMP.");
	const mime = mimeForExt(ext);
	return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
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
		onUsage(usage: ImageGenerationUsage, billing?: ImageGenerationBilling) {
			const key = billing?.taskId ?? "request";
			const receipt: GenerationReceipt = { id: receipts.get(key)?.id ?? "image-generation:" + randomUUID(),
				provider: config.genProvider!, model: config.genModelId!, usage,
				...(billing ? { billing: { ...billing, ...(toolCallId ? { toolCallId } : {}) } } : {}) };
			receipts.set(key, receipt);
			const persistenceError = recordGenerationUsage(appendEntry, config, usage, receipt.billing, receipt.id);
			if (persistenceError) usagePersistenceErrors.push(persistenceError);
		},
	};
}

function validateGenerationLimits(config: EffectiveGenConfig, opts: SyncGenerationOptions): void {
	const cap = generationCapabilities(config.genBackend ?? "sync", config.genModelId!);
	const count = opts.n ?? 1;
	const max = cap?.maxImages ?? 4;
	if (!Number.isInteger(count) || count < 1 || count > max) throw new Error(config.genModelId + " accepts n=1" + (max > 1 ? "–" + max : "") + ".");
	const maxReferences = cap?.maxReferences ?? (isGptImage25(config.genModelId!) ? 16 : 15);
	if ((opts.imageUrls?.length ?? 0) > maxReferences) throw new Error(config.genModelId + " accepts at most " + maxReferences + " reference images.");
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

function generationOutputOptions(modelId: string, opts: SyncGenerationOptions): Record<string, string | number> {
	if (opts.output_compression !== undefined && (
		!Number.isInteger(opts.output_compression) || opts.output_compression < 0 || opts.output_compression > 100
	)) {
		throw new Error("output_compression must be an integer from 0 to 100.");
	}
	if (opts.background === "transparent" && opts.output_format === "jpeg") {
		throw new Error("Transparent backgrounds require png or webp output.");
	}
	if (!isGptImage25(modelId)) {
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

export async function generateWithAsyncTask(
	config: EffectiveGenConfig,
	opts: SyncGenerationOptions & { resolution?: string },
	signal?: AbortSignal,
): Promise<string[]> {
	const prov = config.providers[config.genProvider!];
	if (!prov) throw new Error(`Generation provider "${config.genProvider}" not found in image-generation.json`);
	const apiKey = prov.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "";
	const baseUrl = prov.baseUrl.endsWith("/") ? prov.baseUrl : prov.baseUrl + "/";

	validateGenerationLimits({ ...config, genBackend: "async-task" }, opts);
	const startedAt = Date.now();
	const { size, resolution, quality } = resolveGenParams(
		config.genModelId!,
		config.genSize,
		config.genResolution,
		config.genQuality,
		opts.size,
		opts.resolution,
		opts.quality,
		"async-task",
	);

	const payload: Record<string, unknown> = {
		model: config.genModelId,
		prompt: opts.prompt,
		...generationOutputOptions(config.genModelId!, opts),
	};
	if (size) payload.size = size;
	if (resolution) payload.resolution = resolution;
	if (quality) payload.quality = quality;
	if (opts.n && opts.n > 1) payload.n = opts.n;

	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (apiKey) headers.authorization = `Bearer ${apiKey}`;

	if (opts.imageUrls?.length) {
		const maxBytes = generationCapabilities("async-task", config.genModelId!)?.maxReferenceBytes ?? 20 * 1024 * 1024;
		const references: string[] = [];
		for (const [index, ref] of opts.imageUrls.entries()) {
			if (/^https?:\/\//i.test(ref)) { references.push(ref); continue; }
			const { bytes, mimeType } = dataUriToBytes(ref);
			if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) {
				throw new Error("APIMart reference upload format must be PNG, JPEG, WebP, or GIF.");
			}
			if (bytes.length === 0 || bytes.length > maxBytes) {
				throw new Error(`APIMart reference upload must be non-empty and at most ${maxBytes / 1024 / 1024} MB.`);
			}
			const uploadUrl = new URL("uploads/images", baseUrl);
			try {
				const form = new FormData();
				form.append("file", new Blob([bytes], { type: mimeType }), `reference${index}${extForMime(mimeType)}`);
				const upload = await fetchGeneration(uploadUrl, {
					method: "POST", headers: { authorization: headers.authorization ?? "" }, body: form, signal,
				}, "reference upload", config.proxyUrl);
				const text = await upload.text();
				let json: any = {};
				try { json = text ? JSON.parse(text) : {}; } catch {}
				if (!upload.ok) throw new Error(`APIMart reference upload failed (${upload.status}): ${text.slice(0, 300)}`);
				const url = json.url ?? json.data?.url;
				if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new Error("APIMart upload returned no valid HTTP(S) URL.");
				references.push(url);
			} catch (error) {
				throw wrapGenerationStage("APIMart reference upload", uploadUrl, error);
			}
		}
		payload.image_urls = references;
	}

	const submitUrl = `${baseUrl}images/generations`;
	let submitJson: any = {};
	try {
		const submitRes = await fetchGeneration(submitUrl, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal,
		}, "task submission", config.proxyUrl);
		const submitText = await submitRes.text();
		try { submitJson = submitText ? JSON.parse(submitText) : {}; } catch {}
		if (!submitRes.ok) {
			throw new Error(`APIMart submit failed (${submitRes.status}): ${submitText.slice(0, 300)}`);
		}
	} catch (error) {
		notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined), { status: "unavailable", currency: "USD", startedAt, reason: "request-id-missing", size, resolution, quality, requestedImages: opts.n ?? 1 });
		throw wrapGenerationStage("APIMart task submission", submitUrl, error);
	}

	const submitted = Array.isArray(submitJson.data) ? submitJson.data : [submitJson.data ?? submitJson];
	const taskIds = [...new Set(submitted.map((item: any) => billingRequestId(item?.task_id ?? item?.id)).filter(Boolean))] as string[];
	if (taskIds.length === 0) {
		notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined), { status: "unavailable", currency: "USD", startedAt, reason: "request-id-missing" });
		throw new Error("APIMart submit: no task_id in response");
	}
	const knownProvider = generationBillingProvider(prov.baseUrl) === "apimart";
	const contexts = taskIds.map((taskId): ImageGenerationBilling => ({ status: knownProvider ? "pending" : "unavailable",
		source: knownProvider ? "apimart-task" : undefined, currency: "USD", taskId, startedAt, size, resolution, quality,
		requestedImages: taskIds.length > 1 ? 1 : opts.n ?? 1, reason: knownProvider ? "task-pending" : "unsupported-provider" }));
	for (const context of contexts) notifyUsage(opts.onUsage, normalizeImageGenerationUsage(undefined), context);
	const urls: string[] = [];
	for (const context of contexts) {
		const deadline = Date.now() + 180000;
		let completed = false;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error("APIMart task " + context.taskId + " aborted; billing will be reconciled without resubmitting.");
			const taskUrl = new URL("tasks/" + encodeURIComponent(context.taskId!), baseUrl);
			taskUrl.searchParams.set("language", "en");
			try {
				const pollRes = await fetchGeneration(taskUrl, { headers: { authorization: headers.authorization ?? "" }, signal }, "task polling", config.proxyUrl);
				if (!pollRes.ok) throw new Error("APIMart task query failed (" + pollRes.status + ")");
				const task: any = await pollRes.json();
				const data = task.data && typeof task.data === "object" ? task.data : task;
				if (data.id && data.id !== context.taskId) throw new Error("APIMart task response identity mismatch; billing remains pending.");
				const status = String(data.status ?? "");
				const images = data.result?.images ?? [];
				const resultUrls = images.flatMap((entry: any) => Array.isArray(entry?.url) ? entry.url : [entry?.url]).filter((url: unknown) => typeof url === "string");
				const terminal = ["completed", "success", "failed", "error", "canceled", "cancelled"].includes(status);
				if (terminal || resultUrls.length > 0) {
					const billing = knownProvider ? apimartTaskBilling(data, { ...context, returnedImages: resultUrls.length })
						: { ...context, returnedImages: resultUrls.length };
					notifyUsage(opts.onUsage, normalizeImageGenerationUsage(data.usage, config.genModelId), billing);
					if (["failed", "error", "canceled", "cancelled"].includes(status)) throw new Error("APIMart task " + context.taskId + " " + status + "; check the billing record before retrying.");
					if (resultUrls.length === 0) throw new Error("APIMart task " + context.taskId + " completed but no image URLs found");
					urls.push(...resultUrls);
					completed = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 2000));
			} catch (error) {
				throw wrapGenerationStage("APIMart task polling", taskUrl, error);
			}
		}
		if (!completed) throw new Error("APIMart task " + context.taskId + " timed out; billing is pending. Do not resubmit automatically.");
	}
	const prefix = opts.filename ?? "generated-image";
	const out: string[] = [];
	for (const u of urls.slice(0, opts.n ?? 1)) {
		try {
			out.push(await downloadToFile(u, config.outputDir, prefix, signal, config.proxyUrl));
		} catch (error) {
			throw wrapGenerationStage("APIMart result download", u, error);
		}
	}
	return out;
}

export interface SyncGenerationOptions {
	prompt: string;
	size?: string;
	quality?: string;
	n?: number;
	imageUrls?: string[];
	filename?: string;
	background?: "auto" | "opaque" | "transparent";
	output_format?: "png" | "jpeg" | "webp";
	output_compression?: number;
	onUsage?: (usage: ImageGenerationUsage, billing?: ImageGenerationBilling) => void;
}

export async function generateWithSync(
	config: EffectiveGenConfig,
	opts: SyncGenerationOptions,
	signal?: AbortSignal,
): Promise<string[]> {
	const prov = config.providers[config.genProvider!];
	if (!prov) throw new Error(`Generation provider "${config.genProvider}" not found in image-generation.json`);
	const apiKey = prov.apiKey || process.env.PI_IMAGE_GEN_API_KEY || "";
	const baseUrl = prov.baseUrl.endsWith("/") ? prov.baseUrl : prov.baseUrl + "/";

	validateGenerationLimits({ ...config, genBackend: "sync" }, opts);
	const startedAt = Date.now();
	const { size, quality } = resolveGenParams(
		config.genModelId!,
		config.genSize,
		undefined,
		config.genQuality,
		opts.size,
		undefined,
		opts.quality,
		"sync",
	);

	const outputOptions = generationOutputOptions(config.genModelId!, opts);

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
			form.append(isGptImage25(config.genModelId!) ? "image[]" : "image", new Blob([bytes], { type: mimeType }), `image${i}${extForMime(mimeType)}`);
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
		size: size ?? (isGptImage25(config.genModelId!) ? "auto" : "1024x1024"),
		...(isGptImage25(config.genModelId!) ? {} : { response_format: "b64_json" }),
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
