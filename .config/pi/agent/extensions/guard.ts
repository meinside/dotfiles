/**
 * guard.ts - narrow safety gate for the built-in tools
 *
 * pi has no tool permission system by design (docs/security.md, "Choose how to run
 * Pi") and its answer for risky work is to isolate the process, which is no
 * use for a config that edits the home directory. So this blocks writes to
 * credential files, blocks the file-reading tools from returning their contents,
 * confirms machine-changing or irreversible commands and MCP calls their server
 * does not declare safe, and leaves everything else unprompted. Rationale and
 * the limits of the read block in README.md.
 *
 * Calls a `codemode` script makes (`tools.read`, `tools.bash`, MCP tools) reach
 * the same `tool_call`/`tool_result` handlers under their own tool names, with
 * `parentToolCallId` set (docs/mcp.md, "Permissions"), so nothing here keys on
 * the caller. `models.classify()` and `models.generateImages()` are not tool
 * calls and never pass through this file.
 */

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import {
	claimPrompt,
	isUnreachable,
	loadTelegramPort,
	NOTIFY_AFTER_MS,
	type TelegramHandle,
	type TelegramPort,
} from "./lib/telegram.ts";

// ---------------------------------------------------------------- policy

/**
 * Never writable by a tool. Matched against the resolved absolute path, either
 * exactly or as a directory prefix, so `~/.ssh` also covers `~/.ssh/id_ed25519`.
 *
 * Whole directories rather than single files wherever a vendor keeps adding
 * state (`~/.aws` grows token caches), so prefix matching covers whatever the next
 * CLI version writes there. Claude's `settings.json` is here because its hooks run commands.
 * `~/.custom_env` is the untracked file every shell sources, so a write there
 * would land a value in every later process.
 *
 * Agent-dir entries are listed once, under `~/.config/pi/agent`; `withPiTwin` adds
 * the `~/.pi/agent` spelling, since `~/.pi` is a symlink to `~/.config/pi` and a path
 * arrives in whichever form the caller typed. sandbox.test.ts reads both lists, so an
 * agent-dir file added here must also go into sandbox.json's deny lists.
 */
export const PROTECTED_PATHS = withPiTwin([
	"~/.aws",
	"~/.claude/settings.json",
	"~/.config/claude/settings.json",
	"~/.config/gcloud",
	"~/.config/pi/agent/auth.json",
	"~/.config/pi/agent/mcp-auth.json",
	"~/.config/pi/agent/telegram.json",
	"~/.config/rclone",
	"~/.custom_env",
	"~/.gnupg",
	"~/.netrc",
	"~/.npmrc",
	"~/.ollama/id_ed25519",
	"~/.ssh",
]);

/**
 * Never readable by `read` or `grep`, which return file contents: a secret the
 * agent reads is sent to the provider and written to `sessions/*.jsonl` in the
 * clear, whether or not anyone tries to exfiltrate it.
 *
 * Not derived from the write list, because the two differ on purpose:
 *
 * - `~/.aws/config` is worth reading (profiles and regions, no secrets) while the
 *   rest of `~/.aws` is not, so this names the secret-bearing subpaths instead.
 * - Transcripts are read-blocked but not write-blocked: a secret read once lives
 *   on in them, which makes an agent's own history a second credential store.
 *   Sessions are written under XDG state (`PI_CODING_AGENT_SESSION_DIR`,
 *   `~/.local/state/pi/sessions` by default), not under the agent config dir,
 *   so both locations are listed.
 * - Claude's `settings.json` is writable-blocked for its hooks, not for secrets,
 *   so it stays readable.
 * - `~/.custom_env` holds the exported secrets the shell sources (API keys and
 *   tokens), so it is read-blocked as well as write-blocked. `bash` cannot reach
 *   it under the sandbox only as a side effect of the home root being `denyRead`,
 *   which is not a reason to leave the content-returning tools open to it.
 *
 * `bash` is deliberately not gated here; see README.md for why this is a guard
 * against accidents rather than a security boundary.
 */
export const SECRET_PATHS = withPiTwin([
	"~/.aws/cli/cache",
	"~/.aws/credentials",
	"~/.aws/sso",
	"~/.bash_history",
	"~/.claude/sessions",
	"~/.config/claude/history.jsonl",
	"~/.config/claude/sessions",
	"~/.config/gcloud",
	"~/.config/pi/agent/auth.json",
	"~/.config/pi/agent/mcp-auth.json",
	"~/.config/pi/agent/sessions",
	"~/.config/pi/agent/telegram.json",
	"~/.config/rclone",
	"~/.custom_env",
	"~/.gnupg",
	"~/.local/state/pi/sessions",
	"~/.netrc",
	"~/.npmrc",
	"~/.ollama/id_ed25519",
	"~/.python_history",
	"~/.ssh",
	"~/.zsh_history",
]);

/**
 * Shell commands that change the machine outside the workspace, or that cannot
 * be undone. Each one costs the user a prompt, so read-only and reversible forms
 * are excluded on purpose: a noisy gate trains people to accept blindly.
 */
const CONFIRM_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
	// package managers, system wide
	{ pattern: /\bbrew\s+(install|uninstall|remove|upgrade|tap|untap)\b/, label: "homebrew change" },
	{ pattern: /\bnpm\s+(i|install|uninstall|remove|rm)\b[^|;]*\s(-g|--global)\b/, label: "global npm change" },
	{ pattern: /\b(pnpm|yarn|bun)\s+(add|remove)\b[^|;]*\s(-g|--global)\b/, label: "global package change" },
	{ pattern: /\buv\s+tool\s+(install|uninstall|upgrade)\b/, label: "uv tool change" },
	{ pattern: /\b(pip|pip3|pipx)\s+(install|uninstall)\b/, label: "python package change" },
	{ pattern: /\bgem\s+(install|uninstall)\b/, label: "gem change" },
	{ pattern: /\bcargo\s+(install|uninstall)\b/, label: "cargo change" },
	{ pattern: /\bgo\s+install\b/, label: "go install" },
	{ pattern: /\basdf\s+(install|uninstall|global)\b/, label: "asdf change" },
	{ pattern: /\bmason(-tool)?-?install\b|:MasonInstall\b/, label: "mason change" },
	// privilege escalation
	{ pattern: /\bsudo\b/, label: "sudo" },
	// irreversible file and history operations
	{ pattern: /\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/, label: "recursive delete" },
	{ pattern: /\bgit\s+(push)\b[^|;]*(--force\b(?!-with-lease)|(^|\s)-f(\s|$))/, label: "force push" },
	{ pattern: /\bgit\s+reset\s+[^|;]*--hard\b/, label: "hard reset" },
	{ pattern: /\bgit\s+clean\b[^|;]*-[a-zA-Z]*f/, label: "git clean" },
	{ pattern: /\bgit\s+(filter-branch|filter-repo)\b/, label: "history rewrite" },
];

// ---------------------------------------------------------------- helpers

function withPiTwin(paths: string[]): string[] {
	return paths.flatMap((path) => (path.startsWith("~/.config/pi/") ? [path, path.replace("~/.config/pi/", "~/.pi/")] : [path]));
}

/**
 * Expand a leading `~` or a `file://` URL, the two spellings pi's file tools accept
 * besides a plain path, so comparisons are path-shape agnostic.
 */
function expand(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith(`~${sep}`) || path.startsWith("~/")) return resolve(homedir(), path.slice(2));
	if (path.startsWith("file://")) {
		try {
			return fileURLToPath(path);
		} catch {
			return path; // names no local file, and pi's tools reject it too
		}
	}
	return path;
}

/**
 * `absolute` as the file system names it: symlinks followed and, where case is
 * ignored (macOS), the stored letter case. `.native` is what restores the case. A
 * part that does not exist or cannot be read is kept as written.
 */
function realPath(absolute: string): string {
	for (let probe = absolute; ; probe = dirname(probe)) {
		try {
			return resolve(realpathSync.native(probe), relative(probe, absolute));
		} catch {
			if (dirname(probe) === probe) return absolute;
		}
	}
}

/** Each path as listed and as the file system names it: a listed path can be a symlink too. */
const guardedForms = (paths: string[]) => [...new Set(paths.map(expand).flatMap((path) => [path, realPath(path)]))];

const protectedAbsolute = guardedForms(PROTECTED_PATHS);
const secretAbsolute = guardedForms(SECRET_PATHS);

/** `true` when `target`, as written or as the file system names it, is one of `guarded` or inside one. */
function isCovered(guarded: string[], target: string, cwd: string): boolean {
	const expanded = expand(target);
	const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	return [absolute, realPath(absolute)].some((path) =>
		guarded.some((entry) => path === entry || path.startsWith(entry + sep)),
	);
}

/** First policy a command trips, if any. */
function matchCommand(command: string): string | undefined {
	return CONFIRM_PATTERNS.find(({ pattern }) => pattern.test(command))?.label;
}

/**
 * Whether an MCP call needs the user's approval, from the annotations its server
 * declares. This is the rule pi documents for permission extensions
 * (docs/extensions.md, "Tool exposure") and Codex applies, kept as given:
 * missing hints take the MCP defaults (not read-only, may be destructive, open
 * world), so a server that declares nothing is confirmed on every call.
 *
 * The cure for a server that over-prompts is annotations on that server, not a
 * name pattern here: a tool called `get_*` is no evidence the call only reads,
 * and a wrong guess in this direction sends a write without asking.
 */
export function needsApproval(hints: ToolAnnotations | undefined): boolean {
	return (
		hints?.destructiveHint === true ||
		(!hints?.readOnlyHint && ((hints?.destructiveHint ?? true) || (hints?.openWorldHint ?? true)))
	);
}

/** MCP tools are named `mcp__<server>__<tool>` (docs/mcp.md). */
const MCP_PREFIX = "mcp__";

/** Enough of the arguments to tell what the call does, without filling the dialog. */
function preview(input: unknown, max = 400): string {
	const text = JSON.stringify(input) ?? "";
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

// ---------------------------------------------------------------- telegram

/**
 * A confirmation waiting for an answer that may come from Telegram. Its button
 * data is `guard:<pid>:<nonce>:<y|n>`: in Threaded Mode one leader process polls
 * for every pi instance, and a button another instance sent must be passed on to
 * it rather than taken here.
 */
type Pending = { handle: TelegramHandle; settle: (allowed: boolean, where: string) => void };
type CallbackQuery = {
	data?: string;
	from?: { id?: number };
	message?: { message_id?: number; chat?: { id?: number } };
};

const CALLBACK = /^guard:(\d+):([0-9a-f]+):([yn])$/;

/**
 * Settles the confirmation a guard button belongs to. Handlers run before
 * pi-telegram authorizes the sender, so this does: an active-turn target is the
 * paired user's private chat, whose id is that user's id. Every `guard:` button of
 * this process is consumed, answered or not; one passed on would reach the model as
 * a `[callback] guard:…` prompt.
 */
export function answerCallback(update: unknown, pending: Map<string, Pending>, pid = process.pid): "consume" | "pass" {
	const query = (update as { callback_query?: CallbackQuery } | undefined)?.callback_query;
	const match = CALLBACK.exec(query?.data ?? "");
	if (!query || !match) return "pass";
	if (Number(match[1]) !== pid) return "pass";
	const approval = pending.get(match[2]);
	if (!approval) return "consume"; // already answered, or sent before /reload
	const { target, messageIds } = approval.handle;
	const fromOwner = query.from?.id === target.chatId && query.message?.chat?.id === target.chatId;
	if (!fromOwner || !messageIds.includes(query.message?.message_id ?? Number.NaN)) return "consume";
	approval.settle(match[3] === "y", "from Telegram");
	return "consume";
}

// ---------------------------------------------------------------- extension

/** `loadTelegram` and `notifyAfterMs` are parameters so tests can stand in for them; pi passes only `pi`. */
export default function (
	pi: ExtensionAPI,
	loadTelegram: () => Promise<TelegramPort | undefined> = loadTelegramPort,
	notifyAfterMs = NOTIFY_AFTER_MS,
) {
	let telegram: Promise<TelegramPort | undefined> | undefined;
	let unregister: (() => void) | undefined;
	const pending = new Map<string, Pending>();
	const port = () => (telegram ??= loadTelegram());

	// Registered for the whole session, not per confirmation, so a button tapped
	// after its confirmation ended is still consumed instead of reaching the model.
	pi.on("session_start", async () => {
		const found = await port();
		unregister?.();
		unregister = found?.onUpdate((update) => answerCallback(update, pending));
	});
	pi.on("session_shutdown", async () => {
		unregister?.();
		unregister = undefined;
		for (const approval of pending.values()) approval.settle(false, "as the session ended");
	});

	/**
	 * Ask before running. Blocks without asking when no UI can answer: headless runs
	 * (`-p`, `--mode json`) should fail loudly rather than install something.
	 *
	 * Left unanswered for `notifyAfterMs`, the same question also goes to Telegram
	 * (the Telegram turn's chat, else this instance's Thread), and whichever answer
	 * comes first decides. Telegram gets `summary` only, never the command: it can
	 * carry tokens, and a message there stays on Telegram's servers.
	 */
	async function allow(ctx: ExtensionContext, label: string, command: string, summary = label): Promise<boolean> {
		if (!ctx.hasUI) return false;
		let settle!: (allowed: boolean, where: string) => void;
		const decided = new Promise<{ allowed: boolean; where: string }>((resolve) => {
			settle = (allowed, where) => resolve({ allowed, where });
		});
		let done = false;

		// Claimed before the dialog opens: its ui_prompt_start is what prompt-notify.ts checks.
		const release = claimPrompt();
		const local = new AbortController();
		void ctx.ui
			.select(`Allow this ${label}?\n\n  ${command.trim()}`, ["Allow once", "Block"], { signal: local.signal })
			.then((choice) => settle(choice === "Allow once", "locally"), () => settle(false, "locally"));

		const nonce = randomBytes(6).toString("hex");
		const button = (text: string, answer: string) => ({ text, callback_data: `guard:${process.pid}:${nonce}:${answer}` });
		let found: TelegramPort | undefined;
		let sent: Promise<TelegramHandle | undefined> | undefined;
		const timer = setTimeout(() => {
			sent = port().then(async (telegram) => {
				found = telegram;
				if (!telegram || done) return undefined;
				const result = await telegram.send({
					text: `🛡 guard: allow this ${summary}?\nThe full command is shown in the terminal.`,
					replyMarkup: { inline_keyboard: [[button("✅ Allow once", "y"), button("⛔ Block", "n")]] },
				});
				if (!result.ok) {
					if (!isUnreachable(result)) ctx.ui.notify(`guard: Telegram not reached (${result.reason}): ${result.message}`, "warning");
					return undefined;
				}
				if (!done) pending.set(nonce, { handle: result.value, settle });
				return result.value;
			});
		}, notifyAfterMs);

		const { allowed, where } = await decided;
		done = true;
		clearTimeout(timer);
		release();
		pending.delete(nonce);
		local.abort();
		// Not awaited: the tool call should not wait on Telegram to tidy up.
		void sent?.then((handle) => {
			if (handle) void found?.edit(handle, { text: `🛡 guard: ${summary} ${allowed ? "✅ allowed" : "⛔ blocked"} ${where}` });
		});
		return allowed;
	}

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "write" || event.toolName === "edit") {
			const path = event.input.path;
			if (typeof path === "string" && isCovered(protectedAbsolute, path, ctx.cwd)) {
				if (ctx.hasUI) ctx.ui.notify(`Blocked write to protected path: ${path}`, "warning");
				return { block: true, reason: `"${path}" is protected by guard.ts and must be edited by hand` };
			}
			return undefined;
		}

		// `read` always takes a path; `grep`'s is optional and defaults to cwd, which
		// is never a secret path, so an absent path is left alone.
		if (event.toolName === "read" || event.toolName === "grep") {
			const path = event.input.path;
			if (typeof path === "string" && isCovered(secretAbsolute, path, ctx.cwd)) {
				if (ctx.hasUI) ctx.ui.notify(`Blocked read of secret path: ${path}`, "warning");
				return {
					block: true,
					reason: `"${path}" holds credentials and is blocked by guard.ts; ask the user for what you need from it`,
				};
			}
			return undefined;
		}

		// Looked up per call: servers connect in the background and can change their
		// tools, so annotations read at load time would be missing or stale.
		if (event.toolName.startsWith(MCP_PREFIX)) {
			const hints = pi.getAllTools().find((tool) => tool.name === event.toolName)?.annotations;
			if (!needsApproval(hints)) return undefined;
			const call = `${event.toolName} ${preview(event.input)}`;
			if (await allow(ctx, "MCP call", call, `MCP call ${event.toolName}`)) return undefined;
			return {
				block: true,
				reason: `${event.toolName} was not approved (guard.ts: its server's annotations do not mark it safe); ask the user before retrying`,
			};
		}

		if (event.toolName !== "bash") return undefined;

		const command = event.input.command;
		if (typeof command !== "string") return undefined;
		const label = matchCommand(command);
		if (!label) return undefined;

		if (await allow(ctx, label, command)) return undefined;
		return { block: true, reason: `Blocked by guard.ts (${label}); ask the user to run it themselves` };
	});

	/**
	 * The `tool_call` check asks whether the target sits inside a guarded path, so
	 * `grep` pointed at an ancestor (`~`, `~/.config`) still walks into the secrets
	 * underneath it. Blocking every ancestor would block `grep` on this directory,
	 * which holds `auth.json`, so the matches are dropped from the result instead.
	 *
	 * `dist/core/tools/grep.js` prefixes every line with the file path relative to
	 * the search root: `path:line: text` for a match, `path-line- text` for a
	 * context line. A line whose path cannot be read is left alone, since a secret
	 * always arrives with one.
	 */
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "grep" || event.isError) return undefined;
		const root = typeof event.input.path === "string" ? event.input.path : ctx.cwd;
		const rootAbsolute = expand(root);
		let dropped = 0;

		const content = event.content.map((block) => {
			if (block.type !== "text" || typeof block.text !== "string") return block;
			const kept = block.text.split("\n").filter((line) => {
				const match = /^(.+?)[:-]\d+[:-]/.exec(line);
				if (!match) return true;
				if (!isCovered(secretAbsolute, resolve(rootAbsolute, match[1]), ctx.cwd)) return true;
				dropped++;
				return false;
			});
			if (dropped === 0) return block;
			// The model has to know the result is partial, or it reasons from a gap.
			kept.push(`(guard.ts removed ${dropped} line(s) matched in credential files)`);
			return { ...block, text: kept.join("\n") };
		});

		if (dropped === 0) return undefined;
		if (ctx.hasUI) ctx.ui.notify(`Removed ${dropped} grep match(es) from secret paths`, "warning");
		return { content };
	});

	// `!command` typed by the user never goes through tool_call. The user asked
	// for it explicitly, so only the no-UI case is worth blocking; otherwise this
	// would prompt for a command that was just typed by hand.
	pi.on("user_bash", async (event, ctx) => {
		const label = matchCommand(event.command);
		if (!label || ctx.hasUI) return undefined;
		return {
			result: {
				output: `Blocked by guard.ts (${label}): no UI to confirm`,
				exitCode: 1,
				cancelled: false,
				truncated: false,
			},
		};
	});
}
