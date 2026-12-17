/**
 * extensions/google-decisions.ts translates pi's classifier calls to Google's Decisions
 * API, which pi does not speak itself, for the Gemini API and for Vertex. The cases pin
 * the translation both ways against the shapes in Google's docs
 * (aistudio.google.com/docs/decisions-api, docs.cloud.google.com/gemini/platform/models/
 * capabilities/decisions), and run the registered classifiers over a stubbed fetch and a
 * stubbed GoogleAuth: no request leaves the machine and no credential is read.
 *
 * Vertex auth and retry are pinned by tests/google.test.ts. The last case is the
 * extension's removal signal (see its header).
 */

import assert from "node:assert/strict";
import test from "node:test";
import { FakeGoogleAuth, fakeFetch, piAiGoogleSupport, startExtension, VERTEX_ENV, withoutVertexEnv } from "./fake-google.ts";
import { redirectPiImports } from "./lib.ts";

redirectPiImports();

// Dynamic, so the hook above is installed before the module's own imports run.
const mod = await import("../extensions/google-decisions.ts");
const { wireRequest, parseAnswers, parseUsage, literalKey, vertexTarget, createExtension } = mod;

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

test("keys survive pi's $ and ! syntax", () => {
	assert.equal(literalKey("AIzaPlain"), "AIzaPlain");
	assert.equal(literalKey("a$b"), "a$$b");
	assert.equal(literalKey("!cmd"), "$!cmd");
});

const start = (opts: Parameters<typeof startExtension>[1]) => startExtension(createExtension as never, opts);

test("registration: nothing without credentials; each provider steps aside (with a warning) once pi lists its own", async () => {
	const none = await start({ googleAuth: FakeGoogleAuth });
	assert.equal(none.registered.size, 0);

	const geminiNative = await start({ native: ["classifier/google"], key: "k", vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	assert.deepEqual([...geminiNative.registered.keys()], ["google-vertex-decisions"]);
	assert.match(geminiNative.notes.join("\n"), /under `google`.*google-decisions/);

	const bothNative = await start({
		native: ["classifier/google", "classifier/google-vertex"],
		key: "k",
		vertexEnv: VERTEX_ENV,
		googleAuth: FakeGoogleAuth,
	});
	assert.equal(bothNative.registered.size, 0);
	assert.equal(bothNative.notes.length, 2);
});

test("vertex target: only the endpoints the preview serves, and never a guessed location", (t) => {
	withoutVertexEnv(t);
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

/** The registered classifier of `provider` and a model to call it with. */
function classifierOf(calls: Awaited<ReturnType<typeof start>>, provider: string, baseUrl?: string) {
	const reg = calls.registered.get(provider);
	assert.ok(reg);
	const spec = reg.config.models[0];
	const classify = reg.config.classifiers?.[spec.api]?.classify;
	assert.ok(classify);
	return { reg, classify, model: { ...spec, provider: reg.name, baseUrl: baseUrl ?? reg.config.baseUrl } };
}

test("gemini api: posts to /decisions with x-goog-api-key and returns pi's answers", async () => {
	const calls = await start({ key: "secret-key" });
	const { reg, classify, model } = classifierOf(calls, "google-decisions", "https://example.test/v1beta/");
	assert.deepEqual(
		reg.config.models.map((m) => m.id),
		["gemini-decision-2", "gemini-decision-1"],
	);

	const ok = fakeFetch([200, { answers, usage: { total_input_tokens: 10 } }]);
	const result = await classify(model, { state: { a: 1 }, questions }, { apiKey: "secret-key", fetch: ok.fn });
	assert.equal(ok.seen[0].url, "https://example.test/v1beta/decisions");
	assert.equal(ok.seen[0].headers["x-goog-api-key"], "secret-key");
	assert.equal(ok.seen[0].headers.authorization, undefined);
	assert.equal(ok.seen[0].body.model, "gemini-decision-2");
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(result.answers, parseAnswers(answers, { state: {}, questions }));
	assert.equal((result.usage as { input: number }).input, 10);

	// Retries themselves are pinned in google.test.ts; a failure must still read as one.
	const bad = fakeFetch([400, { error: { message: "blocked" } }]);
	const failed = await classify(model, { state: { a: 1 }, questions }, { apiKey: "k", fetch: bad.fn });
	assert.equal(failed.stopReason, "error");
	assert.equal(failed.errorMessage, "Gemini Decisions error (400): blocked");
	assert.deepEqual(failed.answers, {});
});

test("vertex: GoogleAuth built from pi's credentials file, its headers sent, priced as Vertex", async () => {
	FakeGoogleAuth.built = [];
	const calls = await start({ vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	const { reg, classify, model } = classifierOf(calls, "google-vertex-decisions");
	assert.equal(reg.config.baseUrl, "https://aiplatform.googleapis.com/v1beta1/projects/my-proj/locations/global");
	assert.deepEqual(
		reg.config.models.map((m) => [m.id, m.cost.input]),
		[["gemini-decision-2", 0.1]],
	);
	assert.deepEqual(FakeGoogleAuth.built, [
		{ keyFilename: "/creds/sa.json", scopes: ["https://www.googleapis.com/auth/cloud-platform"] },
	]);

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

test("pi itself does not yet support Gemini decision models (else delete the extension)", (t) => {
	const support = piAiGoogleSupport("classifier");
	if (!support) return t.skip("pi-ai not found beside the installed pi");
	assert.deepEqual(
		support.found,
		[],
		`pi-ai ${support.version} now ships Gemini decision support. Check codemode's models.getAvailableOfType("classifier") ` +
			"lists gemini-decision-* under google; if so, delete extensions/google-decisions.ts, " +
			"tests/google-decisions.test.ts and their README row.",
	);
});
