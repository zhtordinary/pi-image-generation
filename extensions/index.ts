import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { basename } from "node:path";
import {
	collectGenerationReferences,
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
	type GenerationReference,
} from "./internal.ts";

const RUNTIME_REVISION = "inline-responses-1";

interface SessionImageState {
	currentTurnReferences: GenerationReference[];
	recentTurnReferences: GenerationReference[];
	genCallCount: number;
	pendingGeneratedFiles?: string[];
}

export default function activate(pi: any) {
	const sessionStates = new WeakMap<object, SessionImageState>();

	function getSessionState(ctx: ExtensionContext): SessionImageState {
		let state = sessionStates.get(ctx.sessionManager);
		if (!state) {
			state = {
				currentTurnReferences: [],
				recentTurnReferences: [],
				genCallCount: 0,
			};
			sessionStates.set(ctx.sessionManager, state);
		}
		return state;
	}

	pi.on("session_start", () => {
		pi.appendEntry("image-generation-runtime", {
			version: 1, revision: RUNTIME_REVISION, inlineImageDelivery: true, declaredToolChoiceAuto: true,
		});
	});

	// Keep generation references local; files are loaded only by generate_image.
	pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
		const state = getSessionState(ctx);
		state.genCallCount = 0;
		state.pendingGeneratedFiles = undefined;

		state.currentTurnReferences = collectGenerationReferences(event.prompt ?? "", event.images ?? []);
		if (state.currentTurnReferences.length > 0) {
			state.recentTurnReferences = state.currentTurnReferences;
		}
	});

	// Bind auto tool choice to the declared function loadout, not provider defaults.
	pi.on("before_provider_request", (event: any, ctx: ExtensionContext) => {
		if (ctx.model?.api !== "openai-responses") return;
		const payload = event.payload;
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
		if (payload.tool_choice !== undefined && payload.tool_choice !== "auto") return;
		const tools = payload.tools;
		if (!Array.isArray(tools) || !tools.some((tool) => tool?.type === "function" && tool.name === "generate_image")) return;
		if (!tools.every((tool) => tool?.type === "function" && typeof tool.name === "string" && tool.name.length > 0)) return;
		return {
			...payload,
			tool_choice: { type: "allowed_tools", mode: "auto", tools: tools.map((tool) => ({ type: "function", name: tool.name })) },
		};
	});

	// Keep saved images visible even when the model replies with a plain file link.
	pi.on("message_end", async (event: any, ctx: ExtensionContext) => {
		if (event.message?.role !== "assistant" || event.message.stopReason === "toolUse") return;
		const state = getSessionState(ctx);
		const files = state.pendingGeneratedFiles;
		if (!files?.length) return;

		state.pendingGeneratedFiles = undefined;
		const currentContent = Array.isArray(event.message.content)
			? event.message.content
			: [{ type: "text", text: String(event.message.content ?? "") }];
		const text = currentContent.filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n");
		const shownPaths = new Set([...text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)]
			.map((match) => match[1].trim().replace(/^<|>$/g, "")));
		const missing = files.filter((file) => !shownPaths.has(file));
		if (missing.length === 0) return;
		return {
			message: {
				...event.message,
				content: [...currentContent, { type: "text", text: `\n\n${missing.map((file) => `![${basename(file)}](${file})`).join("\n")}` }],
			},
		};
	});

	// ── Tool: generate_image ──────────────────────────────────────────────────
	pi.registerTool({
		name: "generate_image",
		label: "generate_image",
		description:
			"Generate or edit an image via the configured image-generation model and save image files to the configured output directory. " +
			"Use this tool to execute explicit image requests, including an image-producing Skill supplied with reference photos. " +
			"Covers text-to-image, photo-to-watercolor illustration, reinterpretation, style transfer, redraw, and reference edits. " +
			"action=generate creates a new image and may use references as semantic input; action=edit modifies the reference. " +
			"Optional size, resolution, and quality are normalized against the configured backend/model. " +
			"If generation is disabled, ask the user to enable the Reader switch or /image-gen on.",
		promptSnippet: "Use generate_image to execute requested image creation/editing, including image-producing Skills and photo redraws.",
		promptGuidelines: [
			"Call generate_image for an explicit image creation/editing request or an explicitly invoked image-producing Skill. A drawing Skill plus a supplied reference photo is an image request unless the user limits delivery to prompts, analysis, or a plan.",
			"For prompt-only, analysis-only, or planning-only requests, deliver text without calling generate_image. Attaching an image alone is not permission to generate.",
			"Reading or describing a reference image is preparation, not image generation; use this tool to produce the requested image.",
			"For pure text-to-image use action=generate with reference_mode=none. For a new reinterpretation, style transfer, or redraw use action=generate with references; use action=edit to modify the reference itself.",
			"Current references are ordered attachments first, then explicit @local-image paths in user-text order. Use auto_current for one reference, all_current for multiple references, or selected_current with reference_indices for a subset. auto_current reuses the most recent reference turn for a text-only retry.",
			"Use image_urls only for explicitly supplied local paths or http(s) URLs. Do not combine it with automatic reference selection or infer paths from image content. Local reference files are read only when this tool is called.",
			"Reader-selected size, resolution, and quality are authoritative when set; tool arguments fill unset values. The runtime normalizes optional parameters against the configured backend/model.",
			"Report generation as complete only after a successful tool result with saved image files. Display the saved image using the exact returned Markdown image link, not just a plain download link or bare path. If this tool was not called or returned an error, say no generated image was delivered instead of claiming success.",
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
			], { description: "Select current user references: attachments followed by explicit @local-image paths. none uses no references; auto_current may reuse the most recent non-empty reference turn." })),
			reference_indices: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), {
				maxItems: 10,
				description: "0-based current reference indices for selected_current: attachments first, then explicit @local-image paths in user-text order.",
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
			], { description: "Background control when supported. auto/opaque defaults are omitted for backends without this field; transparency requires a supporting backend and PNG/WebP." })),
			output_format: Type.Optional(Type.Union([
				Type.Literal("png"), Type.Literal("jpeg"), Type.Literal("webp"),
			], { description: "Output format when supported; defaults to PNG. Default PNG is compatible with gpt-image-2 and is omitted if the backend does not expose this control." })),
			output_compression: Type.Optional(Type.Integer({ minimum: 0, maximum: 100,
				description: "JPEG/WebP compression quality when supported (integer 0–100); ignored for PNG/default PNG. Default output controls never require switching to GPT Image 2.5.",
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
					isError: true,
					content: [{
						type: "text" as const,
						text: "Error: image generation is OFF for this session. Enable it (Reader switch or /image-gen on) and try again.",
					}],
				};
			}
			if (!config.genProvider || !config.genModelId) {
				return {
					isError: true,
					content: [{
						type: "text" as const,
						text: "Error: no image-generation model set. Configure one in Reader settings or image-generation.json.",
					}],
				};
			}
			if (!params.prompt?.trim()) {
				return {
					isError: true,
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
					isError: true,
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
						state.currentTurnReferences,
						state.recentTurnReferences,
					);
					imageUrls = await Promise.all(resolution.images.map(({ image }) =>
						"path" in image ? localImageToDataUri(image.path, extCtx.cwd) : `data:${image.mimeType};base64,${image.data}`));
				}

				const onUsage = (usage: ImageGenerationUsage) => recordGenerationUsage(pi.appendEntry, config, usage);
				let files: string[];
				if (config.genBackend === "async-task") {
					files = await generateWithAsyncTask(
						config,
						{
							prompt: params.prompt,
							size: params.size,
							resolution: params.resolution,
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

				if (files.length === 0) throw new Error("No generated image files were saved.");
				const inlineImages = await Promise.all(files.map((file) => readGeneratedImageContent(file)));
				const lines = files.map((p) => `![${basename(p)}](${p})`);
				state.pendingGeneratedFiles = files;

				return {
					content: [{
						type: "text" as const,
						text: `Successfully generated ${files.length} image(s):\n${lines.join("\n")}\nThe saved images are attached inline. In the final reply, keep the exact Markdown image links above unchanged; do not replace them with plain download links or bare paths.`,
					}, ...inlineImages],
					details: { files, model: config.genModelId, inlineImageCount: inlineImages.length },
				};
			} catch (err) {
				return {
					isError: true,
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
				const onUsage = (usage: ImageGenerationUsage) => recordGenerationUsage(pi.appendEntry, config, usage);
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
				pi.appendEntry("image-generation-config", { genEnabled: sub });
				cmdCtx.ui.notify(`Image generation turned ${sub.toUpperCase()} for this session.`, "info");
				return;
			}

			const summary = [
				`Runtime: ${RUNTIME_REVISION}`,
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
