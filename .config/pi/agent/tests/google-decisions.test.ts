/**
 * extensions/google-decisions.ts translates pi's classifier calls to Google's Decisions
 * API, which pi does not speak itself, for the Gemini API and for Vertex. The cases pin
 * the translation both ways against the shapes in Google's docs
 * (aistudio.google.com/docs/decisions-api, docs.cloud.google.com/gemini/platform/models/
 * capabilities/decisions), and run the registered classifiers over a stubbed fetch and a
 * stubbed GoogleAuth: no request leaves the machine and no credential is read.
 *
 * Vertex tokens come from the google-auth-library pi ships; one case fails when pi
 * stops shipping it. The last case fails once the installed pi-ai ships a Google
 * classifier model or API: that is the signal to delete the extension, this file and
 * its README row.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { piPackageDir, redirectPiImports } from "./lib.ts";

redirectPiImports();

// Dynamic, so the hook above is installed before the module's own imports run.
const mod = await import("../extensions/google-decisions.ts");
const {
	wireRequest,
	parseAnswers,
	parseUsage,
	errorText,
	literalKey,
	vertexTarget,
	loadGoogleAuth,
	createExtension,
	isRetryable,
	retryDelayMs,
} = mod;

const questions = {
	ok: { type: "bool", instructions: "Approved?", criteria: { true: "Approval", false: "No approval" } },
	dept: { type: "choice", instructions: "Which team?", criteria: { billing: "Money", tech: "Bugs" } },
	risk: { type: "score", instructions: "How risky?", criteria: ["none", "some", "high"] },
} as const;

const answers = {
	ok: { type: "noul", noul: 0.94, confidence: 0.94 },
	dept: { type: "choice", choice: "tech", probabilities: { billing: 0.2, tech: 0.8 }, confidence: 0.8 },
	risk: { type: "score", score: 1.12, legend: { 0: "none", 1: "some", 2: "high" }, probabilities: {}, confidence: 0.7 },
};

test("request: state as JSON text, bool as noul with described criteria, others unchanged", () => {
	const body = wireRequest("gemini-decision-2", { state: { a: 1 }, questions });
	assert.deepEqual(body, {
		model: "gemini-decision-2",
		input: '{"a":1}',
		questions: {
			ok: {
				type: "noul",
				instructions: "Approved?",
				criteria: { true_description: "Approval", false_description: "No approval" },
			},
			dept: questions.dept,
			risk: questions.risk,
		},
	});
});

test("request: images follow the state as content blocks with snake_case mime_type", () => {
	const body = wireRequest("m", {
		state: { a: 1 },
		images: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
		questions: { ok: questions.ok },
	});
	assert.deepEqual(body.input, [
		{ type: "text", text: '{"a":1}\n' },
		{ type: "image", data: "QUJD", mime_type: "image/png" },
	]);
});

test("response: noul becomes bool, score stays the expected level index", () => {
	assert.deepEqual(parseAnswers(answers, { state: {}, questions }), {
		ok: { type: "bool", probability: 0.94 },
		dept: { type: "choice", choice: "tech", probabilities: { billing: 0.2, tech: 0.8 }, confidence: 0.8 },
		risk: { type: "score", score: 1.12, confidence: 0.7 },
	});
});

test("response: a missing or mistyped answer is an error, not a silent default", () => {
	assert.throws(() => parseAnswers({ ok: answers.ok }, { state: {}, questions }), /did not return an answer for dept/);
	assert.throws(
		() => parseAnswers({ ...answers, ok: { type: "choice", choice: "x" } }, { state: {}, questions }),
		/yes\/no answer for ok/,
	);
	assert.throws(() => parseAnswers({ ...answers, ok: { type: "noul", noul: "high" } }, { state: {}, questions }), /probability for ok/);
});

test("usage: input tokens priced per million, absent usage left out", () => {
	const usage = parseUsage({ total_input_tokens: 2_000_000, total_output_tokens: 0 }, 0.1);
	assert.equal(usage?.input, 2_000_000);
	assert.equal(usage?.output, 0);
	assert.ok(Math.abs((usage?.cost.total ?? 0) - 0.2) < 1e-12);
	assert.equal(parseUsage(undefined), undefined);
});

test("errors carry Google's message; keys survive pi's $ and ! syntax", () => {
	assert.equal(errorText(400, { error: { code: "safety", message: "blocked" } }), "Gemini Decisions error (400): blocked");
	assert.equal(errorText(502, undefined), "Gemini Decisions error (502)");
	assert.equal(literalKey("AIzaPlain"), "AIzaPlain");
	assert.equal(literalKey("a$b"), "a$$b");
	assert.equal(literalKey("!cmd"), "$!cmd");
});

type Registered = {
	name: string;
	config: {
		baseUrl: string;
		apiKey: string;
		models: Array<{ id: string; api: string; cost: { input: number } }>;
		classifiers: Record<string, { classify: (...args: unknown[]) => Promise<Record<string, unknown>> }>;
	};
};

/** A stand-in for google-auth-library's GoogleAuth, recording how it was built. */
class FakeGoogleAuth {
	static built: Array<{ keyFilename?: string; scopes: string[] }> = [];
	constructor(options: { keyFilename?: string; scopes: string[] }) {
		FakeGoogleAuth.built.push(options);
	}
	async getRequestHeaders(): Promise<Headers> {
		return new Headers({ authorization: "Bearer fake-token", "x-goog-user-project": "quota-proj" });
	}
}

const VERTEX_ENV = {
	GOOGLE_APPLICATION_CREDENTIALS: "/creds/sa.json",
	GOOGLE_CLOUD_PROJECT: "my-proj",
	GOOGLE_CLOUD_LOCATION: "global",
};

/** The extension's session_start handler against a fake pi and registry. */
async function start(opts: {
	native?: string[];
	key?: string;
	vertexEnv?: Record<string, string>;
	googleAuth?: unknown;
}) {
	const calls = { registered: new Map<string, Registered>(), unregistered: [] as string[], notes: [] as string[] };
	let handler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
	createExtension(() => opts.googleAuth)({
		on: (event: string, fn: typeof handler) => {
			if (event === "session_start") handler = fn;
		},
		registerProvider: (name: string, config: Registered["config"]) => {
			calls.registered.set(name, { name, config });
		},
		unregisterProvider: (name: string) => {
			calls.unregistered.push(name);
		},
	} as never);
	assert.ok(handler, "no session_start handler");
	await handler(
		{},
		{
			hasUI: true,
			ui: { notify: (m: string) => calls.notes.push(m) },
			modelRegistry: {
				getModelsOfType: (_type: string, provider: string) => ((opts.native ?? []).includes(provider) ? [{}] : []),
				getApiKeyForProvider: async () => opts.key,
				getProviderAuth: async () => (opts.vertexEnv ? { auth: {}, env: opts.vertexEnv } : undefined),
			},
		},
	);
	return calls;
}

/** A fetch answering with each reply in turn (the last one repeats). */
function fakeFetch(...replies: Array<[number, unknown, Record<string, string>?]>) {
	const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
	const fn = async (url: string, init: RequestInit) => {
		seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
		const [status, body, headers] = replies[Math.min(seen.length - 1, replies.length - 1)];
		return new Response(JSON.stringify(body), { status, headers });
	};
	return { fn, seen };
}

test("retry policy: pi-ai's statuses, Retry-After honoured up to pi's cap, else capped backoff", () => {
	for (const status of [undefined, 408, 409, 429, 500, 503]) assert.ok(isRetryable(status), `${status}`);
	for (const status of [400, 401, 403, 404]) assert.ok(!isRetryable(status), `${status}`);

	assert.equal(retryDelayMs(new Headers({ "retry-after": "2" }), 0), 2000);
	assert.equal(retryDelayMs(new Headers({ "retry-after-ms": "150" }), 0), 150);
	assert.equal(retryDelayMs(new Headers({ "retry-after": "120" }), 0), undefined, "over the 60 s cap fails now");
	assert.equal(retryDelayMs(new Headers({ "retry-after": "120" }), 0, 0), 120_000, "0 means no cap");
	assert.equal(retryDelayMs(undefined, 0, 60_000, () => 0), 500);
	assert.equal(retryDelayMs(undefined, 10, 60_000, () => 0), 8000);
});

test("registration: nothing without credentials; each provider steps aside (with a warning) once pi lists its own", async () => {
	const none = await start({ googleAuth: FakeGoogleAuth });
	assert.equal(none.registered.size, 0);

	const geminiNative = await start({ native: ["google"], key: "k", vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	assert.deepEqual([...geminiNative.registered.keys()], ["google-vertex-decisions"]);
	assert.match(geminiNative.notes.join("\n"), /under `google`.*google-decisions/);

	const bothNative = await start({ native: ["google", "google-vertex"], key: "k", vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	assert.equal(bothNative.registered.size, 0);
	assert.equal(bothNative.notes.length, 2);
});

test("vertex target: only the endpoints the preview serves, and never a guessed location", (t) => {
	// vertexTarget falls back to process.env as pi-ai does; this machine's own values
	// must not stand in for the ones under test.
	for (const name of [...Object.keys(VERTEX_ENV), "GCLOUD_PROJECT"]) {
		const saved = process.env[name];
		delete process.env[name];
		t.after(() => {
			if (saved !== undefined) process.env[name] = saved;
		});
	}
	assert.deepEqual(vertexTarget(VERTEX_ENV), {
		baseUrl: "https://aiplatform.googleapis.com/v1beta1/projects/my-proj/locations/global",
		keyFilename: "/creds/sa.json",
	});
	assert.equal(
		vertexTarget({ ...VERTEX_ENV, GOOGLE_CLOUD_LOCATION: "eu" })?.baseUrl,
		"https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/my-proj/locations/eu",
	);
	assert.equal(vertexTarget({ ...VERTEX_ENV, GOOGLE_CLOUD_LOCATION: "us-central1" }), undefined);
	assert.equal(vertexTarget({ GOOGLE_CLOUD_PROJECT: "", GOOGLE_CLOUD_LOCATION: "global", GCLOUD_PROJECT: "" }), undefined);
});

test("vertex: no provider when pi's google-auth-library cannot be loaded", async () => {
	const calls = await start({ vertexEnv: VERTEX_ENV, googleAuth: undefined });
	assert.equal(calls.registered.size, 0);
	assert.ok(calls.unregistered.includes("google-vertex-decisions"));
});

test("gemini api: posts to /decisions with x-goog-api-key and returns pi's answers", async () => {
	const { registered } = await start({ key: "secret-key" });
	const reg = registered.get("google-decisions");
	assert.ok(reg);
	assert.deepEqual(
		reg.config.models.map((m) => m.id),
		["gemini-decision-2", "gemini-decision-1"],
	);
	const model = { ...reg.config.models[0], provider: reg.name, baseUrl: "https://example.test/v1beta/" };
	const classify = reg.config.classifiers[reg.config.models[0].api].classify;

	const ok = fakeFetch([200, { answers, usage: { total_input_tokens: 10 } }]);
	const result = await classify(model, { state: { a: 1 }, questions }, { apiKey: "secret-key", fetch: ok.fn });
	assert.equal(ok.seen[0].url, "https://example.test/v1beta/decisions");
	assert.equal(ok.seen[0].headers["x-goog-api-key"], "secret-key");
	assert.equal(ok.seen[0].headers.authorization, undefined);
	assert.equal(ok.seen[0].body.model, "gemini-decision-2");
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(result.answers, parseAnswers(answers, { state: {}, questions }));
	assert.equal((result.usage as { input: number }).input, 10);

	const bad = fakeFetch([400, { error: { message: "blocked" } }]);
	const failed = await classify(model, { state: { a: 1 }, questions }, { apiKey: "k", fetch: bad.fn });
	assert.equal(failed.stopReason, "error");
	assert.equal(failed.errorMessage, "Gemini Decisions error (400): blocked");
	assert.deepEqual(failed.answers, {});
	assert.equal(bad.seen.length, 1, "a 400 is not retried");

	const busy = { error: { message: "Resource exhausted" } };
	const recovers = fakeFetch([429, busy, { "retry-after-ms": "1" }], [200, { answers }]);
	const retried = await classify(model, { state: { a: 1 }, questions }, { apiKey: "k", fetch: recovers.fn });
	assert.equal(retried.stopReason, "stop");
	assert.equal(recovers.seen.length, 2);

	const stuck = fakeFetch([429, busy, { "retry-after-ms": "1" }]);
	const gaveUp = await classify(model, { state: { a: 1 }, questions }, { apiKey: "k", fetch: stuck.fn, maxRetries: 2 });
	assert.equal(gaveUp.errorMessage, "Gemini Decisions error (429): Resource exhausted");
	assert.equal(stuck.seen.length, 3, "one try and maxRetries retries");
});

test("vertex: GoogleAuth built from pi's credentials file, its headers sent, priced as Vertex", async () => {
	FakeGoogleAuth.built = [];
	const { registered } = await start({ vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	const reg = registered.get("google-vertex-decisions");
	assert.ok(reg);
	assert.equal(reg.config.baseUrl, "https://aiplatform.googleapis.com/v1beta1/projects/my-proj/locations/global");
	assert.deepEqual(
		reg.config.models.map((m) => [m.id, m.cost.input]),
		[["gemini-decision-2", 0.1]],
	);
	assert.deepEqual(FakeGoogleAuth.built, [
		{ keyFilename: "/creds/sa.json", scopes: ["https://www.googleapis.com/auth/cloud-platform"] },
	]);

	const model = { ...reg.config.models[0], provider: reg.name, baseUrl: reg.config.baseUrl };
	const classify = reg.config.classifiers[reg.config.models[0].api].classify;
	const ok = fakeFetch([200, { answers, usage: { total_input_tokens: 1_000_000 } }]);
	const result = await classify(model, { state: { a: 1 }, questions }, { apiKey: reg.config.apiKey, fetch: ok.fn });
	assert.equal(ok.seen[0].url, `${reg.config.baseUrl}/decisions`);
	assert.equal(ok.seen[0].headers.authorization, "Bearer fake-token");
	assert.equal(ok.seen[0].headers["x-goog-user-project"], "quota-proj");
	assert.equal(ok.seen[0].headers["x-goog-api-key"], undefined);
	assert.equal(result.stopReason, "stop");
	assert.ok(Math.abs((result.usage as { cost: { total: number } }).cost.total - 0.1) < 1e-12);

	const denied = fakeFetch([403, { error: { message: "Permission denied" } }]);
	const failed = await classify(model, { state: { a: 1 }, questions }, { apiKey: reg.config.apiKey, fetch: denied.fn });
	assert.equal(failed.errorMessage, "Vertex Decisions error (403): Permission denied");
});

test("pi still ships google-auth-library for Vertex tokens (else the Vertex provider disappears)", () => {
	const GoogleAuth = loadGoogleAuth(piPackageDir());
	assert.equal(
		typeof GoogleAuth?.prototype.getRequestHeaders,
		"function",
		"google-auth-library no longer resolves from pi's package directory: google-vertex-decisions cannot mint tokens. " +
			"See how pi-ai's google-vertex now authenticates and follow it in extensions/google-decisions.ts.",
	);
});

/** pi-ai beside or inside the installed pi, as tests/lib.ts finds pi's own packages. */
function piAiDir(): string | undefined {
	const pkg = piPackageDir();
	return [join(pkg, "node_modules/@earendil-works/pi-ai"), join(dirname(dirname(pkg)), "@earendil-works/pi-ai")].find(
		(dir) => existsSync(join(dir, "package.json")),
	);
}

test("pi itself does not yet support Gemini decision models (else delete the extension)", (t) => {
	const dir = piAiDir();
	if (!dir) return t.skip("pi-ai not found beside the installed pi");
	const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	const data = join(dir, "dist/providers/data");
	const googleClassifiers = readdirSync(data)
		.filter((f) => /^google.*\.json$/.test(f))
		.flatMap((f) => {
			const catalog = JSON.parse(readFileSync(join(data, f), "utf8")) as Record<string, Record<string, { type?: string; id?: string }>>;
			return Object.values(catalog).flatMap((models) =>
				Object.values(models)
					.filter((m) => m.type === "classifier")
					.map((m) => `${f}:${m.id}`),
			);
		});
	const knownApis = readFileSync(join(dir, "dist/types.d.ts"), "utf8").match(/type KnownClassifierApi = ([^;]+);/)?.[1] ?? "";
	const googleApis = knownApis.match(/"[^"]*(google|gemini)[^"]*"/gi) ?? [];
	assert.deepEqual(
		[...googleClassifiers, ...googleApis],
		[],
		`pi-ai ${version} now ships Gemini decision support. Check codemode's models.getAvailableOfType("classifier") ` +
			"lists gemini-decision-* under google; if so, delete extensions/google-decisions.ts, " +
			"tests/google-decisions.test.ts and their README row.",
	);
});
