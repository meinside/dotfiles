/**
 * lib/google.ts - what extensions/google-decisions.ts and extensions/google-images.ts
 * share: pi's `google-vertex` settings, Vertex tokens minted by the google-auth-library
 * pi itself ships, and pi-ai's retry policy around one JSON POST to Google.
 *
 * Not an extension: pi loads only top-level files and directories with an `index.ts`.
 */

import { createRequire } from "node:module";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

/** pi's own marker for "credentials come from ADC", as pi-ai's google-vertex uses it.
 *  A provider registered with it as `apiKey` is available; requests carry a token. */
export const ADC_MARKER = "gcp-vertex-credentials";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

// ---------------------------------------------------------------- vertex settings

/** Project, location and credentials file from pi's `google-vertex` provider env,
 *  falling back to the process env as pi-ai's google-vertex does. Undefined without a
 *  project or location; which locations a service accepts is the caller's call. */
export function vertexSettings(env: Record<string, string | undefined> | undefined) {
	const value = (name: string) => env?.[name] || process.env[name] || undefined;
	const project = value("GOOGLE_CLOUD_PROJECT") ?? value("GCLOUD_PROJECT");
	const location = value("GOOGLE_CLOUD_LOCATION");
	if (!project || !location) return undefined;
	return { project, location, keyFilename: value("GOOGLE_APPLICATION_CREDENTIALS") };
}

// ---------------------------------------------------------------- auth

export type GoogleAuthCtor = new (options: {
	keyFilename?: string;
	scopes: string[];
}) => { getRequestHeaders(url?: string): Promise<Headers> };

/** `GoogleAuth` from the google-auth-library that pi ships, resolved from pi's package
 *  directory so security fixes arrive with pi updates. Undefined when pi stops shipping
 *  it; tests/google.test.ts fails then. */
export function loadGoogleAuth(packageDir = getPackageDir()): GoogleAuthCtor | undefined {
	try {
		return createRequire(join(packageDir, "package.json"))("google-auth-library").GoogleAuth;
	} catch {
		return undefined;
	}
}

/** Auth headers for one request to `url`. */
export type AuthHeaders = (url: string, apiKey: string | undefined) => Promise<Record<string, string>>;

/** Headers from google-auth-library: a bearer token it caches and refreshes, plus
 *  `x-goog-user-project` when the credentials are a user's with a quota project. */
export function vertexHeaders(GoogleAuth: GoogleAuthCtor, keyFilename: string | undefined): AuthHeaders {
	const auth = new GoogleAuth({ ...(keyFilename ? { keyFilename } : {}), scopes: [CLOUD_PLATFORM_SCOPE] });
	return async (url) => Object.fromEntries(await auth.getRequestHeaders(url));
}

// ---------------------------------------------------------------- errors and retry

/** Error text from a failed response: Google's `error.message`, else the status. */
export function errorText(status: number, body: unknown, label: string): string {
	const error = (body as { error?: { message?: unknown } } | undefined)?.error;
	const message = typeof error?.message === "string" ? error.message : undefined;
	return `${label} error (${status})${message ? `: ${message}` : ""}`;
}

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

// ---------------------------------------------------------------- request

/** The request options of pi's classifier and image calls that a POST honours. */
export interface PostOptions {
	apiKey?: string;
	headers?: Record<string, string | null | undefined>;
	fetch?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxRetries?: number;
	maxRetryDelayMs?: number;
	onResponse?: (response: { status: number; headers: Record<string, string> }) => unknown;
}

/** POST `payload` as JSON and return the parsed body of the first successful response.
 *  Retries per isRetryable (pi's default of 2 retries), fetching auth headers again per
 *  attempt so a token google-auth-library refreshed meanwhile is used. Throws an Error
 *  naming `label` on failure. */
export async function postJson(
	url: string,
	payload: unknown,
	authHeaders: AuthHeaders,
	label: string,
	options: PostOptions | undefined,
): Promise<unknown> {
	const extra = Object.fromEntries(
		Object.entries(options?.headers ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"),
	);
	const maxRetries = options?.maxRetries ?? 2;
	for (let attempt = 0; ; attempt++) {
		try {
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
			await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) });
			const text = await response.text();
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				body = undefined;
			}
			if (!response.ok) throw new HttpError(errorText(response.status, body, label), response.status, response.headers);
			return body;
		} catch (error) {
			if (!(error instanceof HttpError) || !isRetryable(error.status) || attempt >= maxRetries) throw error;
			const delay = retryDelayMs(error.headers, attempt, options?.maxRetryDelayMs);
			if (delay === undefined) throw error;
			await sleep(delay, options?.signal);
		}
	}
}
