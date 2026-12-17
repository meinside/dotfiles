/**
 * google-decisions.ts - Gemini decision models on the Google credentials pi already has
 *
 * Registers Gemini decision models as classifiers, so codemode's `models.classify()`
 * (and `ctx.modelRegistry.classify()`) reach them like any built-in decision model:
 *
 *   google-decisions          gemini-decision-2, -1   the `google` provider's API key
 *   google-vertex-decisions   gemini-decision-2       the `google-vertex` provider's
 *                                                     credentials, project and location
 *
 * Why an extension: Google serves these only on its own Decisions API (`.../decisions`),
 * which none of pi's classifier APIs speak. It is close to TypeSafe's System One but not
 * the same: `input` instead of `state`, a bool's `criteria` as
 * `true_description`/`false_description`, and Google's own auth. pi 1.10.0 lists these
 * models only through OpenRouter, billed there.
 *
 * Credentials are read from pi at session start; a provider whose credentials are
 * missing is not registered, so a machine without them lists nothing. Vertex needs an
 * OAuth token minted from those credentials, which pi does not hand out: it is minted by
 * the `google-auth-library` copy pi itself ships for its Vertex chat models, loaded from
 * pi's package directory, never a copy of our own. Security fixes to it therefore arrive
 * with pi updates, and a pi that stops shipping it fails a case in check.sh.
 *
 * REMOVE once pi supports Gemini decision models itself, along with
 * tests/google-decisions.test.ts and the README row. Two signals, whichever comes first:
 *   - at session start, if pi already lists a classifier model under `google` or
 *     `google-vertex`, the matching provider here is not registered and pi warns once;
 *     with both covered this file does nothing at all;
 *   - the last case in tests/google-decisions.test.ts fails in check.sh when the
 *     installed pi-ai ships a Google classifier model or API.
 * Nothing else depends on the provider names: AGENTS.md picks classifiers by listing
 * them, not by id.
 */

import { createRequire } from "node:module";
import { join } from "node:path";
import type {
	ClassifierAnswer,
	ClassifierContext,
	ClassifierResult,
	ProviderClassifier,
	Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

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
/** pi's own marker for "credentials come from ADC", as pi-ai's google-vertex uses it. */
const ADC_MARKER = "gcp-vertex-credentials";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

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

/** Error text from a failed response: Google's `error.message`, else the status. */
export function errorText(status: number, body: unknown, label = LABEL): string {
	const error = (body as { error?: { message?: unknown; code?: unknown } } | undefined)?.error;
	const message = typeof error?.message === "string" ? error.message : undefined;
	return `${label} error (${status})${message ? `: ${message}` : ""}`;
}

/** A key as a literal `apiKey` value: pi reads a leading `!` as a command and `$` as a
 *  variable, so both are escaped ($$ and $!). */
export function literalKey(key: string): string {
	const escaped = key.replaceAll("$", "$$$$");
	return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

// ---------------------------------------------------------------- vertex auth

type GoogleAuthCtor = new (options: {
	keyFilename?: string;
	scopes: string[];
}) => { getRequestHeaders(url?: string): Promise<Headers> };

/** `GoogleAuth` from the google-auth-library that pi ships, resolved from pi's package
 *  directory so it follows pi's own updates. Undefined when pi no longer ships it. */
export function loadGoogleAuth(packageDir = getPackageDir()): GoogleAuthCtor | undefined {
	try {
		return createRequire(join(packageDir, "package.json"))("google-auth-library").GoogleAuth;
	} catch {
		return undefined;
	}
}

/** The Vertex endpoint and credentials file from pi's `google-vertex` settings, read
 *  the way pi-ai's google-vertex reads them; undefined when they name no project or a
 *  location the Decisions API does not serve. */
export function vertexTarget(env: Record<string, string | undefined> | undefined) {
	const value = (name: string) => env?.[name] || process.env[name] || undefined;
	const project = value("GOOGLE_CLOUD_PROJECT") ?? value("GCLOUD_PROJECT");
	const location = value("GOOGLE_CLOUD_LOCATION");
	const host = location ? VERTEX_HOSTS[location] : undefined;
	if (!project || !host) return undefined;
	return {
		baseUrl: `https://${host}/v1beta1/projects/${encodeURIComponent(project)}/locations/${location}`,
		keyFilename: value("GOOGLE_APPLICATION_CREDENTIALS"),
	};
}

// ---------------------------------------------------------------- classify

/** Auth headers for one request to `url`. */
type AuthHeaders = (url: string, apiKey: string | undefined) => Promise<Record<string, string>>;

const apiKeyHeaders: AuthHeaders = async (_url, apiKey) => {
	if (!apiKey) throw new Error(`${LABEL}: no Gemini API key`);
	return { "x-goog-api-key": apiKey };
};

/** Headers from google-auth-library: a bearer token it caches and refreshes, plus
 *  `x-goog-user-project` when the credentials are a user's with a quota project. */
export function vertexHeaders(GoogleAuth: GoogleAuthCtor, keyFilename: string | undefined): AuthHeaders {
	const auth = new GoogleAuth({ ...(keyFilename ? { keyFilename } : {}), scopes: [CLOUD_PLATFORM_SCOPE] });
	return async (url) => Object.fromEntries(await auth.getRequestHeaders(url));
}

// ---------------------------------------------------------------- retry

/** Retried statuses, as pi-ai's own provider retry has them (utils/provider-retry.js):
 *  timeouts, conflicts, rate limits and server errors. A network failure is retried
 *  too; anything else (400 safety blocks, 403 permissions) fails at once. */
export function isRetryable(status: number | undefined): boolean {
	return status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
}

/** Delay before retry `index` (0-based): the server's Retry-After when it sends one,
 *  else pi-ai's backoff, 0.5 s doubling to at most 8 s, less up to 25% jitter. A
 *  requested wait above `maxDelayMs` (pi's `maxRetryDelayMs`, 60 s by default, 0 for
 *  no cap) returns undefined: fail now and let the caller decide, as pi-ai does. */
export function retryDelayMs(
	headers: Headers | undefined,
	index: number,
	maxDelayMs = 60_000,
	random = Math.random,
): number | undefined {
	const afterMs = Number.parseFloat(headers?.get("retry-after-ms") ?? "");
	const after = headers?.get("retry-after");
	const requested = Number.isFinite(afterMs)
		? afterMs
		: after
			? Number.isNaN(Number.parseFloat(after))
				? Date.parse(after) - Date.now()
				: Number.parseFloat(after) * 1000
			: undefined;
	if (requested !== undefined && Number.isFinite(requested)) {
		return maxDelayMs > 0 && requested > maxDelayMs ? undefined : Math.max(0, requested);
	}
	return Math.min(0.5 * 2 ** index, 8) * 1000 * (1 - random() * 0.25);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("Request aborted"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Request aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

class HttpError extends Error {
	readonly status: number | undefined;
	readonly headers: Headers | undefined;
	constructor(message: string, status: number | undefined, headers?: Headers) {
		super(message);
		this.status = status;
		this.headers = headers;
	}
}

// ---------------------------------------------------------------- classify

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
			const extra = Object.fromEntries(
				Object.entries(options?.headers ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"),
			);
			const maxRetries = options?.maxRetries ?? 2;
			let body: unknown;
			for (let attempt = 0; ; attempt++) {
				try {
					// Per attempt: a fresh timeout, and auth headers google-auth-library may have refreshed.
					const auth = await authHeaders(url, options?.apiKey);
					const timeout = options?.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
					const signal =
						options?.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options?.signal ?? timeout);
					const response = await (options?.fetch ?? fetch)(url, {
						method: "POST",
						headers: { "content-type": "application/json", ...extra, ...auth },
						body: JSON.stringify(payload),
						signal,
					}).catch((error: unknown) => {
						if (options?.signal?.aborted) throw error;
						throw new HttpError(`${label} request failed: ${error instanceof Error ? error.message : error}`, undefined);
					});
					await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
					const text = await response.text();
					try {
						body = JSON.parse(text);
					} catch {
						body = undefined;
					}
					if (!response.ok) throw new HttpError(errorText(response.status, body, label), response.status, response.headers);
					break;
				} catch (error) {
					if (!(error instanceof HttpError) || !isRetryable(error.status) || attempt >= maxRetries) throw error;
					const delay = retryDelayMs(error.headers, attempt, options?.maxRetryDelayMs);
					if (delay === undefined) throw error;
					await sleep(delay, options?.signal);
				}
			}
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
