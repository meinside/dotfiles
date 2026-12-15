/**
 * tor-render.ts - reading pages through the installed Tor Browser
 *
 * Registers `tor_fetch`: the page is loaded by Tor Browser over the Tor network (`.onion`
 * included), headless or in a window for a CAPTCHA, and read exactly as
 * `magpi_fetch_rendered` reads it, by the same renderer in `magpi-render.ts`; only the
 * browser, its profile and its environment differ, and there is no tracker block.
 *
 * Design notes for anyone changing this file:
 *
 *   - **This file starts tor; the browser does not.** The tor binary inside the app runs
 *     once per pi session on a SOCKS port it picks itself, and every render's Tor Browser
 *     is pointed at it with `TOR_PROVIDER=none`. A browser that launched its own tor would
 *     bootstrap again on every call. tor is started by the first call, stopped at
 *     `session_shutdown`, and exits on its own if pi dies (`__OwningControllerProcess`).
 *   - **Its data directory persists** in XDG cache, so a later session bootstraps from the
 *     cached consensus. tor locks the directory, so concurrent pi sessions take the next
 *     slot (`TOR_TUNING.tor.dataSlots`).
 *   - **Not for anonymity that matters.** Automation leaves `navigator.webdriver` true and
 *     headless differs from a desktop window, so a site can tell this from a person using
 *     Tor Browser. It hides where the request came from, not that it is automated.
 *   - **macOS app layout only**: `Contents/MacOS/Tor/tor` beside the browser binary. On a
 *     machine without it nothing is registered, as `magpi-render.ts` does without Firefox.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	describeOutcome,
	type FetchParams,
	failureResult,
	fetchParameters,
	interactiveOption,
	normalizeUrl,
	type RenderConfig,
	type RenderOutcome,
	render,
	renderContent,
	TUNING,
} from "./magpi-render.ts";

export const TOR_TUNING = {
	browser: {
		/** The app's own binary; `~/Applications` covers a per-user install. */
		candidates: [
			"/Applications/Tor Browser.app/Contents/MacOS/firefox",
			join(homedir(), "Applications", "Tor Browser.app", "Contents", "MacOS", "firefox"),
		],
	},
	tor: {
		/**
		 * Until "Bootstrapped 100%". Not measured. A fresh data directory has to fetch the
		 * consensus first, which a reused one skips.
		 */
		bootstrapTimeoutMs: 120_000,
		/** Data directories tried in turn while another pi session's tor holds the lock. */
		dataSlots: 4,
		/** Lines of tor's log kept for an error message. */
		logLines: 15,
	},
	/**
	 * Every page is slower over Tor: each request crosses three relays. Not measured; the
	 * renderer's own 25 s cap was set on direct connections.
	 */
	maxWaitMs: 60_000,
	/**
	 * Extra tries when the browser's navigation times out (the renderer gives it 15 s). Seen
	 * on the first page after tor bootstrapped, while circuits were still being built; the
	 * same URL loaded on the next call. Not measured beyond that. Each try is a new browser.
	 */
	navigateRetries: 1,
} as const;

export const isNavigateTimeout = (error: unknown): boolean =>
	error instanceof Error && /browsingContext\.navigate timed out/.test(error.message);

/**
 * Runs `attempt`, again after a navigation timeout, up to `TOR_TUNING.navigateRetries`
 * times. Any other error, or an aborted call, is thrown at once. The navigation comes
 * before an interactive window waits for the user, so a retry never asks twice.
 */
export async function retryNavigation<T>(
	attempt: () => Promise<T>,
	signal?: AbortSignal,
	onUpdate?: (text: string) => void,
	retries: number = TOR_TUNING.navigateRetries,
): Promise<T> {
	for (let tries = 0; ; tries += 1) {
		try {
			return await attempt();
		} catch (error) {
			if (tries >= retries || signal?.aborted || !isNavigateTimeout(error)) throw error;
			onUpdate?.("tor: the page did not start loading in time, trying once more");
		}
	}
}

/** The Tor Browser this machine has, with its tor, or nothing. `exists` is injected for the tests. */
export function findTorBrowser(
	exists: (path: string) => boolean = existsSync,
): { browser: string; tor: string; geoip: string } | undefined {
	for (const browser of TOR_TUNING.browser.candidates) {
		const macos = dirname(browser);
		const tor = join(macos, "Tor", "tor");
		if (exists(browser) && exists(tor)) {
			return { browser, tor, geoip: join(macos, "..", "Resources", "TorBrowser", "Tor") };
		}
	}
	return undefined;
}

/** Discovery in a replaceable slot, so the registration gate can be tested from both sides. */
export const torLookup = { find: findTorBrowser };

/**
 * tor's command line. The app's own `torrc-defaults` (beside the geoip files) is read, as
 * Tor Browser reads it; no torrc is (`-f /dev/null`), so neither the user's Tor Browser
 * settings nor a Homebrew tor's config leak in, and bridges stay off. The defaults' plugin
 * paths are relative to tor's own directory, which is why the daemon runs there.
 */
export function torArgs(dataDir: string, geoip: string, ownerPid: number, exists: (path: string) => boolean = existsSync): string[] {
	const defaults = join(geoip, "torrc-defaults");
	return [
		"--ignore-missing-torrc",
		"-f", "/dev/null",
		"--defaults-torrc", exists(defaults) ? defaults : "/dev/null",
		"--SocksPort", "127.0.0.1:auto",
		"--DataDirectory", dataDir,
		"--GeoIPFile", join(geoip, "geoip"),
		"--GeoIPv6File", join(geoip, "geoip6"),
		"--Log", "notice stdout",
		"--__OwningControllerProcess", String(ownerPid),
	];
}

export type TorLine =
	| { kind: "socks"; port: number }
	| { kind: "progress"; percent: number; summary: string }
	| { kind: "locked" }
	| { kind: "other" };

/** One line of tor's notice log, as far as starting it is concerned. */
export function parseTorLine(line: string): TorLine {
	const socks = /Socks listener listening on port (\d+)\./.exec(line);
	if (socks) return { kind: "socks", port: Number(socks[1]) };
	const progress = /Bootstrapped (\d+)%[^:]*: (.*)$/.exec(line);
	if (progress) return { kind: "progress", percent: Number(progress[1]), summary: progress[2].trim() };
	if (/another Tor process is running with the same data directory/i.test(line)) return { kind: "locked" };
	return { kind: "other" };
}

/**
 * The browser's profile prefs and environment for a tor already listening on `port`.
 *
 * `TOR_PROVIDER=none` and `TOR_SKIP_LAUNCH=1` stop Tor Browser from starting tor itself
 * (`TorLauncherUtil._getShouldStartAndOwnTor`); `TOR_SOCKS_*` take precedence over prefs
 * in its SOCKS lookup, and the prefs say the same for the network stack.
 */
export function torBrowserLaunch(port: number): { prefs: string[]; env: Record<string, string> } {
	return {
		prefs: [
			...TUNING.browser.prefs,
			'user_pref("extensions.torlauncher.start_tor", false);',
			'user_pref("extensions.torlauncher.prompt_at_startup", false);',
			'user_pref("extensions.torlauncher.socks_port_use_ipc", false);',
			'user_pref("network.proxy.type", 1);',
			'user_pref("network.proxy.socks", "127.0.0.1");',
			`user_pref("network.proxy.socks_port", ${port});`,
			'user_pref("network.proxy.socks_version", 5);',
			'user_pref("network.proxy.socks_remote_dns", true);',
		],
		env: { TOR_PROVIDER: "none", TOR_SKIP_LAUNCH: "1", TOR_SOCKS_HOST: "127.0.0.1", TOR_SOCKS_PORT: String(port) },
	};
}

export function torDataDir(slot: number): string {
	const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
	return join(cache, "pi", "tor-render", `tor-data-${slot}`);
}

class DataDirLocked extends Error {}

/** One tor for the session, started on first use. */
class TorDaemon {
	private child?: ChildProcess;
	private port?: number;
	private starting?: Promise<number>;
	private readonly binary: string;
	private readonly geoip: string;

	/** Plain fields: node's type stripping rejects parameter properties. */
	constructor(binary: string, geoip: string) {
		this.binary = binary;
		this.geoip = geoip;
	}

	socksPort(onUpdate?: (text: string) => void): Promise<number> {
		if (this.port && this.child && this.child.exitCode === null && !this.child.killed) return Promise.resolve(this.port);
		this.starting ??= this.start(onUpdate).finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	stop(): void {
		this.child?.kill("SIGTERM");
		this.child = undefined;
		this.port = undefined;
	}

	private async start(onUpdate?: (text: string) => void): Promise<number> {
		this.stop();
		for (let slot = 0; slot < TOR_TUNING.tor.dataSlots; slot += 1) {
			try {
				return await this.launch(torDataDir(slot), onUpdate);
			} catch (error) {
				if (!(error instanceof DataDirLocked)) throw error;
			}
		}
		throw new Error(`every tor data directory is in use by another tor (${TOR_TUNING.tor.dataSlots} slots)`);
	}

	private launch(dataDir: string, onUpdate?: (text: string) => void): Promise<number> {
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		const child = spawn(this.binary, torArgs(dataDir, this.geoip, process.pid), {
			cwd: dirname(this.binary),
			// tor loads libevent from beside itself; the app's layout already guarantees it.
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.child = child;
		const log: string[] = [];
		return new Promise<number>((resolve, reject) => {
			let port: number | undefined;
			let buffered = "";
			const fail = (error: Error) => {
				clearTimeout(timer);
				child.kill("SIGTERM");
				if (this.child === child) this.child = undefined;
				reject(error);
			};
			const timer = setTimeout(
				() => fail(new Error(`tor did not bootstrap in ${TOR_TUNING.tor.bootstrapTimeoutMs}ms:\n${log.join("\n")}`)),
				TOR_TUNING.tor.bootstrapTimeoutMs,
			);
			const remember = (line: string) => {
				log.push(line.replace(/^.*?\[(notice|warn|err)\] /, "[$1] "));
				if (log.length > TOR_TUNING.tor.logLines) log.shift();
			};
			const onLine = (line: string) => {
				remember(line);
				const parsed = parseTorLine(line);
				if (parsed.kind === "socks") port = parsed.port;
				else if (parsed.kind === "locked") fail(new DataDirLocked(dataDir));
				else if (parsed.kind === "progress") {
					onUpdate?.(`tor: ${parsed.percent}% ${parsed.summary}`);
					if (parsed.percent === 100) {
						clearTimeout(timer);
						if (!port) {
							fail(new Error("tor bootstrapped without announcing its SOCKS port"));
							return;
						}
						this.port = port;
						resolve(port);
					}
				}
			};
			child.stdout?.on("data", (chunk: Buffer) => {
				buffered += chunk.toString();
				const lines = buffered.split("\n");
				buffered = lines.pop() ?? "";
				for (const line of lines) onLine(line);
			});
			child.stderr?.on("data", (chunk: Buffer) => remember(chunk.toString().trim()));
			child.on("error", (error) => fail(error));
			child.on("exit", (code) => {
				clearTimeout(timer);
				if (this.child === child) {
					this.child = undefined;
					this.port = undefined;
				}
				// Rejecting a settled promise is a no-op, so this only reports a failed start.
				reject(new Error(`tor exited with ${code} before bootstrapping:\n${log.join("\n")}`));
			});
		});
	}
}

export default async function (pi: ExtensionAPI) {
	const found = torLookup.find();
	if (!found) return;

	const daemon = new TorDaemon(found.tor, found.geoip);
	const config: RenderConfig = {
		enabled: true,
		sameSiteOnlyHosts: [],
		renderHosts: [],
		learnHosts: false,
		maxWaitMs: TOR_TUNING.maxWaitMs,
	};

	pi.registerTool({
		name: "tor_fetch",
		label: "Web Fetch (Tor)",
		description:
			"Fetch a URL through the installed Tor Browser over the Tor network, headless; .onion addresses work. " +
			"Reads the page like magpi_fetch_rendered: waits for it to settle, reads every frame, returns markdown; " +
			"`html` adds the rendered HTML and `screenshot` a PNG of the top of the page. The first call in a session " +
			"starts tor (up to a minute); each page then takes 10-60 seconds. Automation is detectable, so this hides " +
			"the origin of the request, not that it is automated. `interactive` opens a visible window for the user to get " +
			"past a CAPTCHA, and needs the user at this machine.",
		promptSnippet: "Read a page through Tor Browser over the Tor network, .onion included",
		promptGuidelines: [
			"Use tor_fetch only for .onion addresses or when the user asks for a page to be read through Tor; magpi_fetch and magpi_fetch_rendered are faster for everything else.",
			"Call tor_fetch with interactive: true only when the user asks for it, typically after tor_fetch returned a bot check or CAPTCHA; the user has to be at this machine to solve it in the window.",
		],
		parameters: (await fetchParameters("Tor Browser")) as never,
		async execute(_toolCallId, params: FetchParams, signal, onUpdate, ctx) {
			const url = normalizeUrl(params.url);
			// Before tor starts: without a dialog nobody can say the window is done.
			const interactive = interactiveOption(params.interactive, ctx, "tor_fetch", "Tor Browser", url, signal);
			const update = (text: string) => onUpdate?.({ content: [{ type: "text", text }] } as never);
			const port = await daemon.socksPort(update);
			const launch = torBrowserLaunch(port);
			let outcome: RenderOutcome;
			try {
				outcome = await retryNavigation(() => render(url, found.browser, config, signal, update, {
					prefs: launch.prefs,
					env: launch.env,
					capture: { html: params.html === true, screenshot: params.screenshot === true },
					// No request interception, and so no tracker block, over Tor. Measured on a .onion
					// CAPTCHA page loading Google reCAPTCHA, 3 runs per combination: with interception
					// on, a reCAPTCHA script got no response in 6 of 6 runs although the renderer's
					// continue was acknowledged; off, the widget loaded in 6 of 6. Reading the app's
					// torrc-defaults or not made no difference. Why interception stalls these requests
					// under Tor Browser is not known.
					intercept: false,
					interactive,
				}), signal, update);
			} catch (error) {
				const failed = failureResult(url, error, "tor-render");
				if (failed) return failed as never;
				throw error;
			}
			return { content: renderContent(url, outcome, `rendered through Tor: ${describeOutcome(outcome)}`, "tor-render"), details: {} };
		},
	});

	pi.on("session_shutdown", async () => {
		daemon.stop();
		return undefined;
	});
}
