/**
 * Stand-ins shared by the Google extension tests (google-decisions, google-images,
 * google): pi's extension API and registry, google-auth-library's GoogleAuth and fetch,
 * plus the pi-ai catalog read behind each extension's removal signal.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { piAiDir } from "./lib.ts";

export const VERTEX_ENV = {
	GOOGLE_APPLICATION_CREDENTIALS: "/creds/sa.json",
	GOOGLE_CLOUD_PROJECT: "my-proj",
	GOOGLE_CLOUD_LOCATION: "global",
};

/** The extensions fall back to process.env as pi-ai does; this machine's own values must
 *  not stand in for the ones under test. Restored when the test ends. */
export function withoutVertexEnv(t: TestContext): void {
	for (const name of [...Object.keys(VERTEX_ENV), "GCLOUD_PROJECT"]) {
		const saved = process.env[name];
		delete process.env[name];
		t.after(() => {
			if (saved !== undefined) process.env[name] = saved;
		});
	}
}

/** A stand-in for google-auth-library's GoogleAuth, recording how it was built. */
export class FakeGoogleAuth {
	static built: Array<{ keyFilename?: string; scopes: string[] }> = [];
	constructor(options: { keyFilename?: string; scopes: string[] }) {
		FakeGoogleAuth.built.push(options);
	}
	async getRequestHeaders(): Promise<Headers> {
		return new Headers({ authorization: "Bearer fake-token", "x-goog-user-project": "quota-proj" });
	}
}

type Call = (...args: unknown[]) => Promise<Record<string, unknown>>;

export type Registered = {
	name: string;
	config: {
		baseUrl: string;
		apiKey: string;
		models: Array<{ id: string; api: string; type?: string; cost: Record<string, number> }>;
		classifiers?: Record<string, { classify: Call }>;
		images?: Record<string, { generateImages: Call }>;
	};
};

/**
 * An extension's session_start handler run against a fake pi and registry. `native`
 * lists what pi itself already offers, as `type/provider` (`classifier/google`).
 */
export async function startExtension(
	createExtension: (loadAuth: () => never) => (pi: never) => void,
	opts: { native?: string[]; key?: string; vertexEnv?: Record<string, string>; googleAuth?: unknown },
) {
	const calls = { registered: new Map<string, Registered>(), unregistered: [] as string[], notes: [] as string[] };
	let handler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
	createExtension(() => opts.googleAuth as never)({
		on: (event: string, fn: typeof handler) => {
			if (event === "session_start") handler = fn;
		},
		registerProvider: (name: string, config: Registered["config"]) => calls.registered.set(name, { name, config }),
		unregisterProvider: (name: string) => calls.unregistered.push(name),
	} as never);
	assert.ok(handler, "no session_start handler");
	await handler(
		{},
		{
			hasUI: true,
			ui: { notify: (m: string) => calls.notes.push(m) },
			modelRegistry: {
				getModelsOfType: (type: string, provider: string) => ((opts.native ?? []).includes(`${type}/${provider}`) ? [{}] : []),
				getApiKeyForProvider: async () => opts.key,
				getProviderAuth: async () => (opts.vertexEnv ? { auth: {}, env: opts.vertexEnv } : undefined),
			},
		},
	);
	return calls;
}

/** A fetch answering with each reply in turn (the last one repeats), recording requests. */
export function fakeFetch(...replies: Array<[number, unknown, Record<string, string>?]>) {
	const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
	const fn = async (url: string, init: RequestInit) => {
		seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
		const [status, body, headers] = replies[Math.min(seen.length - 1, replies.length - 1)];
		return new Response(JSON.stringify(body), { status, headers });
	};
	return { fn: fn as unknown as typeof fetch, seen };
}

/**
 * What the installed pi-ai already ships for Google of one model type: catalog entries
 * under a `google*` provider and API names in `Known<Type>Api` mentioning Google.
 * Undefined when pi-ai cannot be found beside the installed pi.
 */
export function piAiGoogleSupport(type: "classifier" | "image"): { version: string; found: string[] } | undefined {
	const dir = piAiDir();
	if (!dir) return undefined;
	const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	const data = join(dir, "dist/providers/data");
	const models = readdirSync(data)
		.filter((f) => /^google.*\.json$/.test(f))
		.flatMap((f) => {
			const catalog = JSON.parse(readFileSync(join(data, f), "utf8")) as Record<string, Record<string, { type?: string; id?: string }>>;
			return Object.values(catalog).flatMap((entries) =>
				Object.values(entries)
					.filter((m) => m.type === type)
					.map((m) => `${f}:${m.id}`),
			);
		});
	const typeName = type === "classifier" ? "KnownClassifierApi" : "KnownImageApi";
	const known = readFileSync(join(dir, "dist/types.d.ts"), "utf8").match(new RegExp(`type ${typeName} = ([^;]+);`))?.[1];
	assert.ok(known, `${typeName} not found in pi-ai's types: update piAiGoogleSupport()`);
	const apis = known.match(/"[^"]*(google|gemini|vertex)[^"]*"/gi) ?? [];
	return { version, found: [...models, ...apis] };
}
