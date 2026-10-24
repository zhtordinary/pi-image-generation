import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { basename } from "node:path";
import {
	dataUriToBytes,
	downloadToFile,
	generateWithAsyncTask,
	generateWithSync,
	localImageToDataUri,
	MAX_GEN_CALLS_PER_TURN,
	readGeneratedImageContent,
	recordGenerationUsage,
	resolveEffectiveConfig,
	type ImageGenerationUsage,
	resolveGenerationReferences,
	type GenerationAction,
	type GenerationReferenceMode,
} from "./internal.ts";

interface SessionImageState {
	currentTurnImages: Array<{ data: string; mimeType: string }>;
	recentTurnImages: Array<{ data: string; mimeType: string }>;
	genCallCount: number;
	pendingGeneratedImageLinks?: string[];
	pendingGeneratedImages?: Array<{ type: "image"; data: string; mimeType: string }>;
}

export default function activate(pi: any) {
	const sessionStates = new WeakMap<object, SessionImageState>();

	function getSessionState(ctx: ExtensionContext): SessionImageState {
		let state = sessionStates.get(ctx.sessionManager);
		if (!state) {
			state = {
				currentTurnImages: [],
				recentTurnImages: [],
				genCallCount: 0,
			};
			sessionStates.set(ctx.sessionManager, state);
		}
		return state;
	}

	// Track images attached by user in current/recent turn for reference-guided generation
	pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
		const state = getSessionState(ctx);
		state.genCallCount = 0;
		state.pendingGeneratedImageLinks = undefined;
		state.pendingGeneratedImages = undefined;

		const images = event.images ?? [];
		if (images.length > 0) {
			state.currentTurnImages = images.map((img: any) => ({ data: img.data, mimeType: img.mimeType }));
			state.recentTurnImages = state.currentTurnImages;
		} else {
			state.currentTurnImages = [];
		}
	});

	// Append inline image blocks to the assistant's message when images were generated
	pi.on("message", async (event: any, ctx: ExtensionContext) => {
		if (event.message?.role !== "assistant") return;
		const state = getSessionState(ctx);
		const pendingImages = state.pendingGeneratedImages;
		if (!pendingImages || pendingImages.length === 0) return;

		state.pendingGeneratedImages = undefined;
		const currentContent = Array.isArray(event.message.content)
			? event.message.content
			: [{ type: "text", text: String(event.message.content ?? "") }];

		return {
			message: {
				...event.message,
				content: [...currentContent, ...pendingImages],
			},
		};
	});

	// ── Tool: generate_image ──────────────────────────────────────────────────
	pi.registerTool({
		name: "generate_image",
		label: "generate_image",
		description:
			"Generate a new image or edit reference images when the user explicitly requests image generation or editing. " +
			"Supports pure text-to-image, reference-guided generation, and edits using current or recent attachments or explicit image_urls. " +
			"Optional generation parameters are normalized by the runtime.",
		promptSnippet: "Generate or edit images only when explicitly requested by the user.",
		promptGuidelines: [
			"Call generate_image only for an explicit user request to generate or edit an image.",
			"For pure text-to-image use action=generate with reference_mode=none. Reference-guided creation may use action=generate with references; use action=edit when modifying the reference image itself.",
			"Use auto_current, all_current, or selected_current for attached images; auto_current may fall back to the most recent non-empty image turn, and selected_current requires reference_indices. Use image_urls only for explicitly supplied local paths or http(s) URLs; do not combine them with automatic reference selection or infer paths from image content.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "What to draw or how to edit" }),
			action: Type.Optional(Type.Union([
				Type.Literal("generate"),
				Type.Literal("edit"),
			], { description: "Whether to create a new image or edit using reference images. Omit only for backwards-compatible explicit image_urls calls." })),
			reference_mode: Type.Optional(Type.Union([
				Type.Literal("none"),
				Type.Literal("auto_current"),
				Type.Literal("all_current"),
				Type.Literal("selected_current"),
			], { description: "Reference selection mode for current-turn attachments. none uses no automatic references; auto_current may fall back to the most recent non-empty image turn." })),
			reference_indices: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), {
				maxItems: 10,
				description: "0-based current-turn image indices for selected_current; preserve the user attachment order.",
			})),
			size: Type.Optional(Type.String({
				description:
					"Optional aspect ratio for async-task backends (e.g. 1:1, 4:3, 16:9, 9:16, 21:9) or pixel size for sync backends (e.g. 1024x1024).",
			})),
			resolution: Type.Optional(Type.String({
				description: "Optional output resolution tier when supported (e.g. 1k, 2k, or 4k).",
			})),
			quality: Type.Optional(Type.Union([
				Type.Literal("auto"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
				Type.Literal("max"),
			], { description: "Optional quality preference; xhigh/max require GPT Image 2.5. The runtime normalizes it against the active backend/model." })),
			background: Type.Optional(Type.Union([
				Type.Literal("auto"), Type.Literal("opaque"), Type.Literal("transparent"),
			], { description: "GPT Image 2.5 sync only. Transparent backgrounds require png or webp output." })),
			output_format: Type.Optional(Type.Union([
				Type.Literal("png"), Type.Literal("jpeg"), Type.Literal("webp"),
			], { description: "GPT Image 2.5 sync output format; defaults to png." })),
			output_compression: Type.Optional(Type.Integer({ minimum: 0, maximum: 100,
				description: "GPT Image 2.5 sync only. Requires explicit jpeg or webp output_format (0–100).",
			})),
			n: Type.Optional(Type.Integer({ minimum: 1, maximum: 4, default: 1 })),
			image_urls: Type.Optional(Type.Array(Type.String({
				description:
					"Explicit reference image(s): local file paths (absolute or relative to session cwd) or http(s) URLs. Do not combine with automatic reference selection.",
			}), { maxItems: 16 })),
			filename: Type.Optional(Type.String({ description: "Output filename prefix (no extension)" })),
		}),
		execute: async (_toolCallId: string, params: any, _signal: any, _onUpdate: any, extCtx: ExtensionContext) => {
			const entries = extCtx.sessionManager.getEntries();
			const config = resolveEffectiveConfig(entries, extCtx.cwd);

			if (config.genEnabled !== "on") {
				return {
					content: [{
						type: "text" as const,
						text: "Error: image generation is OFF for this session. Enable it (Reader switch or /image-gen on) and try again.",
					}],
				};
			}
			if (!config.genProvider || !config.genModelId) {
				return {
					content: [{
						type: "text" as const,
						text: "Error: no image-generation model set. Configure one in Reader settings or image-generation.json.",
					}],
				};
			}
			if (!params.prompt?.trim()) {
				return {
					content: [{
						type: "text" as const,
						text: "Error: prompt is required and must be non-empty.",
					}],
				};
			}

			const state = getSessionState(extCtx);
			state.genCallCount++;
			if (state.genCallCount > MAX_GEN_CALLS_PER_TURN) {
				return {
					content: [{
						type: "text" as const,
						text: `Error: generate_image call limit reached (${MAX_GEN_CALLS_PER_TURN} per turn). Stop retrying this turn.`,
					}],
				};
			}

			try {
				const explicitRefs = Array.isArray(params.image_urls) ? params.image_urls : [];
				const action = params.action as GenerationAction | undefined;
				const referenceMode = params.reference_mode as GenerationReferenceMode | undefined;
				let imageUrls: string[] = [];

				if (explicitRefs.length > 0) {
					if ((referenceMode && referenceMode !== "none") || params.reference_indices?.length) {
						throw new Error("image_urls cannot be combined with automatic reference selection.");
					}
					for (const ref of explicitRefs) {
						if (/^https?:\/\//i.test(ref)) {
							imageUrls.push(ref);
						} else {
							imageUrls.push(await localImageToDataUri(ref, extCtx.cwd));
						}
					}
				} else {
					const resolution = resolveGenerationReferences(
						action,
						referenceMode,
						params.reference_indices,
						state.currentTurnImages,
						state.recentTurnImages,
					);
					imageUrls = resolution.images.map(({ image }) => `data:${image.mimeType};base64,${image.data}`);
				}

				const onUsage = (usage: ImageGenerationUsage) => recordGenerationUsage(extCtx.sessionManager, config, usage);
				let files: string[];
				if (config.genBackend === "async-task") {
					if (params.background !== undefined || params.output_format !== undefined || params.output_compression !== undefined) {
						throw new Error("Output options are supported only for GPT Image 2.5 on the sync backend.");
					}
					files = await generateWithAsyncTask(
						config,
						{
							prompt: params.prompt,
							size: params.size,
							resolution: params.resolution,
							quality: params.quality,
							onUsage,
							n: params.n,
							imageUrls,
							filename: params.filename,
						},
						extCtx.signal,
					);
				} else {
					files = await generateWithSync(
						config,
						{
							prompt: params.prompt,
							size: params.size,
							quality: params.quality,
							background: params.background,
							output_format: params.output_format,
							output_compression: params.output_compression,
							onUsage,
							n: params.n,
							imageUrls,
							filename: params.filename,
						},
						extCtx.signal,
					);
				}

				const inlineImages = await Promise.all(files.map((file) => readGeneratedImageContent(file)));
				const lines = files.map((p) => `![${basename(p)}](${p})`);
				state.pendingGeneratedImageLinks = lines;
				state.pendingGeneratedImages = inlineImages;

				return {
					content: [{
						type: "text" as const,
						text: `Successfully generated ${files.length} image(s):\n${lines.join("\n")}`,
					}],
				};
			} catch (err) {
				return {
					content: [{
						type: "text" as const,
						text: `Error during image generation: ${err instanceof Error ? err.message : String(err)}`,
					}],
				};
			}
		},
	});

	// ── Command: /imagine ─────────────────────────────────────────────────────
	pi.registerCommand("imagine", {
		description: "Generate an image using the active image-generation configuration",
		handler: async (args: string, cmdCtx: ExtensionContext) => {
			const prompt = args.trim();
			if (!prompt) {
				cmdCtx.ui.notify("Usage: /imagine <prompt>", "warning");
				return;
			}
			const entries = cmdCtx.sessionManager.getEntries();
			const config = resolveEffectiveConfig(entries, cmdCtx.cwd);
			if (!config.genProvider || !config.genModelId) {
				cmdCtx.ui.notify("No image-generation model configured in image-generation.json", "error");
				return;
			}

			cmdCtx.ui.notify(`Generating image via ${config.genProvider}/${config.genModelId}...`, "info");
			try {
				const onUsage = (usage: ImageGenerationUsage) => recordGenerationUsage(cmdCtx.sessionManager, config, usage);
				let files: string[];
				if (config.genBackend === "async-task") {
					files = await generateWithAsyncTask(config, { prompt, onUsage }, cmdCtx.signal);
				} else {
					files = await generateWithSync(config, { prompt, onUsage }, cmdCtx.signal);
				}
				cmdCtx.ui.notify(`Image saved: ${files.join(", ")}`, "info");
			} catch (err) {
				cmdCtx.ui.notify(`Generation failed: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	// ── Command: /image-gen ───────────────────────────────────────────────────
	pi.registerCommand("image-gen", {
		description: "Show or toggle image-generation settings",
		handler: async (args: string, cmdCtx: ExtensionContext) => {
			const sub = args.trim().toLowerCase();
			const entries = cmdCtx.sessionManager.getEntries();
			const config = resolveEffectiveConfig(entries, cmdCtx.cwd);

			if (sub === "on" || sub === "off") {
				cmdCtx.sessionManager.appendCustomEntry("image-generation-config", { genEnabled: sub });
				cmdCtx.ui.notify(`Image generation turned ${sub.toUpperCase()} for this session.`, "info");
				return;
			}

			const summary = [
				`Status: ${config.genEnabled.toUpperCase()}`,
				`Provider: ${config.genProvider ?? "none"}`,
				`Model: ${config.genModelId ?? "none"}`,
				`Backend: ${config.genBackend ?? "sync"}`,
				`Output dir: ${config.outputDir}`,
			].join("\n");
			cmdCtx.ui.notify(`[Image Generation]\n${summary}\n\nUse /image-gen on|off to toggle.`, "info");
		},
	});
}
