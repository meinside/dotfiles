/**
 * extensions/lib/google.ts is what google-decisions.ts and google-images.ts share: pi's
 * `google-vertex` settings, Vertex tokens from the google-auth-library pi ships, and
 * pi-ai's retry policy around one JSON POST. The cases run over a stubbed fetch; no
 * request leaves the machine and no credential is read.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { fakeFetch, withoutVertexEnv } from "./fake-google.ts";
import { piPackageDir, redirectPiImports } from "./lib.ts";

redirectPiImports();

// Dynamic, so the hook above is installed before the module's own imports run.
const { errorText, isRetryable, retryDelayMs, loadGoogleAuth, postJson, vertexSettings } = await import(
	"../extensions/lib/google.ts"
);

test("errors carry Google's message and the service's label", () => {
	assert.equal(errorText(400, { error: { code: "safety", message: "blocked" } }, "X"), "X error (400): blocked");
	assert.equal(errorText(502, undefined, "X"), "X error (502)");
});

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

test("post: auth fetched per attempt, retried statuses retried, others thrown at once", async () => {
	let minted = 0;
	const auth = async () => ({ authorization: `Bearer t${++minted}` });
	const busy = { error: { message: "Resource exhausted" } };

	const recovers = fakeFetch([429, busy, { "retry-after-ms": "1" }], [200, { ok: true }]);
	assert.deepEqual(await postJson("https://x.test/a", {}, auth, "X", { fetch: recovers.fn }), { ok: true });
	assert.deepEqual(
		recovers.seen.map((s) => s.headers.authorization),
		["Bearer t1", "Bearer t2"],
	);

	const denied = fakeFetch([403, { error: { message: "Permission denied" } }]);
	await assert.rejects(postJson("https://x.test/a", {}, auth, "X", { fetch: denied.fn }), /X error \(403\): Permission denied/);
	assert.equal(denied.seen.length, 1);

	const stuck = fakeFetch([429, busy, { "retry-after-ms": "1" }]);
	await assert.rejects(postJson("https://x.test/a", {}, auth, "X", { fetch: stuck.fn, maxRetries: 2 }), /X error \(429\)/);
	assert.equal(stuck.seen.length, 3, "one try and maxRetries retries");
});

test("vertex settings: pi's provider env first, then the process env", (t) => {
	withoutVertexEnv(t);
	assert.deepEqual(
		vertexSettings({ GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "global", GOOGLE_APPLICATION_CREDENTIALS: "/c.json" }),
		{ project: "p", location: "global", keyFilename: "/c.json" },
	);
	assert.equal(vertexSettings({ GOOGLE_CLOUD_PROJECT: "p" }), undefined, "no location");
	process.env.GCLOUD_PROJECT = "from-env";
	assert.equal(vertexSettings({ GOOGLE_CLOUD_LOCATION: "us" })?.project, "from-env");
});

test("pi still ships google-auth-library for Vertex tokens (else the Vertex providers disappear)", () => {
	const GoogleAuth = loadGoogleAuth(piPackageDir());
	assert.equal(
		typeof GoogleAuth?.prototype.getRequestHeaders,
		"function",
		"google-auth-library no longer resolves from pi's package directory: the Vertex providers of " +
			"google-decisions.ts and google-images.ts cannot mint tokens. See how pi-ai's google-vertex now " +
			"authenticates and follow it in extensions/lib/google.ts.",
	);
});
