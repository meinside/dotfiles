/**
 * google-images.ts - Gemini image models on Vertex, on the credentials pi already has
 *
 * Registers Gemini's native image models (MODELS) as the `google-vertex-images`
 * provider on the `google-vertex` provider's credentials and project, so codemode's
 * `models.generateImages()` (and `ctx.modelRegistry.generateImages()`) reach them like
 * pi's built-in OpenRouter ones. pi's own Google providers are chat-only.
 *
 * Vertex only: the Gemini API's free tier serves no image model, so a provider on the
 * `google` key could only list models that fail there. Tokens: extensions/lib/google.ts.
 *
 * REMOVE once pi generates images with Gemini on Vertex itself, along with
 * tests/google-images.test.ts and the README row; extensions/lib/google.ts and
 * tests/google.test.ts too once google-decisions.ts is gone as well. Two signals,
 * whichever comes first:
 *   - at session start, if pi already lists an image model under `google-vertex`, this
 *     provider is not registered and pi warns once;
 *   - the last case in tests/google-images.test.ts fails in check.sh when the installed
 *     pi-ai ships a Google image model or API.
 * Nothing else depends on the provider name: scripts pick image models by listing them.
 */

import type { ImagesContext, ImagesOutputContent, ProviderImages, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	ADC_MARKER,
	type AuthHeaders,
	type GoogleAuthCtor,
	loadGoogleAuth,
	postJson,
	vertexHeaders,
	vertexSettings,
} from "./lib/google.ts";

// ---------------------------------------------------------------- config

const PROVIDER = "google-vertex-images";
const API = "google-vertex-images";
const LABEL = "Vertex Images";
/** The only location registered: MODELS carries global prices (regional ones differ),
 *  and picking a regional endpoint is a data-residency choice this file should not make. */
const LOCATION = "global";
const HOST = "aiplatform.googleapis.com";

/**
 * USD per 1M tokens, Vertex global, from cloud.google.com/vertex-ai/generative-ai/pricing.
 * `imageOutput` prices image tokens, `output` the text and thinking, as pi-ai has it.
 * Gemini 2.5 Flash Image is left out: deprecated in favour of 3.1 Flash-Lite Image.
 */
const MODELS = [
	{
		id: "gemini-3.1-flash-lite-image",
		name: "Gemini 3.1 Flash-Lite Image (Vertex)",
		cost: { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0, imageOutput: 30 },
	},
	{
		id: "gemini-3.1-flash-image",
		name: "Gemini 3.1 Flash Image (Vertex)",
		cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0, imageOutput: 60 },
	},
	{
		id: "gemini-nano-banana-2.1",
		name: "Gemini Nano Banana 2.1 (Vertex)",
		cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0, imageOutput: 30 },
	},
	{
		id: "gemini-nano-banana-3",
		name: "Gemini Nano Banana 3 (Vertex)",
		cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0, imageOutput: 30 },
	},
	{
		id: "gemini-3-pro-image",
		name: "Gemini 3 Pro Image (Vertex)",
		cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0, imageOutput: 120 },
	},
];

type Cost = (typeof MODELS)[number]["cost"];

// ---------------------------------------------------------------- wire format

/** pi's image request as a Vertex generateContent body. */
export function wireRequest(
	context: ImagesContext,
	options?: { aspectRatio?: string; size?: string },
): Record<string, unknown> {
	const parts = context.input.map((block) =>
		block.type === "text" ? { text: block.text } : { inlineData: { mimeType: block.mimeType, data: block.data } },
	);
	const imageConfig = {
		...(options?.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
		...(options?.size ? { imageSize: options.size } : {}),
	};
	return {
		contents: [{ role: "user", parts }],
		generationConfig: {
			responseModalities: ["TEXT", "IMAGE"],
			...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
		},
	};
}

type Part = { text?: unknown; thought?: unknown; inlineData?: { mimeType?: unknown; data?: unknown } };

/** The first candidate's images and text, in order. Thought parts, including the draft
 *  images Gemini 3 Pro Image thinks with, are left out: they are not the answer. */
export function parseOutput(body: unknown): { output: ImagesOutputContent[]; why: string } {
	const b = body as {
		candidates?: Array<{ content?: { parts?: Part[] }; finishReason?: unknown; finishMessage?: unknown }>;
		promptFeedback?: { blockReason?: unknown; blockReasonMessage?: unknown };
	};
	const candidate = b?.candidates?.[0];
	const output: ImagesOutputContent[] = [];
	for (const part of candidate?.content?.parts ?? []) {
		if (part.thought) continue;
		const data = part.inlineData?.data;
		if (typeof data === "string" && data) {
			const mimeType = typeof part.inlineData?.mimeType === "string" ? part.inlineData.mimeType : "image/png";
			output.push({ type: "image", data, mimeType });
		} else if (typeof part.text === "string" && part.text) output.push({ type: "text", text: part.text });
	}
	const reason = b?.promptFeedback?.blockReason ?? candidate?.finishReason;
	const message = b?.promptFeedback?.blockReasonMessage ?? candidate?.finishMessage;
	const why = [reason, message].filter((x) => typeof x === "string" && x).join(": ");
	return { output, why };
}

/** Vertex's usageMetadata in pi's shape, priced like pi-ai's calculateCost: image tokens
 *  at `imageOutput`, the rest of output at `output`, and all output as image tokens when
 *  Vertex does not report the split, so the price never undercharges. */
export function parseUsage(meta: unknown, cost: Cost): Usage | undefined {
	const m = meta as Record<string, unknown> | undefined;
	const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
	if (!m || typeof m.promptTokenCount !== "number") return undefined;
	const cacheRead = n(m.cachedContentTokenCount);
	const input = Math.max(0, n(m.promptTokenCount) - cacheRead);
	const thoughts = n(m.thoughtsTokenCount);
	const output = n(m.candidatesTokenCount) + thoughts;
	const details = Array.isArray(m.candidatesTokensDetails) ? m.candidatesTokensDetails : [];
	const image = details.find((d: { modality?: unknown }) => d?.modality === "IMAGE") as { tokenCount?: unknown } | undefined;
	const imageOutput = image ? n(image.tokenCount) : undefined;
	const imageTokens = Math.min(output, imageOutput ?? output);
	const costIn = (input * cost.input) / 1e6;
	const costCache = (cacheRead * cost.cacheRead) / 1e6;
	const costOut = ((output - imageTokens) * cost.output + imageTokens * cost.imageOutput) / 1e6;
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		reasoning: thoughts,
		...(imageOutput !== undefined ? { imageOutput } : {}),
		totalTokens: Math.max(input + cacheRead + output, n(m.totalTokenCount)),
		cost: { input: costIn, output: costOut, cacheRead: costCache, cacheWrite: 0, total: costIn + costCache + costOut },
	};
}

// ---------------------------------------------------------------- generate

export const makeGenerate =
	(authHeaders: AuthHeaders): ProviderImages["generateImages"] =>
	async (model, context, options) => {
		const result = {
			api: model.api,
			provider: model.provider,
			model: model.id,
			output: [] as ImagesOutputContent[],
			stopReason: "stop" as "stop" | "error" | "aborted",
			timestamp: Date.now(),
		} as Awaited<ReturnType<ProviderImages["generateImages"]>>;
		try {
			const url = `${model.baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(model.id)}:generateContent`;
			let payload: unknown = wireRequest(context, options);
			payload = (await options?.onPayload?.(payload, model)) ?? payload;
			const body = await postJson(url, payload, authHeaders, LABEL, {
				...options,
				onResponse: (response) => options?.onResponse?.(response, model),
			});
			// Set before checking the output: a request that produced no image was still billed.
			const cost = MODELS.find((m) => m.id === model.id)?.cost ?? (model.cost as Cost);
			const usage = parseUsage((body as { usageMetadata?: unknown } | undefined)?.usageMetadata, cost);
			if (usage) result.usage = usage;
			const responseId = (body as { responseId?: unknown } | undefined)?.responseId;
			if (typeof responseId === "string") result.responseId = responseId;
			const { output, why } = parseOutput(body);
			result.output = output;
			if (!output.some((block) => block.type === "image")) {
				throw new Error(`${LABEL}: no image returned${why ? ` (${why})` : ""}`);
			}
		} catch (error) {
			result.stopReason = options?.signal?.aborted ? "aborted" : "error";
			result.errorMessage = error instanceof Error ? error.message : String(error);
		}
		return result;
	};

// ---------------------------------------------------------------- registration

/** The Vertex base URL for publisher models, from pi's `google-vertex` settings;
 *  undefined without a project or outside LOCATION. */
export function vertexTarget(env: Record<string, string | undefined> | undefined) {
	const settings = vertexSettings(env);
	if (!settings || settings.location !== LOCATION) return undefined;
	return {
		baseUrl: `https://${HOST}/v1/projects/${encodeURIComponent(settings.project)}/locations/${LOCATION}/publishers/google/models`,
		keyFilename: settings.keyFilename,
	};
}

/** The extension, with google-auth-library's loader injectable for tests. */
export const createExtension = (loadAuth: () => GoogleAuthCtor | undefined) => (pi: ExtensionAPI) => {
	let warned = false;
	pi.on("session_start", async (_event, ctx) => {
		const registry = ctx.modelRegistry;
		if (registry.getModelsOfType("image", "google-vertex").length > 0) {
			pi.unregisterProvider(PROVIDER);
			if (!warned && ctx.hasUI) {
				warned = true;
				ctx.ui.notify(
					`pi now lists image models under \`google-vertex\`: the \`${PROVIDER}\` provider of ` +
						"extensions/google-images.ts is redundant. Remove it (see the file's header).",
					"warning",
				);
			}
			return;
		}
		const auth = await registry.getProviderAuth("google-vertex").catch(() => undefined);
		const target = auth ? vertexTarget(auth.env) : undefined;
		const GoogleAuth = target ? loadAuth() : undefined;
		if (!target || !GoogleAuth) {
			pi.unregisterProvider(PROVIDER);
			return;
		}
		pi.registerProvider(PROVIDER, {
			name: "Google Vertex Images",
			baseUrl: target.baseUrl,
			// Availability only: requests authenticate with google-auth-library's token.
			apiKey: ADC_MARKER,
			models: MODELS.map((m) => ({
				type: "image" as const,
				id: m.id,
				name: m.name,
				api: API,
				input: ["text", "image"] as ("text" | "image")[],
				output: ["image", "text"] as ("text" | "image")[],
				cost: m.cost,
			})),
			images: { [API]: { generateImages: makeGenerate(vertexHeaders(GoogleAuth, target.keyFilename)) } },
		});
	});
};

export default createExtension(() => loadGoogleAuth());
