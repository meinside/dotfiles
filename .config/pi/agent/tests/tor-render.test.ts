/**
 * `extensions/tor-render.ts`: what can be tested without starting tor or a browser.
 * Discovery and the registration gate, tor's command line, reading its log, and the
 * browser's profile and environment, and the navigation retry. The page itself is read by `magpi-render.ts`,
 * tested in `magpi-render.test.ts`.
 *
 * No tor is started and no network is touched: the agent's bash sandbox blocks tor's
 * connections, so a bootstrap could not run here anyway.
 */

import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as torModule from "../extensions/tor-render.ts";

const {
	findTorBrowser,
	torLookup,
	torArgs,
	parseTorLine,
	torBrowserLaunch,
	torDataDir,
	retryNavigation,
} = torModule as typeof import("../extensions/tor-render.ts");

/** Type stripping leaves the CJS default nested one level deeper (as in guard.test.ts). */
const entry = (torModule as { default?: unknown }).default;
const activate = (typeof entry === "function" ? entry : (entry as { default?: unknown })?.default) as (pi: unknown) => Promise<void>;

const APP = "/Applications/Tor Browser.app/Contents";

test("Tor Browser counts as found only with the tor binary beside it", () => {
	const both = (path: string) => path === `${APP}/MacOS/firefox` || path === `${APP}/MacOS/Tor/tor`;
	assert.deepEqual(findTorBrowser(both), {
		browser: `${APP}/MacOS/firefox`,
		tor: `${APP}/MacOS/Tor/tor`,
		geoip: join(`${APP}/MacOS`, "..", "Resources", "TorBrowser", "Tor"),
	});
	assert.equal(findTorBrowser((path) => path === `${APP}/MacOS/firefox`), undefined, "a browser without tor cannot reach the network");
	assert.equal(findTorBrowser(() => false), undefined);
	const user = join(homedir(), "Applications", "Tor Browser.app", "Contents", "MacOS");
	assert.equal(
		findTorBrowser((path) => path === join(user, "firefox") || path === join(user, "Tor", "tor"))?.browser,
		join(user, "firefox"),
		"a per-user install is found too",
	);
});

test("this machine's Tor Browser is found by the real lookup", (t) => {
	// A note rather than a failure: the checks run on machines that may not have one.
	const found = findTorBrowser();
	t.diagnostic(found ? `tor browser: ${found.browser}` : "no Tor Browser on this machine; tor-render registers nothing");
});

type ToolDefinition = {
	name: string;
	execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
};

/** Collects what activation registered, with discovery stubbed either way. */
async function activateWith(
	found: ReturnType<typeof findTorBrowser>,
): Promise<{ tools: string[]; events: string[]; definitions: ToolDefinition[] }> {
	const original = torLookup.find;
	torLookup.find = () => found;
	const tools: string[] = [];
	const events: string[] = [];
	const definitions: ToolDefinition[] = [];
	try {
		await activate({
			registerTool: (definition: ToolDefinition) => {
				tools.push(definition.name);
				definitions.push(definition);
			},
			on: (name: string) => events.push(name),
		});
	} finally {
		torLookup.find = original;
	}
	return { tools, events, definitions };
}

const FOUND = { browser: `${APP}/MacOS/firefox`, tor: `${APP}/MacOS/Tor/tor`, geoip: "/geoip" };

test("without Tor Browser nothing is registered; with it, the tool and its tor cleanup", async () => {
	const none = await activateWith(undefined);
	assert.deepEqual({ tools: none.tools, events: none.events }, { tools: [], events: [] });
	const some = await activateWith(FOUND);
	assert.deepEqual({ tools: some.tools, events: some.events }, { tools: ["tor_fetch"], events: ["session_shutdown"] });
});

test("interactive is refused before tor starts when nobody can confirm the window", async () => {
	const [tool] = (await activateWith(FOUND)).definitions;
	// FOUND's tor does not exist, so reaching the daemon would fail differently.
	await assert.rejects(
		tool.execute("id", { url: "http://example.onion/", interactive: true }, undefined, undefined, { hasUI: false }),
		/needs pi's interactive UI/,
	);
});

test("tor reads the app's defaults and no torrc, picks its own port, and dies with pi", () => {
	const args = torArgs("/data/tor-data-0", "/geoip", 4242, (path) => path === "/geoip/torrc-defaults");
	const value = (flag: string) => args[args.indexOf(flag) + 1];
	assert.equal(value("-f"), "/dev/null", "the user's Tor Browser or Homebrew torrc must not leak in");
	assert.equal(value("--defaults-torrc"), "/geoip/torrc-defaults", "the app's own defaults, as Tor Browser reads them");
	assert.equal(value("--SocksPort"), "127.0.0.1:auto", "loopback only, and two sessions cannot collide");
	assert.equal(value("--Log"), "notice stdout", "parseTorLine reads stdout");
	assert.equal(value("--__OwningControllerProcess"), "4242");
	const bare = torArgs("/data/tor-data-0", "/geoip", 4242, () => false);
	assert.equal(bare[bare.indexOf("--defaults-torrc") + 1], "/dev/null", "an app without the file starts anyway");
});

test("tor's log gives the port, the progress and a locked data directory, read from real lines", () => {
	// Lines as the app's tor 0.4.9 prints them, captured on this machine.
	assert.deepEqual(parseTorLine("Dec 04 13:20:18.000 [notice] Socks listener listening on port 64595."), { kind: "socks", port: 64595 });
	assert.deepEqual(parseTorLine("Dec 04 13:20:47.000 [notice] Bootstrapped 100% (done): Done"), {
		kind: "progress",
		percent: 100,
		summary: "Done",
	});
	assert.deepEqual(
		parseTorLine(
			"Dec 04 13:26:17.000 [warn] It looks like another Tor process is running with the same data directory.  Waiting 5 seconds to see if it goes away.",
		),
		{ kind: "locked" },
	);
	assert.equal(
		parseTorLine(
			"Dec 04 13:20:47.000 [warn] Problem bootstrapping. Stuck at 0% (starting): Starting. (Operation not permitted; MISC; count 10; recommendation warn)",
		).kind,
		"other",
		"a stuck bootstrap is not progress",
	);
});

test("the browser leaves tor to us and goes through its port", () => {
	const { prefs, env } = torBrowserLaunch(64595);
	assert.equal(env.TOR_PROVIDER, "none");
	assert.equal(env.TOR_SKIP_LAUNCH, "1");
	assert.equal(env.TOR_SOCKS_PORT, "64595");
	assert.ok(prefs.includes('user_pref("network.proxy.socks_port", 64595);'));
	assert.ok(prefs.includes('user_pref("network.proxy.socks_remote_dns", true);'), "DNS must go through Tor too");
	assert.ok(prefs.includes('user_pref("extensions.torlauncher.start_tor", false);'));
});

test("tor's data directories persist in XDG cache, one per concurrent session", (t) => {
	const saved = process.env.XDG_CACHE_HOME;
	t.after(() => {
		if (saved === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = saved;
	});
	process.env.XDG_CACHE_HOME = "/xdg/cache";
	assert.equal(torDataDir(1), "/xdg/cache/pi/tor-render/tor-data-1");
	delete process.env.XDG_CACHE_HOME;
	assert.equal(torDataDir(0), join(homedir(), ".cache/pi/tor-render/tor-data-0"));
});

test("a navigation timeout is retried once, anything else is not", async () => {
	const timeout = () => new Error("browsingContext.navigate timed out after 15000ms");
	const runner = (failures: Error[]) => {
		let calls = 0;
		return {
			attempt: async () => {
				const failure = failures[calls];
				calls += 1;
				if (failure) throw failure;
				return "page";
			},
			calls: () => calls,
		};
	};

	const once = runner([timeout()]);
	const notes: string[] = [];
	assert.equal(await retryNavigation(once.attempt, undefined, (text) => notes.push(text)), "page");
	assert.equal(once.calls(), 2);
	assert.equal(notes.length, 1, "the retry is announced");

	const twice = runner([timeout(), timeout()]);
	await assert.rejects(retryNavigation(twice.attempt), /navigate timed out/);
	assert.equal(twice.calls(), 2, "one retry, not more");

	const other = runner([new Error("script.evaluate timed out after 30000ms")]);
	await assert.rejects(retryNavigation(other.attempt), /script\.evaluate/);
	assert.equal(other.calls(), 1);

	const aborted = runner([timeout()]);
	await assert.rejects(retryNavigation(aborted.attempt, AbortSignal.abort()), /navigate timed out/);
	assert.equal(aborted.calls(), 1, "a cancelled call is not retried");
});
