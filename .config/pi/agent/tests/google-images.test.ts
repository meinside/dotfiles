/**
 * extensions/google-images.ts translates pi's image calls to Vertex's generateContent,
 * which none of pi's image APIs speak. The cases pin the translation both ways against
 * the shapes in Google's docs (docs.cloud.google.com/vertex-ai/generative-ai/docs/
 * multimodal/image-generation) and run the registered provider over a stubbed fetch and
 * a stubbed GoogleAuth: no request leaves the machine and no credential is read.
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
const { wireRequest, parseOutput, parseUsage, vertexTarget, createExtension } = await import(
	"../extensions/google-images.ts"
);

const BASE = "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models";
const COST = { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0, imageOutput: 30 };

test("request: text and images as parts, both modalities asked for, size and ratio as imageConfig", () => {
	const context = {
		input: [
			{ type: "text", text: "a fox" },
			{ type: "image", data: "QUJD", mimeType: "image/png" },
		],
	} as const;
	assert.deepEqual(wireRequest(context, { aspectRatio: "16:9", size: "2K" }), {
		contents: [{ role: "user", parts: [{ text: "a fox" }, { inlineData: { mimeType: "image/png", data: "QUJD" } }] }],
		generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9", imageSize: "2K" } },
	});
	assert.equal("imageConfig" in (wireRequest(context).generationConfig as object), false);
});

test("response: images and text in order, thought parts left out, the stop reason kept", () => {
	const { output, why } = parseOutput({
		candidates: [
			{
				content: {
					parts: [
						{ text: "draft", thought: true },
						{ inlineData: { mimeType: "image/png", data: "DRAFT" }, thought: true },
						{ text: "Here it is" },
						{ inlineData: { mimeType: "image/jpeg", data: "QUJD" } },
					],
				},
				finishReason: "STOP",
			},
		],
	});
	assert.deepEqual(output, [
		{ type: "text", text: "Here it is" },
		{ type: "image", data: "QUJD", mimeType: "image/jpeg" },
	]);
	assert.equal(why, "STOP");
	assert.equal(parseOutput({ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "no" } }).why, "SAFETY: no");
});

test("usage: image tokens at imageOutput, the rest of output at output, all of it without the split", () => {
	const usage = parseUsage(
		{
			promptTokenCount: 1_000_000,
			candidatesTokenCount: 1_000_000,
			thoughtsTokenCount: 1_000_000,
			candidatesTokensDetails: [
				{ modality: "TEXT", tokenCount: 0 },
				{ modality: "IMAGE", tokenCount: 1_000_000 },
			],
		},
		COST,
	);
	assert.equal(usage?.output, 2_000_000, "output includes thinking, as pi's Usage has it");
	assert.equal(usage?.imageOutput, 1_000_000);
	assert.ok(Math.abs((usage?.cost.total ?? 0) - (0.25 + 1.5 + 30)) < 1e-9);

	const unsplit = parseUsage({ promptTokenCount: 0, candidatesTokenCount: 1_000_000 }, COST);
	assert.equal(unsplit?.cost.total, 30, "never undercharges");
	assert.equal(parseUsage(undefined, COST), undefined);
});

const start = (opts: Parameters<typeof startExtension>[1]) => startExtension(createExtension as never, opts);

test("registration: Vertex global only, nothing without credentials or pi's google-auth-library", async (t) => {
	withoutVertexEnv(t);
	assert.deepEqual(vertexTarget(VERTEX_ENV), { baseUrl: BASE, keyFilename: "/creds/sa.json" });
	assert.equal(vertexTarget({ ...VERTEX_ENV, GOOGLE_CLOUD_LOCATION: "us-central1" }), undefined);

	assert.equal((await start({ googleAuth: FakeGoogleAuth })).registered.size, 0);
	assert.equal((await start({ vertexEnv: VERTEX_ENV })).registered.size, 0);

	const native = await start({ native: ["image/google-vertex"], vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	assert.equal(native.registered.size, 0);
	assert.ok(native.unregistered.includes("google-vertex-images"));
	assert.match(native.notes.join("\n"), /under `google-vertex`.*google-images/);
});

test("vertex: generateContent with GoogleAuth's headers; images back, usage priced, no image is an error", async () => {
	FakeGoogleAuth.built = [];
	const { registered } = await start({ vertexEnv: VERTEX_ENV, googleAuth: FakeGoogleAuth });
	const reg = registered.get("google-vertex-images");
	assert.ok(reg);
	assert.equal(reg.config.baseUrl, BASE);
	assert.ok(reg.config.models.every((m) => m.type === "image" && (m.cost.imageOutput ?? 0) > 0));
	assert.deepEqual(FakeGoogleAuth.built, [
		{ keyFilename: "/creds/sa.json", scopes: ["https://www.googleapis.com/auth/cloud-platform"] },
	]);

	const spec = reg.config.models.find((m) => m.id === "gemini-3.1-flash-lite-image");
	assert.ok(spec);
	const model = { ...spec, provider: reg.name, baseUrl: reg.config.baseUrl };
	const generate = reg.config.images?.[spec.api]?.generateImages;
	assert.ok(generate);

	const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 1120 };
	const image = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "QUJD" } }] } }], usageMetadata };
	const { fn, seen } = fakeFetch([200, image]);
	const ok = await generate(model, { input: [{ type: "text", text: "a fox" }] }, { size: "1K", fetch: fn });
	assert.equal(seen[0].url, `${BASE}/gemini-3.1-flash-lite-image:generateContent`);
	assert.equal(seen[0].headers.authorization, "Bearer fake-token");
	assert.deepEqual((seen[0].body.generationConfig as { imageConfig: unknown }).imageConfig, { imageSize: "1K" });
	assert.equal(ok.stopReason, "stop");
	assert.deepEqual(ok.output, [{ type: "image", data: "QUJD", mimeType: "image/png" }]);
	assert.ok(Math.abs((ok.usage as { cost: { total: number } }).cost.total - (10 * 0.25 + 1120 * 30) / 1e6) < 1e-12);

	const refused = await generate(model, { input: [{ type: "text", text: "x" }] }, {
		fetch: fakeFetch([200, { candidates: [{ content: { parts: [{ text: "I can't" }] }, finishReason: "IMAGE_SAFETY" }], usageMetadata }]).fn,
	});
	assert.equal(refused.stopReason, "error");
	assert.equal(refused.errorMessage, "Vertex Images: no image returned (IMAGE_SAFETY)");
	assert.deepEqual(refused.output, [{ type: "text", text: "I can't" }], "the model's explanation is kept");
	assert.ok(refused.usage, "a refused request was still billed");

	const denied = await generate(model, { input: [{ type: "text", text: "x" }] }, {
		fetch: fakeFetch([403, { error: { message: "Permission denied" } }]).fn,
	});
	assert.equal(denied.errorMessage, "Vertex Images error (403): Permission denied");
});

test("pi itself does not yet generate images with Gemini on Google's own APIs (else delete the extension)", (t) => {
	const support = piAiGoogleSupport("image");
	if (!support) return t.skip("pi-ai not found beside the installed pi");
	assert.deepEqual(
		support.found,
		[],
		`pi-ai ${support.version} now ships Gemini image generation on Google's APIs. Check codemode's ` +
			'models.getAvailableOfType("image") lists Gemini image models under google-vertex; if so, delete ' +
			"extensions/google-images.ts, tests/google-images.test.ts and their README row.",
	);
});
