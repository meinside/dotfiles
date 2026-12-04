/**
 * `extensions/magpi-render.ts`: the decisions that can be tested without a browser.
 * The settle rule, the extractor choice, empty-render diagnosis, browser discovery and
 * the registration gate, the WebSocket framing, the fallback detection and its learned
 * hosts, and the escalation inside `magpi_fetch` (page signals, the rule, and the webpage
 * handler against a fake MagPi, plus one check that the real MagPi still has the pieces
 * it is built on).
 *
 * No browser is launched and no network is touched. What runs inside the page (the
 * composed-tree walk, scrolling, the tracker block) was measured by hand; the
 * measurements sit beside the values in `TUNING`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import * as renderModule from "../extensions/magpi-render.ts";
import { CONFIG_DIR, piPackageDir } from "./lib.ts";

const {
	TUNING,
	registrableDomain,
	isContentBearing,
	shouldSettle,
	isChallenge,
	coverageOf,
	chooseExtractor,
	toFrameResult,
	assembleMarkdown,
	classifyEmpty,
	emptyDetail,
	retryStartup,
	BrowserExited,
	findBrowser,
	browserLookup,
	learnedStorePath,
	loadLearned,
	saveLearned,
	learnHost,
	hostMatchesPattern,
	shouldRenderHost,
	isThinFetch,
	thinNote,
	configPaths,
	loadConfig,
	renderArtifactPath,
	profilePrefs,
	browserArgs,
	pageText,
	pruneCaptures,
	reportsChallenge,
	minCharsFor,
	isFurniture,
	interactiveOption,
	renderContent,
	failureResult,
	EmptyRender,
	RequestLog,
	failedRequestsText,
	describeOutcome,
	fetchProperties,
	RawWebSocket,
	isBlockedHost,
	pageSignals,
	embeddedText,
	isProse,
	escalation,
	markdownTitle,
	llmsProbes,
	webpageHandler,
	NO_SIGNALS,
} = renderModule as typeof import("../extensions/magpi-render.ts");

/** Type stripping leaves the CJS default nested one level deeper (as in guard.test.ts). */
const entry = (renderModule as { default?: unknown }).default;
const activate = (typeof entry === "function" ? entry : (entry as { default?: unknown })?.default) as (pi: unknown) => Promise<void>;

const frame = (over: Partial<Parameters<typeof chooseExtractor>[0]> = {}) => ({
	url: "https://example.com/",
	depth: 0,
	markdown: "# Title\n\nbody",
	plainLen: 100,
	visibleLen: 100,
	tables: 0,
	structured: [],
	og: {},
	...over,
});

// ---------------------------------------------------------------- tuning invariants

test("the tuning block holds together", () => {
	const s = TUNING.settle;
	assert.ok(s.minWaitMs < s.maxWaitMs, "a minimum longer than the cap can never settle");
	assert.ok(s.stableRounds >= 2, "one stable poll is not a plateau check");
	assert.ok(
		s.stableRounds * s.pollMs >= 1_400,
		"the stability window must exceed the 1.4 s mid-load pause measured on the catalogue page",
	);
	assert.equal(s.contentBearing.sameSiteOnly, false, "same-site-only must stay opt-in; see the comment");
	// The chat widget renders 22 characters; the shop page's smallest content frame has 1,499.
	assert.ok(TUNING.empty.frameMinChars > 22 && TUNING.empty.frameMinChars < 1_499, "frame furniture threshold");
	// A statute page's 144,599 characters sit inside one <form> and rendered to 70.
	assert.ok(!(TUNING.boilerplate.skipTags as readonly string[]).includes("FORM"), "a form can wrap the whole page");
	assert.ok(s.staleRequestMs > 1_200 * 4, "a shorter stale cutoff abandons slow data requests; measure their durations before lowering it");
	const { maxScreens, screensPerPoll } = TUNING.scroll;
	assert.ok((maxScreens / screensPerPoll) * s.pollMs <= s.minWaitMs * 1.5, "scrolling should end near minWaitMs");
});

// ---------------------------------------------------------------- same-site heuristic

test("registrable domain folds subdomains and known two-part suffixes", () => {
	const cases: Array<[string, string]> = [
		["kr.example.com", "example.com"],
		["api.kr.example.com", "example.com"], // the case sameSiteOnly exists for
		["shop.example.co.kr", "example.co.kr"],
		["example.co.kr", "example.co.kr"],
		["a.b.c.example.co.jp", "example.co.jp"],
		["example.com", "example.com"],
		["localhost", "localhost"],
	];
	for (const [host, expected] of cases) assert.equal(registrableDomain(host), expected, host);
});

test("only a response that could carry content resets the idle timer", () => {
	const opts = { sameSiteOnly: false, pageDomain: "example.com" };
	// A GA beacon: 204 with an empty body. Counting these, the network is never quiet.
	assert.equal(isContentBearing({ status: 204, bodySize: 0, mimeType: "text/plain" }, opts), true);
	assert.equal(isContentBearing({ status: 302, bodySize: 0, mimeType: "" }, opts), false);
	assert.equal(isContentBearing({ status: 200, bodySize: 0, mimeType: "image/png" }, opts), false);
	assert.equal(isContentBearing({ status: 200, bodySize: 3286, mimeType: "application/json" }, opts), true);
	assert.equal(isContentBearing(undefined, opts), false);
});

test("same-site mode ignores third parties and keeps the site's own api host", () => {
	const opts = { sameSiteOnly: true, pageDomain: "example.com" };
	const json = { status: 200, bodySize: 3286, mimeType: "application/json" };
	assert.equal(isContentBearing({ ...json, url: "https://api.kr.example.com/api/v1/series/search" }, opts), true);
	assert.equal(isContentBearing({ ...json, url: "https://beacon.analytics.example.net/api/v2/rum" }, opts), false);
	assert.equal(isContentBearing({ ...json, url: "https://sync.ads.example.org/syncframe" }, opts), false);
	// An unparseable url is not silently dropped: losing a real signal is the worse failure.
	assert.equal(isContentBearing({ ...json, url: "not a url" }, opts), true);
});

// ---------------------------------------------------------------- settle rule

test("settling needs every condition, not any of them", () => {
	const ok = { elapsedMs: 5_000, stableRounds: 4, quietForMs: 2_000, inflight: 0, totalText: 14_296 };
	assert.equal(shouldSettle(ok), true);
	// A mid-load pause on the catalogue page: settling here loses its 11 tables.
	assert.equal(shouldSettle({ elapsedMs: 2_900, stableRounds: 2, quietForMs: 900, inflight: 2, totalText: 2_767 }), false);
	assert.equal(shouldSettle({ ...ok, elapsedMs: 1_000 }), false, "before the minimum wait");
	assert.equal(shouldSettle({ ...ok, stableRounds: 1 }), false, "a single stable poll is a plateau, not the end");
	assert.equal(shouldSettle({ ...ok, quietForMs: 200 }), false, "still fetching");
	assert.equal(shouldSettle({ ...ok, inflight: 1 }), false, "a request is on the wire");
	assert.equal(shouldSettle({ ...ok, totalText: 0 }), false, "nothing rendered yet");
	assert.equal(shouldSettle({ ...ok, challenge: true }), false, "a bot check may still navigate away");
});

test("after a person confirms the window, stable text settles without the network or bot-check conditions", () => {
	// The solved reCAPTCHA demo: stable, but its widget keeps the network busy.
	const solved = { elapsedMs: 5_000, stableRounds: 4, quietForMs: 300, inflight: 2, totalText: 31, challenge: true };
	assert.equal(shouldSettle(solved), false, "headless keeps waiting, as before");
	assert.equal(shouldSettle({ ...solved, confirmed: true }), true);
	assert.equal(shouldSettle({ ...solved, confirmed: true, stableRounds: 1 }), false, "the text must still hold still");
	assert.equal(shouldSettle({ ...solved, confirmed: true, elapsedMs: 1_000 }), false, "and the minimum wait still applies");
	// hCaptcha's success page names its CAPTCHA.
	const success = 'Verification Success! siteverify response data: { "success": true, "hostname": "hcaptcha.com" }';
	assert.equal(reportsChallenge(success, false), true, "headless: short and says captcha, as before");
	assert.equal(reportsChallenge(success, true), false, "confirmed: never reported as a bot check");
});

test("only a short page reading like a bot check holds the settle back", () => {
	assert.equal(isChallenge("Just a moment... Checking your browser", 40), true);
	assert.equal(isChallenge("Just a moment... Checking your browser", 1_000), false, "an article mentioning it");
	assert.equal(isChallenge("Voron Trident ACM Panel Set £43.50", 40), false);
	// the cap still ends a challenge that never clears
	assert.equal(shouldSettle({ elapsedMs: 30_000, stableRounds: 9, quietForMs: 9_000, inflight: 0, totalText: 40, challenge: true }), true);
});

test("the cap settles regardless, so a hung page cannot hold the turn", () => {
	const stuck = { elapsedMs: 30_000, stableRounds: 0, quietForMs: 0, inflight: 3, totalText: 0 };
	assert.equal(shouldSettle(stuck), true);
	assert.equal(shouldSettle({ ...stuck, elapsedMs: 10_000 }), false);
});

// ---------------------------------------------------------------- extractor choice

test("coverage is a ratio against the rendered text and cannot exceed 1", () => {
	assert.equal(coverageOf({ plainLen: 9_360, visibleLen: 13_926 }).toFixed(2), "0.67");
	assert.equal(coverageOf({ plainLen: 0, visibleLen: 0 }), 0);
	assert.ok(coverageOf({ plainLen: 40_540, visibleLen: 40_819 }) <= 1);
	// A shadow-DOM page is measured by walking text nodes, which counted 2% over the extraction.
	assert.equal(coverageOf({ plainLen: 473, visibleLen: 464 }), 1);
});

test("a table in the output beats Readability outright", () => {
	// Measured on the catalogue page: layout 0.97 with 11 tables, Readability 0.08 with none.
	const catalogue = frame({
		plainLen: 9_360,
		visibleLen: 13_926,
		tables: 11,
		readableMarkdown: "x".repeat(1_060),
		readablePlainLen: 1_060,
	});
	assert.equal(chooseExtractor(catalogue).chosen, "layout");
});

test("Readability wins only when it actually covers more of a table-less page", () => {
	const thinLayout = frame({ plainLen: 100, visibleLen: 1_000, tables: 0, readableMarkdown: "## Title\n\nbody", readablePlainLen: 900 });
	assert.equal(chooseExtractor(thinLayout).chosen, "readability");
	const layoutBetter = frame({ plainLen: 800, visibleLen: 1_000, tables: 0, readableMarkdown: "## Title", readablePlainLen: 100 });
	assert.equal(chooseExtractor(layoutBetter).chosen, "layout");
	const noCandidate = frame({ plainLen: 100, visibleLen: 1_000, tables: 0 });
	assert.equal(chooseExtractor(noCandidate).chosen, "layout", "no candidate means the layout pass stands");
});

// ---------------------------------------------------------------- assembly

test("frames are assembled in order, labelled, and empty ones dropped", () => {
	const out = assembleMarkdown("https://shop.example/goods", [
		frame({ depth: 0, markdown: "main body", plainLen: 90, visibleLen: 100, tables: 1 }),
		frame({ depth: 1, url: "https://shop.example/review_catalog", markdown: "| 번호 | 후기 |", plainLen: 90, visibleLen: 100, tables: 1 }),
		frame({ depth: 1, url: "https://shop.example/blank", markdown: "   ", plainLen: 0, visibleLen: 0 }),
	]);
	assert.match(out, /^# https:\/\/shop\.example\/goods/);
	assert.match(out, /rendered: main document \| layout \| coverage 0\.90 \| 1 tables/);
	assert.match(out, /rendered: frame https:\/\/shop\.example\/review_catalog/);
	assert.equal(out.includes("blank"), false, "a frame with no text contributes nothing");
	assert.ok(out.indexOf("main body") < out.indexOf("| 번호 | 후기 |"), "tree order is preserved");
});

test("structured data survives the trip from the page to the document, or degrades to nothing", () => {
	const result = toFrameResult(
		{ url: "https://shop.example/product/1", depth: 0 },
		{ markdown: "body", plainLen: 4, visibleLen: 4, tables: 11 },
		{ blocks: [{ "@type": "Product", name: "Widget A1" }], og: { "og:title": "Widget A1" } },
	);
	assert.deepEqual(result.structured, [{ "@type": "Product", name: "Widget A1" }]);
	assert.deepEqual(result.og, { "og:title": "Widget A1" });
	assert.equal(result.tables, 11);

	const out = assembleMarkdown("https://shop.example/product/1", [result]);
	assert.match(out, /structured data \(schema\.org\)/);
	assert.match(out, /"@type": "Product"/);
	assert.equal(out.includes("null"), false, "a dropped block must never serialise as null");
	assert.match(out, /\| og:title \| Widget A1 \|/, "OpenGraph is what a page without ld+json still declares");

	const bare = toFrameResult(
		{ url: "https://example.com/", depth: 0 },
		{ markdown: "body", plainLen: 4, visibleLen: 4, tables: 0 },
		{ blocks: undefined as unknown as unknown[], og: undefined as unknown as Record<string, string> },
	);
	assert.deepEqual(bare.structured, []);
	assert.deepEqual(bare.og, {});
	const plain = assembleMarkdown("https://example.com/", [bare]);
	assert.equal(plain.includes("schema.org"), false);
	assert.equal(plain.includes("opengraph"), false);
});

test("a chosen Readability article keeps its structure and stays markdown", () => {
	const article = frame({
		depth: 0,
		markdown: "thin",
		plainLen: 4,
		visibleLen: 1_000,
		tables: 0,
		readableMarkdown: "## Message Assistant\n\nAn message editor with AI improves sentences.\n\n- 15 languages",
		readablePlainLen: 700,
	});
	const out = assembleMarkdown("https://www.example.com/", [article]);
	assert.match(out, /rendered: main document \| readability/);
	assert.match(out, /^## Message Assistant$/m, "headings survive");
	assert.match(out, /^- 15 languages$/m, "list items survive");
	assert.equal(/<div|<svg|<path|<p>/.test(out), false, "no HTML may reach a markdown document");
});

// ---------------------------------------------------------------- empty diagnosis

test("an empty render is diagnosed rather than returned", () => {
	assert.equal(classifyEmpty("잠시만 기다려 주세요 Just a moment... Cloudflare"), "botcheck");
	assert.equal(classifyEmpty("계속하려면 로그인이 필요합니다"), "login");
	assert.equal(classifyEmpty("Please sign in to continue"), "login");
	assert.equal(classifyEmpty("TEL 02-551-3611 사업자등록번호"), "empty");
	// A bot check that also mentions signing in is a bot check: retrying a login does not help.
	assert.equal(classifyEmpty("Access denied. Please log in."), "botcheck");
});

// ---------------------------------------------------------------- browser discovery

test("an empty render names the document's HTTP status when there was one", () => {
	// An empty 404 and an empty 403 look the same on screen and call for different next steps.
	assert.equal(emptyDetail("empty", false, 25_000, 404), "the rendered page held no text (HTTP 404)");
	assert.equal(emptyDetail("botcheck", false, 25_000, 403), "the page served a bot check (HTTP 403)");
	assert.equal(emptyDetail("empty", true, 25_000), "nothing settled within 25000ms");
});

test("a browser that quits during startup is launched once more, and nothing else is retried", async () => {
	let calls = 0;
	const flaky = async () => {
		calls += 1;
		if (calls === 1) throw new BrowserExited("browser exited with 0");
		return "ws://127.0.0.1:1";
	};
	assert.equal(await retryStartup(flaky, 2, 0), "ws://127.0.0.1:1");
	assert.equal(calls, 2);

	calls = 0;
	const dead = async () => {
		calls += 1;
		throw new BrowserExited("browser exited with 0");
	};
	await assert.rejects(retryStartup(dead, 2, 0), BrowserExited);
	assert.equal(calls, 2, "gives up after the configured attempts");

	calls = 0;
	const hung = async () => {
		calls += 1;
		throw new Error("browser did not announce a BiDi port in 20000ms");
	};
	await assert.rejects(retryStartup(hung, 2, 0), /did not announce/);
	assert.equal(calls, 1, "a timeout has already cost its wait");
});

test("the configured binary wins, then fixed paths, then PATH", () => {
	const onlyFirefoxApp = (path: string) => path === "/Applications/Firefox.app/Contents/MacOS/firefox";
	assert.equal(findBrowser(undefined, onlyFirefoxApp, ""), "/Applications/Firefox.app/Contents/MacOS/firefox");
	assert.equal(
		findBrowser("/opt/custom/firefox", (p) => p === "/opt/custom/firefox" || onlyFirefoxApp(p), ""),
		"/opt/custom/firefox",
		"an explicit browserBinary is not second-guessed",
	);
	// A Homebrew formula, Nix or Flatpak install sits where no fixed list predicts.
	assert.equal(
		findBrowser(undefined, (p) => p === "/home/me/.nix-profile/bin/firefox", "/usr/bin:/home/me/.nix-profile/bin"),
		"/home/me/.nix-profile/bin/firefox",
	);
	assert.equal(findBrowser(undefined, () => false, "/usr/bin:/bin"), undefined);
});

test("this machine's Firefox is found by the real lookup", (t) => {
	// A note rather than a failure: the checks run on machines that may not have one.
	const found = findBrowser(undefined);
	t.diagnostic(found ? `firefox: ${found}` : "no firefox on this machine; magpi-render registers nothing");
});

// ---------------------------------------------------------------- config

test("config paths sit beside MagPi's own, and defaults are safe", () => {
	const paths = configPaths("/tmp/project");
	assert.match(paths.global, /\.pi\/agent\/magpi-render\.json$/);
	assert.equal(paths.project, "/tmp/project/.pi/magpi-render.json");
	const config = loadConfig("/tmp/definitely-not-a-project", false);
	assert.equal(typeof config.enabled, "boolean");
	assert.ok(Array.isArray(config.sameSiteOnlyHosts));
});

test("the command writes to a stable per-url path instead of a custom message", () => {
	const first = renderArtifactPath("https://kr.example.com/catalogue/detail/12345/?variant=A1-2020-500");
	assert.match(first, /\/pi\/magpi-render\/kr\.example\.com-[0-9a-f]{8}\.md$/);
	assert.equal(
		renderArtifactPath("https://kr.example.com/catalogue/detail/12345/?variant=A1-2020-500"),
		first,
		"re-rendering the same url overwrites rather than accumulating",
	);
	assert.notEqual(renderArtifactPath("https://kr.example.com/other"), first);
	assert.match(renderArtifactPath("not a url"), /magpi-render\/page-[0-9a-f]{8}\.md$/);
});

test("captures sit beside the markdown under the same name, and another app keeps its own directory", () => {
	const md = renderArtifactPath("https://example.com/a");
	assert.equal(renderArtifactPath("https://example.com/a", "png"), md.replace(/\.md$/, ".png"));
	assert.match(renderArtifactPath("https://example.com/a", "html", "tor-render"), /\/pi\/tor-render\/example\.com-[0-9a-f]{8}\.html$/);
});

// ---------------------------------------------------------------- captures

test("a screenshot profile loads images, and nothing else about the profile changes", () => {
	const prefs = [...TUNING.browser.prefs];
	assert.ok(prefs.some((pref) => pref.includes("permissions.default.image")), "the default profile blocks images");
	assert.deepEqual(profilePrefs(prefs), prefs);
	assert.deepEqual(profilePrefs(prefs, { html: true }), prefs, "HTML does not need images");
	const shot = profilePrefs(prefs, { screenshot: true });
	assert.ok(!shot.some((pref) => pref.includes("permissions.default.image")));
	assert.equal(shot.length, prefs.length - 1);
	assert.deepEqual(profilePrefs(prefs, {}, true), shot, "a person solving an image CAPTCHA needs images too");
});

test("interactive is off unless asked, refused without dialogs, and its dialog names the window and waits, cancellable", async () => {
	const seen: Array<{ title: string; message: string; options?: { timeout?: number; signal?: AbortSignal } }> = [];
	const ui = {
		confirm: async (title: string, message: string, options?: { timeout?: number; signal?: AbortSignal }) => {
			seen.push({ title, message, options });
			return true;
		},
	};
	assert.equal(interactiveOption(undefined, { hasUI: true, ui }, "t", "Firefox", "https://e.com/", undefined), undefined);
	assert.equal(interactiveOption(false, { hasUI: true, ui }, "t", "Firefox", "https://e.com/", undefined), undefined);
	assert.throws(
		() => interactiveOption(true, { hasUI: false, ui }, "magpi_fetch_rendered", "Firefox", "https://e.com/", undefined),
		/magpi_fetch_rendered interactive needs pi's interactive UI/,
	);
	const controller = new AbortController();
	const option = interactiveOption(true, { hasUI: true, ui }, "t", "Firefox", "https://e.com/", controller.signal);
	assert.equal(await option?.waitForUser(), true);
	assert.match(seen[0].title, /^Firefox: /);
	assert.match(seen[0].message, /^https:\/\/e\.com\//);
	assert.equal(seen[0].options?.timeout, TUNING.interactive.waitForUserMs);
	assert.equal(seen[0].options?.signal, controller.signal, "an aborted tool call closes the dialog");
});

test("verdicts read the page's text, not the URL heading: a URL with 'recaptcha' is no bot check", () => {
	const href = "https://www.google.com/recaptcha/api2/demo";
	// The plain text of the reCAPTCHA demo's success page after its furniture frame was dropped.
	const plain = `# ${href}`;
	assert.equal(classifyEmpty(plain), "botcheck", "the bug: the heading alone reads as a bot check");
	assert.equal(classifyEmpty(pageText(plain, href)), "empty");
	const success = pageText(`# ${href} Verification Success... Hooray!`, href);
	assert.equal(success, "Verification Success... Hooray!");
	assert.equal(isChallenge(success, success.length), false);
});

test("a confirmed interactive page keeps every frame with text, however short; headless keeps its thresholds", () => {
	const success = { visibleLen: 31, plainLen: 31, markdown: "Verification Success... Hooray!" };
	assert.equal(isFurniture(success), true, "headless: a 31-character frame is furniture");
	assert.equal(isFurniture(success, true), false, "interactive: the person said it is the page");
	// reCAPTCHA's refusal, in its own iframe.
	const refusal = { visibleLen: 90, plainLen: 90, markdown: "Try again later. Your computer or network may be sending automated queries." };
	assert.equal(isFurniture(refusal, true), false, "a short frame can be what explains the page");
	assert.equal(isFurniture({ visibleLen: 0, plainLen: 0, markdown: "" }, true), true, "a frame without text still is");
	assert.equal(minCharsFor(false), TUNING.empty.minChars);
	assert.ok(minCharsFor(true) <= success.plainLen);
});

test("only an interactive render drops --headless, and nothing else on the command line changes", () => {
	const headless = browserArgs("/tmp/p");
	assert.ok(headless.includes("--headless"));
	assert.deepEqual(headless.slice(-2), ["--profile", "/tmp/p"]);
	assert.deepEqual(browserArgs("/tmp/p", true), headless.filter((arg) => arg !== "--headless"));
});

/** Points XDG_CACHE_HOME at a temporary directory for one test, so captures land there. */
function useTempCache(t: { after: (fn: () => void) => void }): void {
	const dir = mkdtempSync(join(tmpdir(), "render-cache-"));
	const saved = process.env.XDG_CACHE_HOME;
	t.after(() => {
		if (saved === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	});
	process.env.XDG_CACHE_HOME = dir;
}

test("captures are pruned to the newest few per directory, and nothing else there is touched", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "render-prune-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const at = (name: string, seconds: number) => {
		writeFileSync(join(dir, name), "x");
		utimesSync(join(dir, name), seconds, seconds);
	};
	for (let i = 0; i < 5; i += 1) at(`page-${i}.png`, 1_000 + i);
	at("page-5.html", 2_000);
	at("rendered.md", 1);
	mkdirSync(join(dir, "tor-data-0"));
	pruneCaptures(dir, 3);
	assert.deepEqual(readdirSync(dir).sort(), ["page-3.png", "page-4.png", "page-5.html", "rendered.md", "tor-data-0"]);
	pruneCaptures(join(dir, "absent"), 3); // a missing directory is not an error
});

test("the tool result is markdown first, then only the captures asked for, each saved and named", (t) => {
	useTempCache(t);
	const outcome = { markdown: "# page", frames: 1, settleMs: 1, hitCap: false, responses: 1, blocked: 0, tables: 0, structured: 0 };

	const plain = renderContent("https://example.com/", outcome, "rendered: x");
	assert.deepEqual(plain, [{ type: "text", text: "# page\n\n<!-- rendered: x -->" }], "no capture asked, none returned");

	const html = `<html>${"x".repeat(TUNING.capture.htmlInlineMaxChars + 10)}</html>`;
	const png = Buffer.from("not really a png").toString("base64");
	const full = renderContent("https://example.com/", { ...outcome, html, screenshot: png }, "rendered: x", "tor-render");
	assert.equal(full.length, 4);
	const htmlBlock = full[1] as { type: "text"; text: string };
	assert.match(htmlBlock.text, new RegExp(`the first ${TUNING.capture.htmlInlineMaxChars} shown`));
	const htmlPath = renderArtifactPath("https://example.com/", "html", "tor-render");
	assert.ok(htmlBlock.text.includes(htmlPath));
	assert.equal(readFileSync(htmlPath, "utf8"), html, "the saved copy is whole");
	assert.deepEqual(full[3], { type: "image", data: png, mimeType: "image/png" });
	assert.equal(
		readFileSync(renderArtifactPath("https://example.com/", "png", "tor-render"), "utf8"),
		"not really a png",
		"the image is saved decoded",
	);
});

test("an empty render still shows its captures and failed requests, as an error; with neither it stays a throw", (t) => {
	useTempCache(t);
	const png = Buffer.from("png").toString("base64");
	const shot = new EmptyRender("Rendered x and got 72 characters: the page served a bot check.", "One more step", { screenshot: png });
	const result = failureResult("https://example.onion/", shot, "tor-render");
	assert.ok(result);
	assert.equal(result.isError, true, "still a failure to the model, not a page");
	assert.match((result.content[0] as { text: string }).text, /72 characters[\s\S]*Text on the page: One more step/);
	assert.deepEqual(result.content.at(-1), { type: "image", data: png, mimeType: "image/png" });

	const blank = failureResult("https://example.onion/", new EmptyRender("empty", "", { screenshot: png }), "tor-render");
	assert.ok(blank);
	assert.match((blank.content[0] as { text: string }).text, /The page held no text\./, "a spinner page says so, not nothing");
	const requestsOnly = failureResult(
		"https://example.onion/",
		new EmptyRender("empty", "", { failedRequests: [{ url: "https://www.google.com/recaptcha/api.js", reason: "NS_ERROR_NET_TIMEOUT" }] }),
	);
	assert.ok(requestsOnly);
	assert.match((requestsOnly.content[1] as { text: string }).text, /NS_ERROR_NET_TIMEOUT: https:\/\/www\.google\.com/);
	assert.equal(failureResult("https://example.com/", new EmptyRender("empty", "", {})), undefined, "nothing captured: rethrow");
	assert.equal(failureResult("https://example.com/", new Error("timed out")), undefined, "other failures: rethrow");
});

test("failed requests are the browser's errors, 4xx/5xx and unanswered ones, never the tracker block", () => {
	const log = new RequestLog();
	log.sent("1", "https://www.google.com/recaptcha/api.js");
	log.errored("1", "NS_ERROR_NET_TIMEOUT");
	log.sent("2", "https://ads.doubleclick.net/x");
	log.block("2");
	log.errored("2", "NS_ERROR_ABORT");
	log.sent("3", "https://example.com/api");
	log.completed("3", 403);
	log.sent("4", "https://example.com/ok");
	log.completed("4", 200);
	log.sent("5", "http://a.example/old");
	log.completed("5", 503);
	log.completed("5", 200, "http://a.example/new");
	log.sent("6", "https://cdn.example/slow.js");
	log.sent("7", "data:image/png;base64,AAAA");
	log.errored("7", "x");
	// Telemetry dropped on navigation: counted, not listed.
	log.sent("8", "https://www.google.com/gen_204?s=web");
	log.errored("8", "NS_ERROR_ABORT");
	log.sent("9", "https://w.hcaptcha.com/logo.png");
	log.errored("9", "NS_BINDING_ABORTED");
	assert.deepEqual(log.failures(["6", "2"]), [
		{ url: "https://www.google.com/recaptcha/api.js", reason: "NS_ERROR_NET_TIMEOUT" },
		{ url: "https://example.com/api", reason: "HTTP 403" },
		{ url: "https://cdn.example/slow.js", reason: "no response by the end of the render" },
	]);
	assert.equal(log.cancelled, 2);
});

test("a request without a response says where it stopped: interception, headers, or body", () => {
	const log = new RequestLog();
	for (const id of ["held", "released", "refused", "headers", "plain"]) log.sent(id, `https://e.com/${id}`);
	for (const id of ["held", "released", "refused", "headers"]) log.intercepted(id);
	log.continued("released");
	log.continueFailed("refused", "no such request");
	log.continued("headers");
	log.started("headers", 200);
	const reasons = Object.fromEntries(
		log.failures(["held", "released", "refused", "headers", "plain"]).map((entry) => [entry.url.split("/").pop(), entry.reason]),
	);
	assert.match(reasons.held, /still held by the renderer's request interception/);
	assert.match(reasons.released, /interception released it/);
	assert.match(reasons.refused, /continuing it failed: no such request/);
	assert.match(reasons.headers, /response began \(HTTP 200\) but did not finish/);
	assert.equal(reasons.plain, "no response by the end of the render");
});

test("the failed-request section is capped, cut per URL, and absent when nothing failed", () => {
	assert.equal(failedRequestsText([]), "");
	assert.equal(failedRequestsText(undefined), "");
	const { maxFailedRequests: max, failedUrlMaxChars: width } = TUNING.capture;
	const many = Array.from({ length: max + 5 }, (_, i) => ({ url: `https://e.com/${i}/${"x".repeat(width)}`, reason: "HTTP 404" }));
	const text = failedRequestsText(many);
	assert.match(text, new RegExp(`\\(${max + 5}, the first ${max} shown`));
	assert.equal(text.split("\n").length, max + 1);
	assert.ok(text.split("\n")[1].endsWith("..."));
	assert.match(failedRequestsText(many.slice(0, 1), 15), /; 15 cancelled by the page or browser, not listed\)/);
	assert.equal(failedRequestsText([], 15), "", "cancellations alone explain nothing");
});

test("a CAPTCHA that never says captcha is still a bot check, and a page that is one says so", () => {
	// The short variant of a .onion search engine's check, as rendered.
	assert.equal(classifyEmpty("One more step Please complete the security check to access"), "botcheck");
	const outcome = { markdown: "", frames: 1, settleMs: 60_000, hitCap: true, responses: 1, blocked: 0, tables: 0, structured: 0 };
	assert.doesNotMatch(describeOutcome(outcome), /bot check/);
	assert.match(describeOutcome({ ...outcome, challenge: true }), /bot check \(CAPTCHA\), not the content/);
});

test("both fetch tools take a url, and html, screenshot and interactive as opt-in flags naming their browser", () => {
	const properties = fetchProperties("Tor Browser");
	assert.deepEqual(
		Object.entries(properties).map(([name, { type }]) => `${name}:${type}`),
		["url:string", "html:boolean", "screenshot:boolean", "interactive:boolean"],
	);
	assert.match(properties.interactive.description, /visible Tor Browser window/);
});

// ---------------------------------------------------------------- websocket framing

test("text frames round-trip byte-exact, including the 16- and 64-bit length forms", () => {
	const multibyte = JSON.stringify({ 항목: "상품 사양 A1-2020", 단가: "12,345원" });
	for (const text of [...[5, 125, 126, 1_000, 70_000].map((size) => "a".repeat(size)), multibyte]) {
		const decoded = RawWebSocket.decodeFrame(RawWebSocket.encodeText(text));
		assert.ok(decoded, `frame of ${text.length} characters should decode`);
		assert.equal(decoded.opcode, 0x1);
		assert.equal(decoded.fin, true);
		assert.equal(decoded.payload.toString("utf8"), text);
		assert.equal(decoded.rest.length, 0);
	}
});

test("a partial frame decodes to nothing rather than to garbage", () => {
	const full = RawWebSocket.encodeText("x".repeat(300));
	for (const cut of [1, 2, 3, 10, full.length - 1]) {
		assert.equal(RawWebSocket.decodeFrame(full.subarray(0, cut)), undefined, `truncated at ${cut}`);
	}
});

test("frames are decoded one at a time, leaving the remainder", () => {
	const joined = Buffer.concat([RawWebSocket.encodeText("first"), RawWebSocket.encodeText("second")]);
	const one = RawWebSocket.decodeFrame(joined);
	assert.equal(one?.payload.toString("utf8"), "first");
	const two = RawWebSocket.decodeFrame(one?.rest ?? Buffer.alloc(0));
	assert.equal(two?.payload.toString("utf8"), "second");
	assert.equal(two?.rest.length, 0);
});

test("a server ping is recognised as a control frame, not as a message", () => {
	// Server frames are unmasked: 0x89 = FIN + ping, zero length.
	const decoded = RawWebSocket.decodeFrame(Buffer.from([0x89, 0x00]));
	assert.equal(decoded?.opcode, 0x9);
	assert.equal(decoded?.payload.length, 0);
});

// ---------------------------------------------------------------- learned hosts

const thin = (over: Record<string, unknown> = {}) => ({
	url: "https://www.example.com/",
	handler: "webpage",
	kind: "article",
	contentBytes: 0,
	...over,
});

test("a shell is recognised from MagPi's own details, and nothing else is", () => {
	// The two measured shells: a landing page cached 0 bytes under a healthy title, the catalogue page 315.
	assert.equal(isThinFetch(thin()), true, "0 bytes with a title is the worst case");
	assert.equal(isThinFetch(thin({ url: "https://kr.example.com/x", contentBytes: 315 })), true);
	// A real page.
	assert.equal(isThinFetch(thin({ contentBytes: 13_377 })), false);
	// A specialised handler's thin answer is a different failure a browser cannot fix.
	for (const handler of ["reddit", "discourse", "naver-blog", "github", "registry"]) {
		assert.equal(isThinFetch(thin({ handler })), false, handler);
	}
	// The renderer must never re-trigger itself.
	assert.equal(isThinFetch(thin({ handler: "render" })), false);
	// Not page-shaped: a pdf, a json document, a cloned repo.
	assert.equal(isThinFetch(thin({ kind: "pdf" })), false);
	assert.equal(isThinFetch(thin({ kind: "json" })), false);
	assert.equal(isThinFetch(thin({ kind: "repo", treePath: "/tmp/tree" })), false);
	// Errors are already loud; only silent success is worth intercepting.
	assert.equal(isThinFetch(thin(), true), false);
	assert.equal(isThinFetch(undefined), false);
	assert.equal(isThinFetch(thin({ url: "file:///etc/passwd" })), false);
});

test("host patterns match exactly, or a wildcard including its own base", () => {
	assert.equal(hostMatchesPattern("kr.example.com", "kr.example.com"), true);
	assert.equal(hostMatchesPattern("KR.Example.com", "kr.example.com"), true, "case is not a distinction");
	assert.equal(hostMatchesPattern("www.example.com", "kr.example.com"), false);
	assert.equal(hostMatchesPattern("kr.example.com", "*.example.com"), true);
	assert.equal(hostMatchesPattern("example.com", "*.example.com"), true, "the base is part of the wildcard");
	assert.equal(hostMatchesPattern("example.com.evil.test", "*.example.com"), false);
	assert.equal(hostMatchesPattern("anything", ""), false);
});

test("configured patterns and learned hosts both route to the browser", () => {
	const learned = { hosts: { "www.example.com": { learnedAt: "2026-09-17T00:00:00Z", bytes: 0, kind: "article" } } };
	assert.equal(shouldRenderHost("www.example.com", [], learned), true, "learned");
	assert.equal(shouldRenderHost("kr.example.com", ["*.example.com"], learned), true, "configured");
	assert.equal(shouldRenderHost("example.com", [], learned), false);
	assert.equal(shouldRenderHost("WWW.EXAMPLE.COM", [], learned), true, "host case must not decide it");
});

test("the learned store round-trips and keeps the first sighting", (t) => {
	const path = join(mkdtempSync(join(tmpdir(), "magpi-learn-")), "nested", "learned.json");
	t.after(() => rmSync(join(path, "..", ".."), { recursive: true, force: true }));

	assert.deepEqual(loadLearned(path), { hosts: {} }, "an absent store is empty, not an error");
	const first = learnHost({ hosts: {} }, "www.example.com", { learnedAt: "2026-09-17T01:00:00Z", bytes: 0, kind: "article" });
	saveLearned(first, path);
	assert.deepEqual(loadLearned(path), first, "a missing directory is created");

	// The original evidence is the interesting one, so a second sighting does not overwrite it.
	const again = learnHost(first, "www.example.com", { learnedAt: "2026-09-18T01:00:00Z", bytes: 12, kind: "text" });
	assert.equal(again.hosts["www.example.com"]?.learnedAt, "2026-09-17T01:00:00Z");
	assert.equal(again, first, "an unchanged store is returned as-is");
	assert.equal(learnHost(first, "", { learnedAt: "x", bytes: 0, kind: "" }), first, "an empty host is not learned");

	writeFileSync(path, "{ not json", "utf8");
	assert.deepEqual(loadLearned(path), { hosts: {} }, "a corrupt store costs one repeated discovery");
});

test("learned hosts live in XDG state and artefacts in XDG cache, outside the agent dir", (t) => {
	const saved = { state: process.env.XDG_STATE_HOME, cache: process.env.XDG_CACHE_HOME };
	t.after(() => {
		for (const [key, value] of [["XDG_STATE_HOME", saved.state], ["XDG_CACHE_HOME", saved.cache]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.XDG_STATE_HOME = "/xdg/state";
	process.env.XDG_CACHE_HOME = "/xdg/cache";
	assert.equal(learnedStorePath(), "/xdg/state/pi/magpi-render/learned.json");
	assert.match(renderArtifactPath("https://example.com/"), /^\/xdg\/cache\/pi\/magpi-render\/example\.com-[0-9a-f]{8}\.md$/);

	delete process.env.XDG_STATE_HOME;
	delete process.env.XDG_CACHE_HOME;
	assert.equal(learnedStorePath(), join(homedir(), ".local/state/pi/magpi-render/learned.json"));
	assert.ok(renderArtifactPath("https://example.com/").startsWith(join(homedir(), ".cache/pi/magpi-render/")));
});

test("the note tells the caller what changed and what to do next", () => {
	const note = thinNote("https://www.example.com/", 0);
	assert.match(note, /0 bytes/);
	assert.match(note, /refresh: true/, "the shell is cached, so a plain refetch would return it again");
	assert.match(note, /magpi_fetch_rendered/, "the one-off escape hatch is named too");
	assert.match(note, /^\n\n<!--[\s\S]*-->$/, "a comment, so it cannot be mistaken for page content");
});

// ---------------------------------------------------------------- registration gate

/** Collects what activation registered, with browser discovery stubbed either way. */
async function activateWith(found: string | undefined): Promise<{
	tools: string[];
	commands: string[];
	events: string[];
	emitted: Array<{ name: string; payload: unknown }>;
}> {
	const original = browserLookup.find;
	browserLookup.find = () => found;
	const tools: string[] = [];
	const commands: string[] = [];
	const events: string[] = [];
	const emitted: Array<{ name: string; payload: unknown }> = [];
	try {
		await activate({
			registerTool: (definition: { name: string }) => tools.push(definition.name),
			registerCommand: (name: string) => commands.push(name),
			on: (name: string) => events.push(name),
			events: { on: () => {}, emit: (name: string, payload: unknown) => emitted.push({ name, payload }) },
		});
	} finally {
		browserLookup.find = original;
	}
	return { tools, commands, events, emitted };
}

test("with a browser present, the tool, the command and a MagPi render handler are registered", async () => {
	const { tools, commands, emitted, events } = await activateWith("/Applications/Firefox.app/Contents/MacOS/firefox");
	assert.deepEqual(tools, ["magpi_fetch_rendered"], "the tool sorts directly under magpi_fetch");
	assert.deepEqual(commands, ["magpi-render"]);
	// Through MagPi, so MagPi does the caching.
	const registrations = emitted.filter((entry) => entry.name === "magpi:register-handler");
	assert.equal(registrations.length, 1, "emitted at load; session_start repeats it idempotently");
	const handler = registrations[0]?.payload as { name: string; match: (url: URL) => boolean; fetch: unknown };
	assert.equal(handler.name, "render");
	assert.equal(typeof handler.match, "function");
	assert.equal(typeof handler.fetch, "function");
	assert.equal(handler.match(new URL("https://example.com/nothing-special")), false, "only listed hosts render");
	// Detection and re-registration both need their hooks.
	assert.ok(events.includes("tool_result"), "detection runs on magpi_fetch results");
	assert.ok(events.includes("session_start"), "registration survives a session replacement");
});

test("without a browser, nothing is registered at all", async () => {
	// This directory travels between machines through dotfiles. A tool that can only
	// fail when called still costs prompt tokens in every session, so it must not exist.
	const { tools, commands, events, emitted } = await activateWith(undefined);
	assert.deepEqual(tools, []);
	assert.deepEqual(commands, []);
	assert.deepEqual(events, [], "no detection either: there is nothing to escalate to");
	assert.deepEqual(emitted, [], "and no handler for MagPi to route into");
});

// ---------------------------------------------------------------- tracker block

test("trackers are blocked with their subdomains, never the page's own site", () => {
	assert.equal(isBlockedHost("www.google-analytics.com", "example.com"), true);
	assert.equal(isBlockedHost("browser-intake-datadoghq.com", "example.com"), true, "the RUM host is its own domain");
	assert.equal(isBlockedHost("gse.groobee.io", "example.com"), true);
	assert.equal(isBlockedHost("api2.amplitude.com", "amplitude.com"), false, "reading amplitude.com loads amplitude.com");
	assert.equal(isBlockedHost("notdoubleclick.net", "example.com"), false, "a suffix match stops at a label");
	assert.equal(isBlockedHost("cdn.example.net", "example.com"), false);
	assert.equal(isBlockedHost("", "example.com"), false);
});

// ---------------------------------------------------------------- page signals

const page = new URL("https://shop.example.co.kr/goods/view?no=1");

test("an empty mount point is a shell; one holding server-rendered markup is not", () => {
	const shell = '<body><div id="__next"></div><script src="/app.js"></script></body>';
	assert.equal(pageSignals(shell, page).emptyRoot, true);
	assert.equal(pageSignals('<div id="root">\n  <!-- app mounts here -->\n</div>', page).emptyRoot, true);
	// nuxt.com: a lazy comment pattern once stretched from these markers to a later
	// `--></div>` and called a fully rendered page empty.
	const ssr = '<div id="__nuxt" class="isolate"><!--[--><!--[--><main><h1>Nuxt</h1><p>Real copy</p></main><!--]--><!--]--></div>';
	assert.equal(pageSignals(ssr, page).emptyRoot, false);
	assert.equal(pageSignals('<div id="sidebar"></div>', page).emptyRoot, false, "only framework mount points count");
});

test("only scripts that run count; data blocks are not code", () => {
	const html =
		'<script src="/a.js"></script><script>init()</script>' +
		'<script type="application/ld+json">{}</script><script type="application/json" id="__NEXT_DATA__">{}</script>';
	assert.equal(pageSignals(html, page).scripts, 2);
	assert.equal(pageSignals("<p>no code at all</p>", page).scripts, 0);
});

test("same-site frames a reader would see are content; players, form targets and hidden frames are not", () => {
	// The electronics shop's product page, reduced to its four iframes.
	const html = [
		'<iframe width="764" height="482" src="https://www.youtube.com/embed/x"></iframe>',
		'<iframe id="goods_review_frame" src="/goods/review_catalog?goods_seq=1&amp;iframe=1" width="100%" height="500"></iframe>',
		'<iframe id="goods_qna_frame" src="https://www.example.co.kr/goods/qna_catalog?goods_seq=1" height="500"></iframe>',
		'<iframe name="actionFrame" src="/main/blank" width="100%" height="0"></iframe>',
		'<iframe src="/tracker" style="display:none"></iframe>',
		'<iframe src="javascript:void(0)"></iframe>',
	].join("");
	assert.deepEqual(pageSignals(html, page).frames, [
		"https://shop.example.co.kr/goods/review_catalog?goods_seq=1&iframe=1",
		"https://www.example.co.kr/goods/qna_catalog?goods_seq=1",
	]);
});

test("prose is told apart from labels, links, styling and identifiers", () => {
	assert.equal(isProse("Learn how to create full-stack web applications with the App Router."), true);
	assert.equal(isProse("2026년 추석 연휴에 따른 배송영향 및 운영안내"), true, "CJK carries more per character");
	assert.equal(isProse("Add to cart"), false, "a label");
	assert.equal(isProse("https://example.com/some/long/path/that/goes/on"), false);
	// Each of these came out of real flight data next to the copy.
	assert.equal(isProse("body{color:#000;background:#fff;margin:0}.next-error-h1{border-right:1px solid}"), false);
	assert.equal(isProse("'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Liberation Mono, monospace"), false);
	assert.equal(isProse("VEU71W_className LH0ceq_className VEU71W_variable LH0ceq_variable"), false);
	assert.equal(isProse("flex items-center justify-between px-4 py-2 md:px-8 text-sm"), false);
	assert.equal(isProse("Ships in two days; returns are free for thirty days after delivery."), true, "a semicolon is prose");
});

test("text is lifted from every data payload MagPi deletes, once, in order", () => {
	const description = "A compact relay module for switching mains loads from a microcontroller.";
	const review = "Works exactly as described and arrived well packed, would buy again.";
	const html = [
		`<script type="application/ld+json">{"@type":"Product","name":"Relay","url":"https://shop.example/relay-module-with-a-long-path","description":"${description}"}</script>`,
		`<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"className":"flex items-center justify-between px-4","reviews":[{"body":"${review}"},{"body":"${review}"}]}}}</script>`,
		`<script>self.__next_f.push([1,"1:[\\"$\\",\\"p\\",null,{\\"children\\":\\"Rendered on the server and streamed to the browser in flight rows.\\"}]\\n"])</script>`,
		'<script>window.__INITIAL_STATE__ = {"faq":[{"answer":"Yes, the coil is rated for continuous duty at five volts."}]};</script>',
		'<script src="/app.js"></script>',
	].join("\n");
	const text = embeddedText(html);
	assert.deepEqual(text.split("\n\n"), [
		description,
		review,
		"Yes, the coil is rated for continuous duty at five volts.",
		"Rendered on the server and streamed to the browser in flight rows.",
	]);
	assert.ok(!text.includes("shop.example"), "links are not prose");
	assert.ok(embeddedText(`<script type="application/json">${JSON.stringify({ t: description.repeat(400) })}</script>`).length <= TUNING.escalate.embeddedMaxChars);
});

// ---------------------------------------------------------------- escalation rule

test("escalation: a shell renders, a short page without scripts stays, frames render", () => {
	const signals = (over: Partial<typeof NO_SIGNALS>) => ({ ...NO_SIGNALS, scripts: 3, ...over });
	const big = TUNING.detect.minContentBytes * 10;
	const thin = TUNING.detect.minContentBytes - 1;
	const data = "x".repeat(TUNING.escalate.embeddedMinChars);
	// The catalogue page: 315 bytes of footer around an empty mount point.
	assert.equal(escalation(315, signals({ emptyRoot: true })).action, "render");
	assert.equal(escalation(big, signals({ emptyRoot: true })).action, "render", "a long footer is still a footer");
	assert.equal(escalation(big, signals({ emptyRoot: true, embedded: data })).action, "embedded");
	assert.equal(escalation(thin, signals({})).action, "render");
	assert.equal(escalation(thin, signals({ embedded: data })).action, "embedded");
	assert.equal(escalation(thin, signals({ scripts: 0 })).action, "keep", "nothing can build more text later");
	assert.equal(escalation(thin, { ...NO_SIGNALS }).action, "render", "unknown scripts count as some");
	const framed = escalation(big, signals({ frames: ["https://shop.example/review", "https://shop.example/qna"] }));
	assert.deepEqual(framed, { action: "render", reason: "2 same-site frames hold content the HTML does not" });
	assert.equal(escalation(big, signals({ frames: ["f"], embedded: data })).action, "render", "frames are not in the data");
	assert.equal(escalation(big, signals({})).action, "keep");
});

// ---------------------------------------------------------------- the webpage handler

type Handler = ReturnType<typeof webpageHandler>;
type Outcome = import("../extensions/magpi-render.ts").RenderOutcome;

/** A MagPi stand-in: canned responses by URL, and a record of what was asked. */
function fakeMagpi(responses: Record<string, { type?: string; body?: string; status?: number }>) {
	const gets: Array<{ url: string; accept?: string }> = [];
	const delegated: string[] = [];
	let cancelled = 0;
	const magpi = {
		defaultHandler: {
			name: "webpage",
			description: "Generic webpage",
			match: () => true,
			fetch: async (url: URL) => {
				delegated.push(url.href);
				return { kind: "pdf", content: "from MagPi" };
			},
		},
		builtinFor: (url: URL) => (url.hostname === "github.com" ? "github" : "webpage"),
		httpGet: async (url: string, _signal?: AbortSignal, headers?: Record<string, string>) => {
			gets.push({ url, accept: headers?.accept });
			const found = responses[url];
			if (!found || (found.status ?? 200) >= 400) throw new Error(`HTTP ${found?.status ?? 404} for ${url}`);
			const response = new Response(found.body ?? "", { headers: { "content-type": found.type ?? "text/html" } });
			const body = response.body;
			if (body) {
				const cancel = body.cancel.bind(body);
				body.cancel = (reason?: unknown) => {
					cancelled += 1;
					return cancel(reason);
				};
			}
			return response;
		},
		htmlToMarkdown: (html: string) => ({ title: "T", markdown: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() }),
	};
	return { magpi, gets, delegated, cancelled: () => cancelled };
}

const outcome = (markdown: string): Outcome => ({
	markdown, frames: 1, settleMs: 4_000, hitCap: false, responses: 10, blocked: 2, tables: 0, structured: 0,
});

function handlerWith(
	magpi: ReturnType<typeof fakeMagpi>["magpi"],
	over: Partial<Parameters<typeof webpageHandler>[0]> = {},
): Handler {
	return webpageHandler({ magpi, others: () => [], enabled: () => true, renderer: () => undefined, ...over });
}

const fetchCtx = { mode: "light" as const, entryDir: "/tmp/unused", exec: undefined };
const SHELL = '<html><body><footer>(c) shop</footer><div id="__next"></div><script src="/app.js"></script></body></html>';
const ARTICLE = `<html><body><article>${"Real article text that MagPi reads well. ".repeat(40)}</article></body></html>`;

test("the webpage handler takes only what MagPi's catch-all would have taken", () => {
	const { magpi } = fakeMagpi({});
	const reddit = { name: "reddit", match: (url: URL) => url.hostname.endsWith("reddit.com"), fetch: async () => ({ kind: "x", content: "" }) };
	const broken = { name: "broken", match: () => { throw new Error("bad match"); }, fetch: async () => ({ kind: "x", content: "" }) };
	let enabled = true;
	const handler = handlerWith(magpi, { others: () => [reddit, broken], enabled: () => enabled });
	assert.equal(handler.name, "webpage", "MagPi's registry replaces by name, dropping its own copy");
	assert.equal(handler.match(new URL("https://example.com/a")), true);
	assert.equal(handler.match(new URL("https://github.com/a/b")), false, "a built-in claims it");
	assert.equal(handler.match(new URL("https://www.reddit.com/r/x")), false, "an extension's handler claims it");
	enabled = false;
	assert.equal(handler.match(new URL("https://example.com/a")), false, "disabled: MagPi falls back to its own");
});

test("a page MagPi reads well is returned as MagPi would, from one request asking for markdown", async () => {
	const fake = fakeMagpi({ "https://example.com/a": { body: ARTICLE } });
	let rendered = 0;
	const handler = handlerWith(fake.magpi, {
		renderer: () => async () => {
			rendered += 1;
			return outcome("x");
		},
	});
	const result = await handler.fetch(new URL("https://example.com/a"), fetchCtx);
	assert.equal(result.kind, "article");
	assert.equal(result.content, fake.magpi.htmlToMarkdown(ARTICLE).markdown);
	assert.equal(rendered, 0);
	assert.equal(fake.gets.length, 1, "no llms.txt probe off the root, no second GET");
	assert.match(fake.gets[0]?.accept ?? "", /^text\/markdown/);
});

test("a markdown answer is kept as markdown, titled from its front matter or first heading", async () => {
	const body = `---\ntitle: "Markdown for Agents"\n---\n\n# Other\n\n${"Converted at the edge. ".repeat(60)}`;
	const fake = fakeMagpi({ "https://example.com/post": { type: "text/markdown; charset=utf-8", body } });
	const result = await handlerWith(fake.magpi).fetch(new URL("https://example.com/post"), fetchCtx);
	assert.deepEqual(result, { kind: "article", title: "Markdown for Agents", content: body.trim() });
	assert.equal(markdownTitle("intro\n\n# The Heading\n\ntext"), "The Heading");
	assert.equal(markdownTitle("no heading at all"), undefined);
});

test("anything that is not an HTML page goes to MagPi's own handler", async () => {
	const fake = fakeMagpi({ "https://example.com/doc.pdf": { type: "application/pdf", body: "%PDF" } });
	const handler = handlerWith(fake.magpi);
	assert.deepEqual(await handler.fetch(new URL("https://example.com/doc.pdf"), fetchCtx), { kind: "pdf", content: "from MagPi" });
	assert.equal(fake.cancelled(), 1, "the body it will fetch again is not downloaded twice");
	// An error status is MagPi's too: it owns the Wayback fallback.
	await handler.fetch(new URL("https://example.com/gone"), fetchCtx);
	assert.deepEqual(fake.delegated, ["https://example.com/doc.pdf", "https://example.com/gone"]);
});

test("llms.txt is probed where MagPi probes it; at the root it is the answer, and its absence costs nothing more", async () => {
	assert.deepEqual(llmsProbes(new URL("https://example.com/docs"), "light"), []);
	assert.deepEqual(llmsProbes(new URL("https://example.com/docs"), "full"), ["llms-full.txt", "llms.txt"]);
	const withLlms = fakeMagpi({ "https://example.com/llms.txt": { type: "text/plain", body: "# Site\n> summary" } });
	assert.deepEqual(await handlerWith(withLlms.magpi).fetch(new URL("https://example.com/"), fetchCtx), {
		kind: "llms-txt",
		content: "# Site\n> summary",
	});
	const without = fakeMagpi({ "https://example.com/": { body: ARTICLE } });
	const result = await handlerWith(without.magpi).fetch(new URL("https://example.com/"), fetchCtx);
	assert.equal(result.kind, "article");
	assert.deepEqual(without.gets.map((get) => get.url), ["https://example.com/llms.txt", "https://example.com/"], "one GET of the page");
});

test("a shell is rendered in the same call, and says why", async () => {
	const fake = fakeMagpi({ "https://example.com/p": { body: SHELL } });
	const asked: string[] = [];
	const handler = handlerWith(fake.magpi, {
		renderer: () => async (url: URL) => {
			asked.push(url.href);
			return outcome(`# p\n\n${"Rendered product data. ".repeat(30)}`);
		},
	});
	const result = await handler.fetch(new URL("https://example.com/p"), fetchCtx);
	assert.deepEqual(asked, ["https://example.com/p"]);
	assert.equal(result.kind, "rendered");
	assert.equal(result.title, "T", "MagPi's title stays");
	assert.match(result.content, /^# p\n\nRendered product data\./);
	assert.match(result.content, /<!-- rendered because the page's mount point is empty in the server's HTML: 1 frame, .*2 trackers blocked/);
});

test("when rendering fails or finds less, MagPi's answer stands", async () => {
	const fake = fakeMagpi({ "https://example.com/p": { body: SHELL } });
	const base = fake.magpi.htmlToMarkdown(SHELL).markdown;
	const failing = handlerWith(fake.magpi, {
		renderer: () => async () => {
			throw new Error("Rendered it and got 12 characters: the page served a bot check --> retry");
		},
	});
	const failed = await failing.fetch(new URL("https://example.com/p"), fetchCtx);
	assert.equal(failed.kind, "article");
	assert.ok(failed.content.startsWith(base));
	assert.match(failed.content, /rendering failed: .*bot check/);
	assert.equal((failed.content.match(/-->/g) ?? []).length, 1, "the error cannot close the comment early");
	const smaller = handlerWith(fake.magpi, { renderer: () => async () => outcome("x") });
	assert.equal((await smaller.fetch(new URL("https://example.com/p"), fetchCtx)).content, base);
	const noBrowser = handlerWith(fake.magpi);
	assert.equal((await noBrowser.fetch(new URL("https://example.com/p"), fetchCtx)).content, base);
});

test("a shell whose data carries its text is completed without a browser", async () => {
	const prose = "Detailed product description that the page hands its scripts as data. ";
	const html = SHELL.replace(
		"</body>",
		`<script type="application/ld+json">${JSON.stringify({ "@type": "Product", description: prose.repeat(30) })}</script></body>`,
	);
	const fake = fakeMagpi({ "https://example.com/p": { body: html } });
	let rendered = 0;
	const handler = handlerWith(fake.magpi, {
		renderer: () => async () => {
			rendered += 1;
			return outcome("x");
		},
	});
	const result = await handler.fetch(new URL("https://example.com/p"), fetchCtx);
	assert.equal(rendered, 0);
	assert.equal(result.kind, "article");
	assert.match(result.content, /## Text from the page's embedded data\n\nDetailed product description/);
	assert.match(result.content, /magpi_fetch_rendered reads it as displayed/);
});

// ---------------------------------------------------------------- the real MagPi

/**
 * The webpage handler imports MagPi's source by path and repeats its llms.txt probe, and
 * a MagPi update can move either. Node's type stripping refuses `.ts` under
 * `node_modules`, so this loads them the way pi does, through pi's own jiti.
 */
test("the installed MagPi still has what the webpage handler is built on", async (t) => {
	const magpiDir = join(CONFIG_DIR, "npm", "node_modules", "pi-magpi");
	const jitiEntry = join(dirname(dirname(piPackageDir())), "jiti", "lib", "jiti.mjs");
	if (!existsSync(magpiDir) || !existsSync(jitiEntry)) {
		t.skip("pi-magpi or pi's jiti is not installed here");
		return;
	}
	const { createJiti } = (await import(pathToFileURL(jitiEntry).href)) as {
		createJiti: (from: string, options: object) => { import: (id: string) => Promise<unknown> };
	};
	const jiti = createJiti(import.meta.url, { moduleCache: false });
	const extension = (await jiti.import(join(CONFIG_DIR, "extensions", "magpi-render.ts"))) as typeof renderModule;
	const internals = await extension.loadMagpiInternals();
	assert.ok(internals, "MagPi's default handler, registry, httpGet or htmlToMarkdown moved");
	assert.equal(internals.builtinFor(new URL("https://github.com/a/b")), "github");
	assert.equal(internals.builtinFor(new URL("https://example.com/a")), "webpage");
	assert.match(internals.htmlToMarkdown(ARTICLE).markdown, /Real article text/);
	const source = readFileSync(join(magpiDir, "src", "handlers", "handler.ts"), "utf8");
	assert.ok(
		source.includes('probes = ["llms-full.txt", "llms.txt"]') && source.includes('url.pathname === "/") probes = ["llms.txt"]'),
		"MagPi changed its llms.txt probe; update llmsProbes() to match",
	);
});
