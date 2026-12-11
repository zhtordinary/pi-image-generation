import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

export const IMAGE_GENERATION_CONFIG_API_VERSION = 1;

export type GenerationBackend = "sync" | "async-task" | "chat-completions";
export type GenerationProtocol = "openai-images" | "apimart-images" | "chat-completions";
export type PublicPricingUnit = "image" | "call" | "million-tokens";

export interface PublicPricingRow {
	name: string;
	amount: number;
	unit?: PublicPricingUnit;
}

export interface PublicPricingFallback {
	unit: PublicPricingUnit;
	rows: readonly PublicPricingRow[];
	source: string;
	sourceUrl?: string;
	effectiveAt?: string;
}

export function isGenerationBackend(value: unknown): value is GenerationBackend {
	return value === "sync" || value === "async-task" || value === "chat-completions";
}

export function isGenerationProtocol(value: unknown): value is GenerationProtocol {
	return value === "openai-images" || value === "apimart-images" || value === "chat-completions";
}

export interface GenModelCatalogConfig extends Partial<GenerationCapabilities> {
	id?: string;
	name?: string;
}

export interface GenProviderConfig {
	baseUrl: string;
	apiKey?: string;
	/** Provider request protocol. Omitted values keep the legacy sync/async inference. */
	backend?: GenerationBackend;
	models?: (string | (GenModelCatalogConfig & { id: string }))[];
}

export interface GenConfigFile {
	outputDir?: string;
	defaultProvider?: string;
	defaultModelId?: string;
	defaultBackend?: GenerationBackend;
	modelProtocols?: Record<string, GenerationProtocol>;
	/** Manual public-price fallback keyed by `provider/model`; upstream quotes always win. */
	publicPricing?: Record<string, PublicPricingFallback>;
	providers?: Record<string, GenProviderConfig>;
	models?: Record<string, GenModelCatalogConfig> | (GenModelCatalogConfig & { id: string })[];
}

export interface GenerationOwner {
	project: string;
	sessionId?: string;
}

export interface EffectiveGenConfig {
	genEnabled: "on" | "off";
	genProvider?: string;
	genModelId?: string;
	genBackend?: GenerationBackend;
	genSize?: string;
	genResolution?: string;
	genQuality?: "auto" | "low" | "medium" | "high" | "xhigh" | "max";
	genVersion?: "flare" | "sunburst";
	proxyUrl?: string;
	outputDir: string;
	outputDirGlobal?: string;
	outputDirProject?: string;
	providers: Record<string, GenProviderConfig>;
	taskDir?: string;
	parameterSources?: Record<string, string>;
}

export type GenerationAction = "generate" | "edit";
export type GenerationReferenceMode = "none" | "auto_current" | "all_current" | "selected_current";
export type GenerationReference = { data: string; mimeType: string } | { path: string };

export interface GenerationCapabilities {
	note?: string;
	protocol?: GenerationProtocol;
	backends: readonly GenerationBackend[];
	ratios?: readonly string[];
	pixelSizes?: readonly string[];
	resolutions?: readonly string[];
	qualities?: readonly string[];
	versions?: readonly string[];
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
	version?: string;
	size?: string;
	resolution?: string;
	quality?: string;
	adjustments: GenerationAdjustment[];
}

// ── Capability Table ───────────────────────────────────────────────────────
// Sources: OpenAI image-generation guide, APIMart and laozhang docs (2026-10-26).
const GPT_IMAGE_OPENAI: GenerationCapabilities = {
	protocol: "openai-images",
	backends: ["sync", "async-task"],
	pixelSizes: ["auto", "1024x1024", "1536x1024", "1024x1536", "2048x2048", "2048x1152", "3840x2160", "2160x3840"],
	qualities: ["auto", "low", "medium", "high", "xhigh", "max"],
	maxImages: 4, maxReferences: 16,
	note: "OpenAI Images API；自定义像素尺寸，超过 2560×1440 总像素为实验性输出；按实际 token 计费",
};
const GPT_IMAGE_26: GenerationCapabilities = { ...GPT_IMAGE_OPENAI, backends: ["sync"] };

export const GEN_CAPABILITIES: Record<string, GenerationCapabilities> = {
	"gpt-image-2.5-sunburst": { ...GPT_IMAGE_OPENAI, note: `高质量与精确编辑 · ${GPT_IMAGE_OPENAI.note}` },
	"gpt-image-2.5-flare": { ...GPT_IMAGE_OPENAI, note: `快速日常生图 · ${GPT_IMAGE_OPENAI.note}` },
	"gpt-image-2.6-sunburst": { ...GPT_IMAGE_26, note: `高质量与精确编辑 · ${GPT_IMAGE_26.note}` },
	"gpt-image-2.6-flare": { ...GPT_IMAGE_26, note: `快速日常生图 · ${GPT_IMAGE_26.note}` },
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
		note: "老张默认分组 VIP 线路 · size 按像素；供应商 2026-10-23 公告：成功率不稳定，短期内难以恢复",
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
		note: "仅 1K；本线路按实际 token 计费，与 Lite-ext 固定单张报价不同",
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

// Model contracts contain no rates; public provider quotes own all prices.
const STANDARD_IMAGE: GenerationCapabilities = {
	backends: ["async-task"], maxImages: 1, maxReferences: 10, qualities: [],
	ratios: ["auto", "1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "2:1", "1:2", "21:9"],
	resolutions: ["1K", "2K", "4K"],
};
const NANO_21: GenerationCapabilities = { ...GEN_CAPABILITIES["gemini-3.1-flash-image-preview"],
	backends: ["sync", "async-task"], resolutions: ["1K", "2K", "4K"], maxImages: 4, maxReferenceBytes: 20 * 1024 * 1024 };
const FLUX_3: GenerationCapabilities = { ...STANDARD_IMAGE,
	ratios: ["auto", "21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2", "9:21"],
	resolutions: ["1k", "1.5k", "2k", "4k", "768sq"] };
Object.assign(GEN_CAPABILITIES, {
	"gpt-image-2.5-ext": { ...STANDARD_IMAGE, ratios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "5:4", "4:5", "21:9"], versions: ["flare", "sunburst"], maxImages: 4, maxReferences: 16,
		note: "按实际交付张数计费；Flare / Sunburst 由版本选择，不支持官转 quality 档位" },
	"gemini-nano-banana-2.1": { ...NANO_21, note: "最新 Nano Banana 2.1；本线路按实际 token 计费" },
	"gemini-nano-banana-2.1-ext": { ...NANO_21, backends: ["async-task"], maxImages: 1, note: "最新 Nano Banana 2.1；按分辨率、实际交付张数计费，不自动回退官转" },
	"gemini-3.1-flash-lite-image-ext": { ...GEN_CAPABILITIES["gemini-3.1-flash-lite-image"], note: "低价按张线路；仅 1K，不自动回退官转" },
	"gemini-3.1-flash-image-preview-official": { ...GEN_CAPABILITIES["gemini-3.1-flash-image-preview"], maxImages: 4, note: "按实际 token 计费" },
	"gemini-3-pro-image-preview-official": { ...GEN_CAPABILITIES["gemini-3-pro-image-preview"], maxImages: 4, note: "按实际 token 计费" },
	"flux-3-image-klein": FLUX_3,
	"flux-3-image": FLUX_3,
	"z-image-turbo": { ...STANDARD_IMAGE, ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"], resolutions: ["1K", "2K"], maxReferences: 0 },
	"seedream-5-0-flash": { ...STANDARD_IMAGE, resolutions: ["1K", "1.5K", "2K"], note: "公开报价与接入文档存在差异，实际扣费待核对；仅基础单图模式" },
	"seedream-5-0-pro": { ...STANDARD_IMAGE, resolutions: ["1K", "1.5K", "2K"] },
	"seedream-5-0-lite": { ...STANDARD_IMAGE, resolutions: ["2K", "3K", "4K"] },
	"qwen-image-3.0": { ...STANDARD_IMAGE, resolutions: ["1K", "2K"], maxImages: 4, maxReferences: 3 },
	"qwen-image-3.0-pro": { ...STANDARD_IMAGE, resolutions: ["1K", "2K"], maxImages: 4, maxReferences: 3 },
	"hy-image-v3.5-preview": { ...STANDARD_IMAGE, maxReferences: 5 },
	"mai-image-2.6": { ...STANDARD_IMAGE, resolutions: ["1K", "2K"], maxReferences: 5, note: "按实际输入与图片输出 token 计费，预扣价不是固定单张价" },
	"mai-image-2.6-flash": { ...STANDARD_IMAGE, resolutions: ["1K", "2K"], maxReferences: 5, note: "低成本 Flash；按实际 token 计费" },
	"grok-imagine-2.0-ext": { ...STANDARD_IMAGE, ratios: ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"], resolutions: [], maxImages: 4, maxReferences: 0,
		note: "基础文生图；公开报价与文档存在差异，实际扣费待核对" },
	"grok-imagine-image-2.0": { ...STANDARD_IMAGE, resolutions: ["1k", "2k"], qualities: ["low", "medium"], maxImages: 4, maxReferences: 3 },
	"wan2.7-image": { ...STANDARD_IMAGE, resolutions: ["1K", "2K"] },
	"wan2.7-image-pro": { ...STANDARD_IMAGE, note: "文生图最高 4K，参考图编辑最高 2K" },
	"imagen-4.0-apimart": { ...STANDARD_IMAGE, ratios: ["16:9", "9:16"], resolutions: [], maxReferences: 0 },
	"gemini-3.1-flash-image": { ...NANO_21, protocol: "chat-completions", backends: ["sync"], resolutions: ["0.5K", "1K", "2K", "4K"] },
	"gemini-3-pro-image": { ...GEN_CAPABILITIES["gemini-3-pro-image-preview"], backends: ["sync"] },
	"gpt-image-2.5-web": { backends: ["sync"], pixelSizes: ["1024x1024", "1536x1024", "1024x1536"], qualities: [], maxImages: 1, maxReferences: 16,
		note: "按次计费；不能指定 Flare / Sunburst，参数不同于 VIP 与官转" },
	"gpt-image-2-web": { backends: ["sync"], pixelSizes: ["1024x1024", "1536x1024", "1024x1536"], qualities: [], maxImages: 1, maxReferences: 15 },
});
GEN_CAPABILITIES["gemini-3.1-flash-lite-image"].backends = ["sync", "async-task"];

function normalizePublicPricingFallback(value: unknown): PublicPricingFallback | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const unit = raw.unit === "image" || raw.unit === "call" || raw.unit === "million-tokens" ? raw.unit : undefined;
	const source = typeof raw.source === "string" ? raw.source.trim() : "";
	if (!unit || !source || !Array.isArray(raw.rows) || raw.rows.length === 0) return undefined;
	const rows = raw.rows.flatMap((row): PublicPricingRow[] => {
		if (!row || typeof row !== "object" || Array.isArray(row)) return [];
		const item = row as Record<string, unknown>;
		const name = typeof item.name === "string" ? item.name.trim() : "";
		const amount = typeof item.amount === "number" && Number.isFinite(item.amount) && item.amount >= 0 ? item.amount : undefined;
		const rowUnit = item.unit === "image" || item.unit === "call" || item.unit === "million-tokens" ? item.unit : undefined;
		return name && amount !== undefined ? [{ name, amount, ...(rowUnit ? { unit: rowUnit } : {}) }] : [];
	});
	if (rows.length !== raw.rows.length) return undefined;
	const sourceUrl = typeof raw.sourceUrl === "string" && raw.sourceUrl.trim() ? raw.sourceUrl.trim() : undefined;
	const effectiveAt = typeof raw.effectiveAt === "string" && raw.effectiveAt.trim() ? raw.effectiveAt.trim() : undefined;
	return { unit, rows, source, ...(sourceUrl ? { sourceUrl } : {}), ...(effectiveAt ? { effectiveAt } : {}) };
}

export function genPublicPricingFallback(config: Pick<GenConfigFile, "publicPricing"> | undefined, providerName: string, modelId: string): PublicPricingFallback | undefined {
	const pricing = config?.publicPricing;
	if (!pricing || !providerName || !modelId) return undefined;
	return normalizePublicPricingFallback(pricing[`${providerName}/${modelId}`]) ?? normalizePublicPricingFallback(pricing[modelId]);
}

function normalizeCatalogEntry(entry: unknown, existing?: GenerationCapabilities): GenerationCapabilities | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const e = entry as Record<string, unknown>;
	const declaredBackends = Array.isArray(e.backends) ? e.backends.filter(isGenerationBackend) : [];
	const inferredBackends: GenerationBackend[] = Array.isArray(e.backends) && e.backends.length
		? ["sync"]
		: ((Array.isArray(e.resolutions) && e.resolutions.length) || (Array.isArray(e.ratios) && e.ratios.length)) ? ["async-task"] : ["sync"];
	const result: GenerationCapabilities = { ...existing, backends: declaredBackends.length ? declaredBackends : existing?.backends ?? inferredBackends };
	if (isGenerationProtocol(e.protocol)) result.protocol = e.protocol;
	if (typeof e.note === "string") result.note = e.note;
	for (const key of ["ratios", "pixelSizes", "resolutions", "qualities", "versions"] as const) {
		if (Array.isArray(e[key])) result[key] = e[key].map(String);
	}
	for (const key of ["maxImages", "maxReferences", "maxReferenceBytes"] as const) {
		if (typeof e[key] === "number" && Number.isFinite(e[key])) result[key] = e[key];
	}
	return result;
}

function mergeCatalogSource(target: Record<string, GenerationCapabilities>, source: unknown): void {
	if (!source) return;
	if (Array.isArray(source)) {
		for (const item of source) {
			if (item && typeof item === "object" && typeof (item as { id?: string }).id === "string" && (item as { id: string }).id.trim()) {
				const id = (item as { id: string }).id.trim();
				const cap = normalizeCatalogEntry(item, target[id]);
				if (cap) target[id] = cap;
			}
		}
	} else if (typeof source === "object") {
		for (const [key, val] of Object.entries(source as Record<string, unknown>)) {
			if (!key.trim()) continue;
			const id = key.trim();
			const cap = normalizeCatalogEntry(val, target[id]);
			if (cap) target[id] = cap;
		}
	}
}

function applyConfiguredProtocols(
	catalog: Record<string, GenerationCapabilities>,
	protocols: unknown,
	providerName: string | undefined,
): void {
	if (!providerName || !protocols || typeof protocols !== "object") return;
	const prefix = `${providerName}/`;
	for (const [key, protocol] of Object.entries(protocols as Record<string, unknown>)) {
		if (!isGenerationProtocol(protocol)) continue;
		const modelId = key.startsWith(prefix) ? key.slice(prefix.length) : key.includes("/") ? undefined : key;
		if (!modelId || !catalog[modelId]) continue;
		catalog[modelId] = { ...catalog[modelId], protocol };
	}
}

export function loadDynamicModelCatalog(agentDir = getAgentDir(), projectCwd?: string, providerName?: string): Record<string, GenerationCapabilities> {
	const catalog: Record<string, GenerationCapabilities> = { ...GEN_CAPABILITIES };
	const globalModelsFile = readJsonSafe<unknown>(join(agentDir, "image-models.json"));
	mergeCatalogSource(catalog, globalModelsFile);
	const globalGenFile = readJsonSafe<GenConfigFile>(join(agentDir, "image-generation.json"));
	if (globalGenFile.models) mergeCatalogSource(catalog, globalGenFile.models);
	if (globalGenFile.providers) {
		for (const prov of Object.values(globalGenFile.providers)) {
			if (Array.isArray(prov.models)) mergeCatalogSource(catalog, prov.models);
		}
	}
	applyConfiguredProtocols(catalog, globalGenFile.modelProtocols, providerName);
	if (projectCwd) {
		const projectModelsFile = readJsonSafe<unknown>(join(projectCwd, ".pi", "image-models.json"));
		mergeCatalogSource(catalog, projectModelsFile);
		const projectGenFile = readJsonSafe<GenConfigFile>(join(projectCwd, ".pi", "image-generation.json"));
		if (projectGenFile.models) mergeCatalogSource(catalog, projectGenFile.models);
		if (projectGenFile.providers) {
			for (const prov of Object.values(projectGenFile.providers)) {
				if (Array.isArray(prov.models)) mergeCatalogSource(catalog, prov.models);
			}
		}
		applyConfiguredProtocols(catalog, projectGenFile.modelProtocols, providerName);
	}
	return catalog;
}

export function generationCapabilities(backend: GenerationBackend, modelId: string, agentDir?: string, providerName?: string): GenerationCapabilities | undefined {
	const dynamicCatalog = loadDynamicModelCatalog(agentDir, undefined, providerName);
	const cap = dynamicCatalog[modelId];
	const capabilityBackend = backend === "chat-completions" ? "sync" : backend;
	if (!cap || !cap.backends.includes(capabilityBackend)) return undefined;
	if (backend === "chat-completions") {
		if (cap.protocol !== "chat-completions") return undefined;
		// CPA's chat endpoint accepts only prompt/reference content. Keep model
		// limits for validation, but never expose or resolve image controls.
		return { ...cap, ratios: undefined, pixelSizes: undefined, resolutions: undefined, qualities: undefined };
	}
	if (capabilityBackend === "sync" && modelId.startsWith("gemini-")) return { ...cap, maxImages: 1 };
	return ["openai-images", "apimart-images"].includes(cap.protocol ?? "") && capabilityBackend === "async-task"
		? { ...cap, pixelSizes: undefined, ratios: dynamicCatalog["gpt-image-2"]?.ratios ?? GEN_CAPABILITIES["gpt-image-2"].ratios, resolutions: ["1k", "2k", "4k"] }
		: cap;
}

export function isOpenAiImagesModel(modelId: string, backend: GenerationBackend = "sync", agentDir?: string, providerName?: string): boolean {
	return generationCapabilities(backend, modelId, agentDir, providerName)?.protocol === "openai-images";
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
	providerName?: string,
): ResolvedGenerationParams {
	let size = configSize ?? optsSize;
	let resolution = configResolution ?? optsResolution;
	let quality = configQuality ?? optsQuality;
	const adjustments: GenerationAdjustment[] = [];
	const cap = generationCapabilities(backend, modelId, undefined, providerName);
	if (!cap) return { size, resolution, quality, adjustments };

	if (size) {
		// A model switch can leave a ratio default inherited from the async backend.
		if (backend === "sync" && cap.protocol === "openai-images" && configSize !== undefined && /^\d+:\d+$/.test(size)) {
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
		} else if (cap.protocol === "openai-images") {
			const dimensions = /^(\d+)x(\d+)$/.exec(size);
			const width = Number(dimensions?.[1]);
			const height = Number(dimensions?.[2]);
			if (!dimensions || width % 16 !== 0 || height % 16 !== 0
				|| Math.max(width, height) > 3840 || Math.min(width, height) <= 0
				|| Math.max(width, height) / Math.min(width, height) > 3
				|| width * height < 655360 || width * height > 8294400) {
				throw new Error("OpenAI Images size must be auto or WIDTHxHEIGHT: multiples of 16, edges <=3840, aspect ratio <=3:1, 655360–8294400 pixels.");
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
	agentDir = getAgentDir(),
): EffectiveGenConfig {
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

	const sessionCfg = generationSessionConfig(entries);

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
		?? projectGenFile.defaultProvider
		?? (projectLegacyFile.genProvider as string)
		?? globalGenFile.defaultProvider
		?? (globalLegacyFile.genProvider as string);

	const genModelId = (sessionCfg.genModelId as string)
		?? projectGenFile.defaultModelId
		?? (projectLegacyFile.genModelId as string)
		?? globalGenFile.defaultModelId
		?? (globalLegacyFile.genModelId as string);

	// Provider backend is authoritative; session/default values remain compatible
	// with the legacy registry/apimart names and older session entries.
	const providerBackend = genProvider && isGenerationBackend(providers[genProvider]?.backend)
		? providers[genProvider]!.backend
		: undefined;
	let genBackend: GenerationBackend | string | undefined = genProvider === "apimart"
		? "async-task"
		: providerBackend ?? sessionCfg.genBackend;
	if (genBackend === "apimart") genBackend = "async-task";
	if (genBackend === "registry") genBackend = "sync";
	if (!isGenerationBackend(genBackend)) genBackend = undefined;
	if (!genBackend && genModelId && GEN_CAPABILITIES[genModelId]?.backends?.length) {
		genBackend = GEN_CAPABILITIES[genModelId].backends[0];
	}
	if (!genBackend) {
		const configuredDefault = globalGenFile.defaultBackend
			?? (globalLegacyFile.genBackend as unknown);
		genBackend = isGenerationBackend(configuredDefault) ? configuredDefault : genProvider === "apimart" ? "async-task" : "sync";
	}

	// Switch state: session > shared default > local default > off.
	const defaultGenEnabled = projectLegacyFile.genEnabled !== undefined ? projectLegacyFile.genEnabled
		: sharedLegacyFile.genEnabled !== undefined ? sharedLegacyFile.genEnabled : globalLegacyFile.genEnabled;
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
		: (sessionCfg.genSize as string) ?? (projectLegacyFile.genSize as string) ?? (globalLegacyFile.genSize as string);
	const genResolution = unsets.includes("resolution")
		? undefined
		: (sessionCfg.genResolution as string) ?? (projectLegacyFile.genResolution as string) ?? (globalLegacyFile.genResolution as string);
	const genQuality = unsets.includes("quality")
		? undefined
		: (sessionCfg.genQuality as EffectiveGenConfig["genQuality"]) ?? (projectLegacyFile.genQuality as any) ?? (globalLegacyFile.genQuality as any);
	const genVersion = unsets.includes("version") ? undefined
		: (sessionCfg.genVersion ?? projectLegacyFile.genVersion ?? globalLegacyFile.genVersion) as EffectiveGenConfig["genVersion"];
	const parameterSources = Object.fromEntries((["size", "resolution", "quality", "version"] as const).map((field) => {
		const key = GEN_OPTION_KEYS[field];
		return [field, unsets.includes(field) ? "tool" : sessionCfg[key] !== undefined ? "session"
			: projectLegacyFile[key] !== undefined ? "project" : globalLegacyFile[key] !== undefined ? "global" : "tool"];
	}));

	return {
		genEnabled,
		genProvider,
		genModelId,
		genBackend,
		genSize,
		genResolution,
		genQuality,
		genVersion,
		proxyUrl,
		parameterSources,
		taskDir: join(agentDir, "image-generation-tasks"),
		outputDir,
		outputDirGlobal: (typeof globalGenFile.outputDir === "string" && globalGenFile.outputDir.trim()) || DEFAULT_OUTPUT_DIR,
		outputDirProject: (typeof projectGenFile.outputDir === "string" && projectGenFile.outputDir.trim())
			|| (typeof projectLegacyFile.outputDir === "string" && projectLegacyFile.outputDir.trim()) || undefined,
		providers,
	};
}

export const GEN_OPTION_KEYS = { size: "genSize", resolution: "genResolution", quality: "genQuality", version: "genVersion" } as const;
export type GenOptionField = keyof typeof GEN_OPTION_KEYS;
export function readGenOptionUnsets(value: unknown): GenOptionField[] {
	return Array.isArray(value) ? [...new Set(value.filter((field): field is GenOptionField => field === "size" || field === "resolution" || field === "quality" || field === "version"))] : [];
}
export function generationSessionConfig(entries: readonly unknown[]): Record<string, unknown> {
	let config: Record<string, unknown> = {};
	for (const value of entries) {
		const entry = value as { type?: string; customType?: string; data?: unknown } | null;
		if (entry?.type === "custom" && ["vision-proxy-config", "image-generation-config", "image-gen-config"].includes(entry.customType ?? "")
			&& entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)) config = { ...config, ...entry.data };
	}
	return config;
}
export function mergeSessionGenOptions(existing: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
	const unset = new Set(readGenOptionUnsets(existing.genOptionsUnset));
	for (const field of Object.keys(GEN_OPTION_KEYS) as GenOptionField[]) if (GEN_OPTION_KEYS[field] in next) unset.delete(field);
	const merged = { ...existing, ...next };
	if (unset.size) merged.genOptionsUnset = [...unset]; else delete merged.genOptionsUnset;
	return merged;
}
export function clearSessionGenOptions(existing: Record<string, unknown>, fields: GenOptionField[]): Record<string, unknown> {
	const next = { ...existing };
	const unset = new Set(readGenOptionUnsets(existing.genOptionsUnset));
	for (const field of fields) { delete next[GEN_OPTION_KEYS[field]]; unset.add(field); }
	next.genOptionsUnset = [...unset];
	return next;
}
export const OPENAI_IMAGE_MODELS = [
	"gpt-image-2.5-sunburst", "gpt-image-2.5-flare",
	"gpt-image-2.6-sunburst", "gpt-image-2.6-flare",
];
export function genProviderModels(provider: GenProviderConfig): string[] {
	const models = (provider.models ?? []).map((model) => typeof model === "string" ? model : model.id ?? "").filter(Boolean);
	try {
		const url = new URL(provider.baseUrl);
		if (url.origin === "https://api.openai.com" && url.pathname.replace(/\/$/, "") === "/v1") return [...new Set([...models, ...OPENAI_IMAGE_MODELS])];
	} catch { /* Custom endpoints retain their configured model list. */ }
	return models;
}
export function generationPanelCapabilities(provider?: string, agentDir?: string, cwd?: string, backendOverride?: GenerationBackend): Record<string, GenerationCapabilities> {
	const backend: GenerationBackend = backendOverride ?? (provider?.toLowerCase() === "apimart" ? "async-task" : "sync");
	const catalog = loadDynamicModelCatalog(agentDir, cwd, provider);
	return Object.fromEntries(Object.keys(catalog).map((model) => {
		const cap = generationCapabilities(backend, model, agentDir, provider) ?? catalog[model];
		return [model, { ...cap, resolutions: cap.resolutions ?? [] }];
	}));
}
export function projectGenerationConfigPath(projectDir: string): string {
	const canonical = join(projectDir, ".pi", "image-generation.json");
	const compatible = join(projectDir, ".pi", "multimodal-proxy.json");
	const config = readJsonSafe<GenConfigFile>(canonical);
	if (typeof config.outputDir === "string" && config.outputDir.trim()) return canonical;
	return existsSync(compatible) ? compatible : existsSync(canonical) ? canonical : compatible;
}
