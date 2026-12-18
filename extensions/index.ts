import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { basename } from "node:path";
import {
	collectGenerationReferences,
	generateWithAsyncTask,
	generateWithChatCompletions,
	generateWithSync,
	MAX_GEN_CALLS_PER_TURN,
	readGeneratedImageContent,
	recordGenerationUsage,
	generationUsageRecorder,
	generationErrorMessage,
	GenerationStageError,
	reconcileGenerationReceipt,
	resolveEffectiveConfig,
	resolveGenerationReferences,
	type GenerationAction,
	type GenerationReferenceMode,
	type GenerationReference,
	GenerationPendingError, ReferenceDecisionRequired, referenceWarningText, generationTaskStore, recoverGenerationTask, importGenerationReceipt, generationRequestParams, generationSessionConfig, isGenerationTaskSettled,
	type GenerationTask, type GenerationOwner, type GenerationReferenceInput, type ReferenceWarning, type ReferenceDecisionRequest, type ReferenceDecision,
} from "../core.ts";

import { latestGenerationReceipts } from "../billing.ts";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";

const RUNTIME_REVISION = "independent-tasks-6";
const IMAGE_GEN_TOOL_NAMES = ["generate_image", "generation_task"] as const;
const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_LISTED_TASKS = 20;

interface SessionImageState {
	scopeId: string;
	currentTurnReferences: GenerationReference[];
	recentTurnReferences: GenerationReference[];
	genCallCount: number;
	pendingGeneratedFiles?: string[];
	pendingReferenceWarnings?: string[];
	decisionControllers?: Set<AbortController>;
	billingTimer?: ReturnType<typeof setTimeout>;
	billingAbort?: AbortController;
	billingPasses?: number;
}

export default function activate(pi: any) {
	const sessionStates = new WeakMap<object, SessionImageState>();

	function getSessionState(ctx: ExtensionContext): SessionImageState {
		let state = sessionStates.get(ctx.sessionManager);
		if (!state) {
			state = {
				scopeId: randomUUID(),
				currentTurnReferences: [],
				recentTurnReferences: [],
				genCallCount: 0,
			};
			sessionStates.set(ctx.sessionManager, state);
		}
		return state;
	}

	let billingStopped = false;
	let billingOwner: object | undefined;
	let billingState: SessionImageState | undefined;
	function stopBilling() {
		billingStopped = true;
		if (billingState?.billingTimer) clearTimeout(billingState.billingTimer);
		billingState?.billingAbort?.abort();
		if (billingState) billingState.billingTimer = undefined;
		billingOwner = undefined;
	}
	async function sessionOwner(ctx: ExtensionContext): Promise<GenerationOwner> {
		return { project: await realpath(ctx.cwd), sessionId: ctx.sessionManager.getSessionId?.() ?? getSessionState(ctx).scopeId };
	}
	function taskSummary(task: GenerationTask) {
		return { id: task.id, state: task.state, provider: task.provider, model: task.model, owner: task.owner,
			params: task.params, referenceDecision: task.referenceDecision, upstreamTaskIds: task.tasks.map((item) => item.id),
			files: task.images.filter((image) => image.sha256).map((image) => image.file),
			billing: task.tasks.map((item) => ({ id: item.receiptId, ...item.billing })) };
	}
	async function scheduleBilling(ctx: ExtensionContext) {
		if (billingStopped || (billingOwner && billingOwner !== ctx.sessionManager)) return;
		const state = getSessionState(ctx);
		if (state.billingTimer || (state.billingPasses ?? 0) >= 20) return;
		const config = resolveEffectiveConfig(ctx.sessionManager.getEntries(), ctx.cwd);
		const owner = await sessionOwner(ctx);
		const store = generationTaskStore(config);
		await store.pruneIfDue().catch(() => undefined);
		const now = Date.now();
		const jobs = (await store.list(owner))
			.filter((task) => task.owner?.sessionId === owner.sessionId
				&& now - task.createdAt < RECONCILE_WINDOW_MS
				&& (["pending", "ready"].includes(task.state) || task.tasks.some((item) => item.billing.status === "pending")))
			.sort((a, b) => a.createdAt - b.createdAt)
			.slice(-20);
		const pending = latestGenerationReceipts(ctx.sessionManager.getEntries()).filter((receipt) => {
			const b = receipt.billing!;
			return b.status !== "confirmed" && now - b.startedAt < RECONCILE_WINDOW_MS
				&& !jobs.some((task) => task.tasks.some((item) => item.id === b.taskId))
				&& (b.source === "apimart-task" || (b.source === "laozhang-log" && b.requestId && process.env.PI_IMAGE_GEN_LAOZHANG_ACCESS_TOKEN));
		}).slice(-20);
		if (billingStopped || (billingOwner && billingOwner !== ctx.sessionManager) || state.billingTimer || (!jobs.length && !pending.length)) return;
		billingOwner = ctx.sessionManager;
		billingState = state;
		if (!state.billingAbort || state.billingAbort.signal.aborted) state.billingAbort = new AbortController();
		const signal = state.billingAbort.signal;
		state.billingTimer = setTimeout(async () => {
			state.billingPasses = (state.billingPasses ?? 0) + 1;
			try {
				for (const task of jobs) {
					if (signal.aborted || billingOwner !== ctx.sessionManager) return;
					try {
						const next = await recoverGenerationTask(config, task.id, { owner, onUsage: (usage, billing, id) => {
							if (!signal.aborted && billingOwner === ctx.sessionManager) recordGenerationUsage(pi.appendEntry,
								{ ...config, genProvider: task.provider, genModelId: task.model }, usage, billing, id);
						} }, signal);
						if (!signal.aborted && billingOwner === ctx.sessionManager && JSON.stringify(taskSummary(next)) !== JSON.stringify(taskSummary(task))) {
							pi.appendEntry("image-generation-task", taskSummary(next));
						}
					} catch { /* The persisted task remains available for explicit recovery. */ }
				}
				for (const receipt of pending) {
					if (signal.aborted || billingOwner !== ctx.sessionManager) return;
					const next = await reconcileGenerationReceipt(receipt, config, signal);
					if (signal.aborted || billingOwner !== ctx.sessionManager) return;
					if (JSON.stringify(next) !== JSON.stringify(receipt)) recordGenerationUsage(pi.appendEntry,
						{ ...config, genProvider: next.provider, genModelId: next.model }, next.usage, next.billing, next.id);
				}
			} finally {
				if (state.billingAbort?.signal === signal) state.billingTimer = undefined;
				if (!signal.aborted && billingOwner === ctx.sessionManager) void scheduleBilling(ctx).catch(() => undefined);
			}
		}, (state.billingPasses ?? 0) === 0 ? 2_000 : 30_000);
		state.billingTimer.unref?.();
	}
	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
		stopBilling();
		billingStopped = false;
		if (ctx?.sessionManager) {
			const state = getSessionState(ctx);
			state.billingAbort = new AbortController();
			state.billingPasses = 0;
			billingOwner = ctx.sessionManager;
			billingState = state;
			await scheduleBilling(ctx);
		}
	});
	function stopSession(_event: unknown, ctx: ExtensionContext) {
		stopBilling();
		if (ctx?.sessionManager) for (const controller of getSessionState(ctx).decisionControllers ?? []) controller.abort();
	}
	pi.on("session_before_switch", stopSession);
	pi.on("session_shutdown", stopSession);

	// Keep generation references local; files are loaded only by generate_image.
	pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
		const state = getSessionState(ctx);
		state.genCallCount = 0;
		state.pendingGeneratedFiles = undefined;
		state.pendingReferenceWarnings = undefined;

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

	// Keep saved images and reference warnings visible in the final reply.
	pi.on("message_end", async (event: any, ctx: ExtensionContext) => {
		if (event.message?.role !== "assistant" || event.message.stopReason === "toolUse") return;
		const state = getSessionState(ctx);
		const files = state.pendingGeneratedFiles ?? [];
		const warnings = [...new Set(state.pendingReferenceWarnings ?? [])];
		if (!files.length && !warnings.length) return;

		state.pendingGeneratedFiles = undefined;
		state.pendingReferenceWarnings = undefined;
		const currentContent = Array.isArray(event.message.content)
			? event.message.content
			: [{ type: "text", text: String(event.message.content ?? "") }];
		const text = currentContent.filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n");
		const shownPaths = new Set([...text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)]
			.map((match) => match[1].trim().replace(/^<|>$/g, "")));
		const additions = [...warnings.filter((warning) => !text.includes(warning)),
			...files.filter((file) => !shownPaths.has(file)).map((file) => `![${basename(file)}](${file})`)];
		if (additions.length === 0) return;
		return {
			message: {
				...event.message,
				content: [...currentContent, { type: "text", text: `\n\n${additions.join("\n")}` }],
			},
		};
	});

	// ── Tool: image_gen_enable ────────────────────────────────────────────────
	pi.registerTool({
		name: "image_gen_enable",
		label: "Enable Image Generation",
		description:
			"Enable configured pi-image-generation tools (generate_image, generation_task) for creating, editing, redrawing, or recovering images. " +
			"Call first when the user explicitly requests image generation/editing, invokes a drawing Skill with reference photos, or asks to check/recover a pending image task. " +
			"Do not call for prompt-only, analysis-only, or planning-only requests; attaching an image alone is not permission to generate. " +
			"Enabled tools appear on the next model request.",
		promptSnippet: "Call image_gen_enable before generate_image/generation_task for explicit image generation, redraws, image-producing Skills, or task recovery.",
		exposure: "model-only",
		parameters: Type.Object({}),
		async execute(_toolCallId: string, _params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, extCtx: ExtensionContext) {
			if (typeof pi.getAllTools !== "function" || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") {
				return {
					isError: true,
					content: [{ type: "text" as const, text: "Dynamic tool activation is unavailable in this host." }],
					details: { unavailable: [...IMAGE_GEN_TOOL_NAMES] },
				};
			}
			const registered = new Set(pi.getAllTools().map((tool: { name: string }) => tool.name));
			const unavailable = IMAGE_GEN_TOOL_NAMES.filter((name) => !registered.has(name));
			if (unavailable.length > 0) {
				return {
					isError: true,
					content: [{ type: "text" as const, text: `Cannot enable unavailable tools: ${unavailable.join(", ")}.` }],
					details: { unavailable },
				};
			}
			pi.setActiveTools([...new Set([...pi.getActiveTools(), ...IMAGE_GEN_TOOL_NAMES])]);
			const active = new Set(pi.getActiveTools());
			const missing = IMAGE_GEN_TOOL_NAMES.filter((name) => !active.has(name));
			if (missing.length > 0) {
				return {
					isError: true,
					content: [{ type: "text" as const, text: `Tools still inactive after activation: ${missing.join(", ")}.` }],
					details: { missing },
				};
			}
			const config = resolveEffectiveConfig(extCtx.sessionManager.getEntries(), extCtx.cwd);
			const notes: string[] = [];
			if (config.genEnabled !== "on") notes.push("Note: image generation is currently OFF for this session (ask the user to enable the Reader switch or /image-gen on).");
			else if (!config.genProvider || !config.genModelId) notes.push("Note: no image-generation model is configured (ask the user to configure one in Reader settings or image-generation.json).");
			return {
				content: [{ type: "text" as const, text: [`Enabled: ${IMAGE_GEN_TOOL_NAMES.join(", ")}. They are available from your next call.`, ...notes].join("\n") }],
				details: { enabled: [...IMAGE_GEN_TOOL_NAMES], genEnabled: config.genEnabled },
			};
		},
	});

	// ── Tool: generate_image ──────────────────────────────────────────────────
	let generationParameters: { properties: Record<string, unknown> };
	pi.registerTool({
		name: "generate_image",
		label: "generate_image",
		defaultActive: false,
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
			"Use only the declared generate_image fields; undeclared fields are rejected. Model and variant selection belong to Reader/session configuration, not this per-call tool. Set genModelId (and genVersion only for gpt-image-2.5-ext) in Reader settings; do not pass a version field to generate_image.",
			"A pending response means only that foreground waiting ended. Use generation_task to inspect or recover the original task; do not submit another paid image. A successful recovery returns saved images without regenerating them.",
			"An oversized reference requires an interactive host decision. If decisionRequired is returned because the host has no UI, report the limitation instead of retrying or choosing on the user's behalf.",
			"When providing filename, use a short human-readable label in the user's language; Chinese and other Unicode labels are supported. Do not include an extension or timestamp; the runtime adds a readable timestamp and a numeric collision suffix only when needed.",
			"Report generation as complete only after a successful tool result with saved image files. Display the saved image using the exact returned Markdown image link, not just a plain download link or bare path. If this tool was not called or returned an error, say no generated image was delivered instead of claiming success.",
		],
		parameters: generationParameters = Type.Object({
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
			n: Type.Optional(Type.Integer({ minimum: 1, maximum: 4, default: 1, description: "Requested image count; model limits may be lower. APIMart GPT Image 2, Flash and Pro require n=1." })),
			image_urls: Type.Optional(Type.Array(Type.String({
				description:
					"Explicit reference image(s): local file paths (absolute or relative to session cwd) or http(s) URLs. Do not combine with automatic reference selection.",
			}), { maxItems: 16 })),
			filename: Type.Optional(Type.String({ description: "Short human-readable output label; Chinese and other Unicode are supported. Do not include an extension or timestamp; the runtime adds a readable timestamp." })),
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

			const unknownField = Object.keys(params).find((field) => !Object.hasOwn(generationParameters.properties, field));
			if (unknownField) {
				return {
					isError: true,
					content: [{ type: "text" as const, text: unknownField === "version"
						? "Error: generate_image does not accept version. Select the model and variant in Reader/session settings; no image request was sent."
						: "Error: generate_image received an undeclared parameter. Use only the documented tool fields; no image request was sent." }],
				};
			}

			state.billingPasses = 0;
			const recorder = generationUsageRecorder(pi.appendEntry, config, _toolCallId);
			const owner = await sessionOwner(extCtx);
			let currentTask: GenerationTask | undefined;
			let effectiveParams: ReturnType<typeof generationRequestParams> | undefined;
			const warnings: string[] = [];
			const withWarnings = (text: string) => [text, ...warnings].join("\n");
			const executionAbort = new AbortController();
			(state.decisionControllers ??= new Set()).add(executionAbort);
			const signals = [_signal, extCtx.signal, executionAbort.signal].filter((value): value is AbortSignal => Boolean(value));
			const executionSignal = AbortSignal.any(signals);
			const execution = {
				owner, requestKey: `${owner.sessionId}:${_toolCallId}`,
				onReferenceWarning: (warning: ReferenceWarning) => {
					const text = `Warning: ${referenceWarningText(warning)}`;
					warnings.push(text);
					(state.pendingReferenceWarnings ??= []).push(text);
					try { void Promise.resolve(_onUpdate?.({ content: [{ type: "text", text }], details: { referenceWarnings: [...warnings] } })).catch(() => undefined); }
					catch { /* Final results retain the warning. */ }
				},
				onReferenceDecision: async (request: ReferenceDecisionRequest): Promise<ReferenceDecision> => {
					if (!extCtx.hasUI) throw new ReferenceDecisionRequired(request);
					const shrink = "缩小至 2 MiB（可能损失细节）", keep = "保持当前大小上传（可能失败）", cancel = "取消";
					const choices = [...(request.canShrink ? [shrink] : []), ...(request.canKeep ? [keep] : []), cancel];
					const images = request.images.map((image) => `#${image.index + 1} ${(image.bytes / 1024 / 1024).toFixed(2)} MiB ${image.mimeType}`).join(", ");
					try {
						const selected = await extCtx.ui.select(`参考图超过 2 MiB：${images}`, choices, { signal: executionSignal });
						if (executionSignal.aborted) return "cancel";
						return selected === shrink ? "shrink" : selected === keep ? "keep" : "cancel";
					} catch { return "cancel"; }
				},
				onTask: (task: GenerationTask) => { currentTask = task; },
				onParams: (value: ReturnType<typeof generationRequestParams>) => {
					effectiveParams = value;
					_onUpdate?.({ content: [{ type: "text", text: `Image request parameters: ${JSON.stringify(value)}` }], details: { effectiveParams: value } });
				},
			};
			try {
				const explicitRefs = Array.isArray(params.image_urls) ? params.image_urls : [];
				const action = params.action as GenerationAction | undefined;
				const referenceMode = params.reference_mode as GenerationReferenceMode | undefined;
				let referenceInputs: GenerationReferenceInput[] = [];

				try {
					if (explicitRefs.length > 0) {
						if ((referenceMode && referenceMode !== "none") || params.reference_indices?.length) {
							throw new Error("image_urls cannot be combined with automatic reference selection.");
						}
						referenceInputs = explicitRefs.map((ref: string, index: number) =>
							/^https?:\/\//i.test(ref) ? { index, url: ref } : { index, path: ref, cwd: extCtx.cwd });
					} else {
						const resolution = resolveGenerationReferences(
							action,
							referenceMode,
							params.reference_indices,
							state.currentTurnReferences,
							state.recentTurnReferences,
						);
						const available = resolution.source === "recent_turn" ? state.recentTurnReferences : state.currentTurnReferences;
						referenceInputs = resolution.images.map(({ image }) => "path" in image
							? { index: available.indexOf(image), path: image.path, cwd: extCtx.cwd }
							: { index: available.indexOf(image), data: image.data, mimeType: image.mimeType });
					}
				} catch (error) {
					throw new GenerationStageError("reference preparation", "local reference", error);
				}

				const { onUsage } = recorder;
				let files: string[];
				if (config.genBackend === "async-task") {
					files = await generateWithAsyncTask(
						config,
						{
							...execution,
							prompt: params.prompt,
							size: params.size,
							resolution: params.resolution,
							quality: params.quality,
							background: params.background,
							output_format: params.output_format,
							output_compression: params.output_compression,
							onUsage,
							n: params.n,
							referenceInputs,
							filename: params.filename,
						},
						executionSignal,
					);
				} else if (config.genBackend === "chat-completions") {
					files = await generateWithChatCompletions(
						config,
						{
							...execution,
							prompt: params.prompt,
							size: params.size,
							resolution: params.resolution,
							quality: params.quality,
							background: params.background,
							output_format: params.output_format,
							output_compression: params.output_compression,
							onUsage,
							n: params.n,
							referenceInputs,
							filename: params.filename,
						},
						executionSignal,
					);
				} else {
					files = await generateWithSync(
						config,
						{
							...execution,
							prompt: params.prompt,
							size: params.size,
							resolution: params.resolution,
							quality: params.quality,
							background: params.background,
							output_format: params.output_format,
							output_compression: params.output_compression,
							onUsage,
							n: params.n,
							referenceInputs,
							filename: params.filename,
						},
						executionSignal,
					);
				}

				if (files.length === 0) throw new Error("No generated image files were saved.");
				const inlineImages = await Promise.all(files.map((file) => readGeneratedImageContent(file)));
				const lines = files.map((p) => `![${basename(p)}](${p})`);
				state.pendingGeneratedFiles = files;

				return {
					content: [{
						type: "text" as const,
						text: withWarnings(`Successfully generated ${files.length} image(s):\n${lines.join("\n")}\nThe saved images are attached inline. In the final reply, keep the exact Markdown image links above unchanged; do not replace them with plain download links or bare paths.`),
					}, ...inlineImages],
					details: { files, model: config.genModelId, inlineImageCount: inlineImages.length, effectiveParams, referenceWarnings: warnings, task: currentTask ? taskSummary(currentTask) : undefined, imageGeneration: [...recorder.receipts.values()], usagePersistenceErrors: recorder.usagePersistenceErrors },
				};
			} catch (err) {
				if (err instanceof GenerationPendingError) return {
					content: [{ type: "text" as const, text: withWarnings(err.message) }],
					details: { task: taskSummary(err.task), effectiveParams, referenceWarnings: warnings, imageGeneration: [...recorder.receipts.values()] },
				};
				if (err instanceof ReferenceDecisionRequired) return {
					isError: true,
					content: [{ type: "text" as const, text: withWarnings(`${err.message} No reference upload or image submission was made. Use a UI-enabled host or a programmatic decision callback; do not retry automatically.`) }],
					details: { decisionRequired: err.request, referenceWarnings: warnings },
				};
				return {
					isError: true,
					details: { task: currentTask ? taskSummary(currentTask) : undefined, effectiveParams, referenceWarnings: warnings, imageGeneration: [...recorder.receipts.values()], usagePersistenceErrors: recorder.usagePersistenceErrors },
					content: [{
						type: "text" as const,
						text: withWarnings(`Error during image generation: ${generationErrorMessage(err)}`),
					}],
				};
			} finally { state.decisionControllers?.delete(executionAbort); await scheduleBilling(extCtx).catch(() => undefined); }
		},
	});

	pi.registerTool({
		name: "generation_task", label: "generation_task",
		defaultActive: false,
		description: "List this project's image tasks, query an original task, or recover its saved images without a paid generation request. Omit task_id to list. action=status performs at most one provider status query; action=recover also saves completed images. A pending task is not a failed generation. Never use generate_image to retry a pending task.",
		parameters: Type.Object({
			task_id: Type.Optional(Type.String({ description: "Local task ID or an upstream task ID recorded in the current project/session." })),
			action: Type.Optional(Type.Union([Type.Literal("status"), Type.Literal("recover")], { default: "status" })),
		}),
		execute: async (_callId: string, params: any, _signal: any, _update: any, ctx: ExtensionContext) => {
			const config = resolveEffectiveConfig(ctx.sessionManager.getEntries(), ctx.cwd);
			const owner = await sessionOwner(ctx);
			const store = generationTaskStore(config);
			try {
				if (!params.task_id) await store.prune().catch(() => undefined);
				const tasks = await store.list(owner);
				if (!params.task_id) {
					const sorted = [...tasks].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
					const visible = [
						...sorted.filter((task) => !isGenerationTaskSettled(task)),
						...sorted.filter((task) => isGenerationTaskSettled(task)),
					].slice(0, MAX_LISTED_TASKS);
					return { content: [{ type: "text" as const, text: JSON.stringify(visible.map(taskSummary)) }], details: { tasks: visible.map(taskSummary) } };
				}
				let task = tasks.find((item) => item.id === params.task_id || item.tasks.some((request) => request.id === params.task_id));
				if (!task) {
					const receipt = latestGenerationReceipts(ctx.sessionManager.getEntries()).find((item) => item.billing?.taskId === params.task_id);
					if (!receipt) throw new Error("Image task was not found in the current project or session.");
					task = await importGenerationReceipt(config, receipt, owner);
				}
				const original = task;
				const next = await recoverGenerationTask(config, task.id, { owner, download: params.action === "recover", onUsage: (usage, billing, id) => {
					if (original.owner?.sessionId === owner.sessionId) recordGenerationUsage(pi.appendEntry,
						{ ...config, genProvider: original.provider, genModelId: original.model }, usage, billing, id);
				} }, ctx.signal);
				const summary = taskSummary(next);
				if (params.action !== "recover" || next.state !== "saved") return {
					content: [{ type: "text" as const, text: JSON.stringify(summary) }], details: { task: summary },
				};
				const files = next.images.slice(0, next.count).map((image) => image.file!);
				const images = await Promise.all(files.map(readGeneratedImageContent));
				getSessionState(ctx).pendingGeneratedFiles = files;
				return { content: [{ type: "text" as const, text: `Recovered ${files.length} image(s) from the original task without regenerating:\n${files.map((file) => `![${basename(file)}](${file})`).join("\n")}` }, ...images], details: { files, task: summary } };
			} catch (error) {
				return { isError: true, content: [{ type: "text" as const, text: generationErrorMessage(error) }], details: undefined };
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

			getSessionState(cmdCtx).billingPasses = 0;
			cmdCtx.ui.notify(`Generating image via ${config.genProvider}/${config.genModelId}...`, "info");
			try {
				const { onUsage } = generationUsageRecorder(pi.appendEntry, config);
				let files: string[];
				if (config.genBackend === "async-task") {
					files = await generateWithAsyncTask(config, { prompt, onUsage, owner: await sessionOwner(cmdCtx) }, cmdCtx.signal);
				} else if (config.genBackend === "chat-completions") {
					files = await generateWithChatCompletions(config, { prompt, onUsage }, cmdCtx.signal);
				} else {
					files = await generateWithSync(config, { prompt, onUsage }, cmdCtx.signal);
				}
				cmdCtx.ui.notify(`Image saved: ${files.join(", ")}`, "info");
			} catch (err) {
				cmdCtx.ui.notify(`Generation failed: ${generationErrorMessage(err)}`, "error");
			} finally { await scheduleBilling(cmdCtx).catch(() => undefined); }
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
				pi.appendEntry("image-generation-config", { ...generationSessionConfig(entries), genEnabled: sub });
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
