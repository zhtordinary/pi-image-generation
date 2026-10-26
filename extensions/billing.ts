export interface ImageGenerationBilling {
	status: "confirmed" | "pending" | "unavailable";
	source?: "apimart-task" | "laozhang-log";
	amount?: number;
	currency: "USD";
	credits?: number;
	quota?: number;
	taskId?: string;
	requestId?: string;
	toolCallId?: string;
	startedAt: number;
	requestedImages?: number;
	returnedImages?: number;
	size?: string;
	resolution?: string;
	quality?: string;
	reason?: "task-pending" | "log-pending" | "credentials-required" | "request-id-missing" | "query-failed" | "amount-missing" | "unsupported-provider";
}

export interface GenerationUsage {
	input: number;
	output: number;
	inputImage: number;
	outputImage: number;
	totalTokens: number;
	usageAvailable: boolean;
}

export interface GenerationReceipt {
	id: string;
	provider: string;
	model: string;
	usage: GenerationUsage;
	billing?: ImageGenerationBilling;
}

export type BillingFetch = (input: string | URL, init: RequestInit, phase: string, proxyUrl?: string) => Promise<Response>;

export function latestGenerationReceipts(entries: readonly unknown[]): GenerationReceipt[] {
	const receipts = new Map<string, GenerationReceipt>();
	for (const entry of entries) {
		const e = entry as any;
		const data = e?.data;
		const billing = data?.billing;
		const id = data?.usageEvent?.id;
		if (e?.type !== "custom" || e.customType !== "image-generation-usage" || data?.version !== 2
			|| typeof id !== "string" || !id.startsWith("image-generation:") || !data.usage
			|| typeof data.provider !== "string" || typeof data.model !== "string"
			|| !billing || !Number.isFinite(billing.startedAt) || billing.startedAt < 0
			|| !["confirmed", "pending", "unavailable"].includes(billing.status)) continue;
		if (billing.taskId && !billingRequestId(billing.taskId)) continue;
		if (billing.requestId && !billingRequestId(billing.requestId)) continue;
		if (receipts.get(id)?.billing?.status === "confirmed" && billing.status !== "confirmed") continue;
		receipts.set(id, { id, provider: data.provider, model: data.model, usage: data.usage, billing });
	}
	return [...receipts.values()];
}

export function generationBillingProvider(baseUrl: string): "apimart" | "laozhang" | undefined {
	try {
		const url = new URL(baseUrl);
		if (url.protocol !== "https:" || url.username || url.password || url.port || !/^\/v1\/?$/.test(url.pathname)) return undefined;
		if (url.hostname === "api.apimart.ai") return "apimart";
		if (["api.laozhang.ai", "api2.laozhang.ai"].includes(url.hostname)) return "laozhang";
	} catch { /* Custom providers retain token estimates only. */ }
	return undefined;
}

export function billingRequestId(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,200}$/.test(value) ? value : undefined;
}

export function apimartTaskBilling(task: Record<string, any>, context: ImageGenerationBilling): ImageGenerationBilling {
	const terminal = ["completed", "success", "failed", "error", "canceled", "cancelled"].includes(String(task.status));
	const amount = typeof task.cost === "number" && Number.isFinite(task.cost) && task.cost >= 0 ? task.cost : undefined;
	const credits = typeof task.credits_cost === "number" && Number.isFinite(task.credits_cost) && task.credits_cost >= 0 ? task.credits_cost : undefined;
	// APIMart defines ten credits per USD; never interpret a missing amount as zero.
	const charged = amount ?? (credits === undefined ? undefined : credits / 10);
	if (!terminal || charged === undefined) return { ...context, status: "pending", reason: terminal ? "amount-missing" : "task-pending" };
	if (amount !== undefined && credits !== undefined && Math.abs(amount - credits / 10) > 0.000001) {
		return { ...context, status: "pending", reason: "amount-missing" };
	}
	return { ...context, status: "confirmed", source: "apimart-task", amount: charged, currency: "USD",
		...(credits === undefined ? {} : { credits }), reason: undefined };
}

export async function queryLaozhangCharge(
	billing: ImageGenerationBilling,
	model: string,
	baseUrl: string,
	request: BillingFetch,
	proxyUrl?: string,
	accessToken = process.env.PI_IMAGE_GEN_LAOZHANG_ACCESS_TOKEN,
	signal?: AbortSignal,
): Promise<ImageGenerationBilling> {
	if (generationBillingProvider(baseUrl) !== "laozhang") return { ...billing, status: "unavailable", reason: "unsupported-provider" };
	if (!billing.requestId) return { ...billing, status: "unavailable", reason: "request-id-missing" };
	if (!accessToken) return { ...billing, status: "unavailable", reason: "credentials-required" };
	const end = Math.floor(Date.now() / 1000);
	const matches = new Map<string, Record<string, any>>();
	let complete = false;
	try {
		for (let page = 0; page < 10; page++) {
			const url = new URL("/api/log/self", baseUrl);
			url.search = new URLSearchParams({ p: String(page), type: "2", model_name: model,
				start_timestamp: String(Math.floor(billing.startedAt / 1000) - 120), end_timestamp: String(end) }).toString();
			const timeout = AbortSignal.timeout(8_000);
			const res = await request(url, { method: "GET", headers: { authorization: accessToken, accept: "application/json" },
				redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, "billing query", proxyUrl);
			if (!res.ok) throw new Error("billing query failed");
			const payload = await res.json() as { success?: boolean; data?: Record<string, any>[] };
			if (payload.success !== true || !Array.isArray(payload.data)) throw new Error("invalid billing query");
			for (const row of payload.data) {
				if (row.request_id === billing.requestId && row.model_name === model && row.type === 2) {
					matches.set(JSON.stringify([row.id ?? null, row.created_at, row.request_id, row.quota]), row);
				}
			}
			if (payload.data.length < 10) { complete = true; break; }
		}
		if (!complete || matches.size !== 1) return { ...billing, status: "pending", reason: "log-pending" };
		const row = [...matches.values()][0];
		if (!Number.isSafeInteger(row.quota) || row.quota < 0) return { ...billing, status: "pending", reason: "amount-missing" };
		return { ...billing, status: "confirmed", source: "laozhang-log", amount: row.quota / 500_000, quota: row.quota, reason: undefined };
	} catch {
		// A ledger outage cannot discard a generated image or expose an account response.
		return { ...billing, status: "pending", reason: "query-failed" };
	}
}
