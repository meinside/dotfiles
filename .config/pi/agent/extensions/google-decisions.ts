/**
 * google-decisions.ts - Gemini decision models on the Google credentials pi already has
 *
 * Registers Gemini decision models as classifiers, so codemode's `models.classify()`
 * (and `ctx.modelRegistry.classify()`) reach them like any built-in decision model:
 * `google-decisions` (MODELS) on the `google` provider's API key, and
 * `google-vertex-decisions` (VERTEX_MODELS) on the `google-vertex` provider's
 * credentials, project and location.
 *
 * Why an extension: Google serves these only on its own Decisions API (`.../decisions`),
 * which none of pi's classifier APIs speak. It is close to TypeSafe's System One but not
 * the same: `input` instead of `state`, a bool's `criteria` as
 * `true_description`/`false_description`, and Google's own auth.
 *
 * Credentials are read from pi at session start; a provider whose credentials are
 * missing is not registered, so a machine without them lists nothing. Vertex tokens:
 * extensions/lib/google.ts.
 *
 * REMOVE once pi supports Gemini decision models itself, along with
 * tests/google-decisions.test.ts and the README row; extensions/lib/google.ts and
 * tests/google.test.ts too once google-images.ts is gone as well. Two signals,
 * whichever comes first:
 *   - at session start, if pi already lists a classifier model under `google` or
 *     `google-vertex`, the matching provider here is not registered and pi warns once;
 *     with both covered this file does nothing at all;
 *   - the last case in tests/google-decisions.test.ts fails in check.sh when the
 *     installed pi-ai ships a Google classifier model or API.
 * Nothing else depends on the provider names: AGENTS.md picks classifiers by listing
 * them, not by id.
 */

import type {
	ClassifierAnswer,
	ClassifierContext,
	ClassifierResult,
	ProviderClassifier,
	Usage,
} from "@earendil-works/pi-ai";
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

const PROVIDER = "google-decisions";
const API = "google-decisions";
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const LABEL = "Gemini Decisions";

const VERTEX_PROVIDER = "google-vertex-decisions";
const VERTEX_API = "google-vertex-decisions";
const VERTEX_LABEL = "Vertex Decisions";
/** Preview: only these endpoints serve the Decisions API. A regional location such as
 *  us-central1 is not mapped onto one of them: that would move data to a location
 *  pi's config did not choose, so such a machine gets no Vertex provider. */
const VERTEX_HOSTS: Record<string, string> = {
	global: "aiplatform.googleapis.com",
	us: "aiplatform.us.rep.googleapis.com",
	eu: "aiplatform.eu.rep.googleapis.com",
};
/** Vertex has no free tier; USD per 1M input tokens. */
const VERTEX_INPUT_PRICE_PER_M = 0.1;
/** Only `gemini-decision-2` is served on Vertex during the preview. */
const VERTEX_MODELS = [{ id: "gemini-decision-2", name: "Gemini Decision 2 (Vertex)" }];

/**
 * USD per 1M input tokens. 0 because the key here is on the Gemini API free tier, which
 * Google lets use these models (and, unlike the paid tier, uses their input to improve
 * its products). A paid-tier key pays 0.10; set that here on such a machine, so the
 * cost AGENTS.md has the model quote before a bulk run is not understated.
 */
const INPUT_PRICE_PER_M = 0;

const MODELS = [
	{ id: "gemini-decision-2", name: "Gemini Decision 2" },
	{ id: "gemini-decision-1", name: "Gemini Decision 1" },
];

// ---------------------------------------------------------------- wire format

/** pi's classifier context as a Decisions API request body. */
export function wireRequest(modelId: string, context: ClassifierContext): Record<string, unknown> {
	const state = JSON.stringify(context.state);
	const images = context.images ?? [];
	// The API joins adjacent text blocks with no separator, hence the newline.
	const input =
		images.length === 0
			? state
			: [
					{ type: "text", text: `${state}\n` },
					...images.map((image) => ({ type: "image", data: image.data, mime_type: image.mimeType })),
				];
	const questions = Object.fromEntries(
		Object.entries(context.questions).map(([id, q]) => [
			id,
			q.type === "bool"
				? {
						type: "noul",
						instructions: q.instructions,
						criteria: { true_description: q.criteria.true, false_description: q.criteria.false },
					}
				: q,
		]),
	);
	return { model: modelId, input, questions };
}

function num(label: string, value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} returned an invalid ${field}`);
	return value;
}

/** The response's `answers` map in pi's answer shapes. A score stays the expected level
 *  index, 0 to `criteria.length - 1`, which is both the API's and pi's convention. */
export function parseAnswers(
	answers: unknown,
	context: ClassifierContext,
	label = LABEL,
): Record<string, ClassifierAnswer> {
	if (typeof answers !== "object" || answers === null) throw new Error(`${label} returned no answers`);
	const byId = answers as Record<string, Record<string, unknown> | undefined>;
	return Object.fromEntries(
		Object.entries(context.questions).map(([id, q]): [string, ClassifierAnswer] => {
			const a = byId[id];
			if (!a) throw new Error(`${label} did not return an answer for ${id}`);
			if (q.type === "bool") {
				if (a.type !== "noul") throw new Error(`${label} did not return a yes/no answer for ${id}`);
				return [id, { type: "bool", probability: num(label, a.noul, `probability for ${id}`) }];
			}
			if (a.type !== q.type) throw new Error(`${label} did not return a ${q.type} answer for ${id}`);
			if (q.type === "score") {
				return [
					id,
					{ type: "score", score: num(label, a.score, `score for ${id}`), confidence: num(label, a.confidence, `confidence for ${id}`) },
				];
			}
			if (typeof a.choice !== "string" || typeof a.probabilities !== "object" || a.probabilities === null) {
				throw new Error(`${label} returned an invalid choice for ${id}`);
			}
			return [
				id,
				{
					type: "choice",
					choice: a.choice,
					probabilities: a.probabilities as Record<string, number>,
					confidence: num(label, a.confidence, `confidence for ${id}`),
				},
			];
		}),
	);
}

/** Token usage priced at INPUT_PRICE_PER_M; output is always 0 tokens. */
export function parseUsage(usage: unknown, price = INPUT_PRICE_PER_M): Usage | undefined {
	const tokens = (usage as { total_input_tokens?: unknown } | undefined)?.total_input_tokens;
	if (typeof tokens !== "number" || !Number.isFinite(tokens)) return undefined;
	const input = (tokens * price) / 1e6;
	return {
		input: tokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input },
	};
}

/** A key as a literal `apiKey` value: pi reads a leading `!` as a command and `$` as a
 *  variable, so both are escaped ($$ and $!). */
export function literalKey(key: string): string {
	const escaped = key.replaceAll("$", "$$$$");
	return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

/** The Vertex endpoint and credentials file from pi's `google-vertex` settings, read
 *  the way pi-ai's google-vertex reads them; undefined when they name no project or a
 *  location the Decisions API does not serve. */
export function vertexTarget(env: Record<string, string | undefined> | undefined) {
	const settings = vertexSettings(env);
	const host = settings ? VERTEX_HOSTS[settings.location] : undefined;
	if (!settings || !host) return undefined;
	return {
		baseUrl: `https://${host}/v1beta1/projects/${encodeURIComponent(settings.project)}/locations/${settings.location}`,
		keyFilename: settings.keyFilename,
	};
}

// ---------------------------------------------------------------- classify

const apiKeyHeaders: AuthHeaders = async (_url, apiKey) => {
	if (!apiKey) throw new Error(`${LABEL}: no Gemini API key`);
	return { "x-goog-api-key": apiKey };
};

/** A classifier for one provider. `label` names the service in errors, so a Vertex
 *  failure does not read as the Gemini API's. */
export const makeClassify =
	(authHeaders: AuthHeaders, label = LABEL): ProviderClassifier["classify"] =>
	async (model, context, options) => {
		const output: ClassifierResult = {
			api: model.api,
			provider: model.provider,
			model: model.id,
			answers: {},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		try {
			const url = `${model.baseUrl.replace(/\/+$/, "")}/decisions`;
			let payload: unknown = wireRequest(model.id, context);
			payload = (await options?.onPayload?.(payload, model)) ?? payload;
			const body = await postJson(url, payload, authHeaders, label, {
				...options,
				onResponse: (response) => options?.onResponse?.(response, model),
			});
			// Set before parsing answers: a request with malformed answers was still billed.
			const price = model.provider === VERTEX_PROVIDER ? VERTEX_INPUT_PRICE_PER_M : INPUT_PRICE_PER_M;
			const usage = parseUsage((body as { usage?: unknown } | undefined)?.usage, price);
			if (usage) output.usage = usage;
			output.answers = parseAnswers((body as { answers?: unknown } | undefined)?.answers, context, label);
		} catch (error) {
			output.answers = {};
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
		}
		return output;
	};

// ---------------------------------------------------------------- registration

function classifierModels(models: Array<{ id: string; name: string }>, api: string, price: number) {
	return models.map((m) => ({
		type: "classifier" as const,
		id: m.id,
		name: m.name,
		api,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: price, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
	}));
}

/** The extension, with google-auth-library's loader injectable for tests. */
export const createExtension = (loadAuth: () => GoogleAuthCtor | undefined) => (pi: ExtensionAPI) => {
	const warned = new Set<string>();
	pi.on("session_start", async (_event, ctx) => {
		const registry = ctx.modelRegistry;
		/** False, after unregistering ours and warning once, when pi lists its own. */
		const stillNeeded = (piProvider: string, ours: string) => {
			if (registry.getModelsOfType("classifier", piProvider).length === 0) return true;
			pi.unregisterProvider(ours);
			if (!warned.has(piProvider) && ctx.hasUI) {
				warned.add(piProvider);
				ctx.ui.notify(
					`pi now lists Gemini decision models under \`${piProvider}\`: the \`${ours}\` provider of ` +
						"extensions/google-decisions.ts is redundant. Remove it (see the file's header).",
					"warning",
				);
			}
			return false;
		};

		if (stillNeeded("google", PROVIDER)) {
			const key = await registry.getApiKeyForProvider("google").catch(() => undefined);
			if (key) {
				pi.registerProvider(PROVIDER, {
					name: "Google Decisions",
					baseUrl: BASE_URL,
					apiKey: literalKey(key),
					models: classifierModels(MODELS, API, INPUT_PRICE_PER_M),
					classifiers: { [API]: { classify: makeClassify(apiKeyHeaders) } },
				});
			} else pi.unregisterProvider(PROVIDER);
		}

		if (stillNeeded("google-vertex", VERTEX_PROVIDER)) {
			const auth = await registry.getProviderAuth("google-vertex").catch(() => undefined);
			const target = auth ? vertexTarget(auth.env) : undefined;
			const GoogleAuth = target ? loadAuth() : undefined;
			if (target && GoogleAuth) {
				pi.registerProvider(VERTEX_PROVIDER, {
					name: "Google Vertex Decisions",
					baseUrl: target.baseUrl,
					// Availability only: requests authenticate with google-auth-library's token.
					apiKey: ADC_MARKER,
					models: classifierModels(VERTEX_MODELS, VERTEX_API, VERTEX_INPUT_PRICE_PER_M),
					classifiers: {
						[VERTEX_API]: { classify: makeClassify(vertexHeaders(GoogleAuth, target.keyFilename), VERTEX_LABEL) },
					},
				});
			} else pi.unregisterProvider(VERTEX_PROVIDER);
		}
	});
};

export default createExtension(() => loadGoogleAuth());
