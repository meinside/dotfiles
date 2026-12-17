/**
 * compaction-trigger.ts - start compaction earlier on large context windows
 *
 * pi starts compacting at an absolute margin, `contextWindow - compaction.reserveTokens`.
 * The same 16,384 leaves 25% of a 65k window free and 1.6% of a 1M one, and the check
 * runs on the last assistant usage, so it is always a turn late. At 1.6% a single large
 * file read crosses the line inside that turn, and overflow is not "slightly late":
 * summarizing needs the history sent to the model, so once the window is full there is
 * nothing compaction can do.
 *
 * `CONFIG.triggerRatio` adds a ceiling on top of pi's margin, taking whichever fires
 * first, so large windows stop relying on a margin smaller than a turn and small windows
 * keep pi's behaviour. settings.json and models.json stay untouched.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------- config

const CONFIG = {
	/**
	 * Ceiling on how full the context may get before compaction starts, as a fraction of
	 * the window. 0.92 because a compaction is a slow, full-price call, so compacting early
	 * is expensive; 0.92 of 1M still leaves 80,000 tokens, more than one turn adds.
	 *
	 * Only windows above `reserveTokens / (1 - ratio)` = 204,800 tokens are affected (see
	 * `triggerAt`). Set 1 (or higher) to leave the trigger entirely to pi.
	 */
	triggerRatio: 0.92,
	/** Say in the UI when this, not pi, started a compaction. */
	notify: true,
} as const;

/**
 * pi's default `compaction.reserveTokens`, from DEFAULT_COMPACTION_SETTINGS. Stands in
 * for the configured reserve, which extensions cannot read. Being wrong about it is safe
 * in both directions: a larger real reserve means pi compacts before this ever fires, and
 * a smaller one means this ceiling still holds.
 */
const DEFAULT_RESERVE_TOKENS = 16_384;

// ---------------------------------------------------------------- pure helpers

/**
 * Where compaction should start: the earlier of pi's absolute margin and the ratio
 * ceiling. The ratio only binds on windows above `reserveTokens / (1 - ratio)`, so this
 * lowers the trigger on large windows and leaves small ones exactly as pi had them - a
 * flat 0.92 would give a 65k window only 5,243 tokens of headroom, less than one turn.
 * A ratio outside (0, 1) means "no ceiling".
 */
export function triggerAt(contextWindow: number, reserveTokens: number, ratio: number): number {
	const absolute = contextWindow - reserveTokens;
	if (!(ratio > 0) || ratio >= 1) return absolute;
	return Math.min(absolute, Math.floor(ratio * contextWindow));
}

/**
 * Whether the turn that just ended left the context past that point. `tokens` is null
 * right after a compaction, before the next response has measured anything: unknown is
 * not "over".
 */
export function shouldTriggerEarly(
	usage: { tokens: number | null; contextWindow: number } | undefined,
	reserveTokens: number,
	ratio: number,
): boolean {
	if (!usage || usage.tokens === null || !(usage.contextWindow > 0)) return false;
	return usage.tokens > triggerAt(usage.contextWindow, reserveTokens, ratio);
}

/** Local overrides of CONFIG. */
export interface FileConfig {
	triggerRatio?: number;
}

/**
 * `compaction-trigger.json` in the agent dir, merged over CONFIG. Unreadable or
 * malformed is not an error: a typo in an optional file must not change compaction.
 */
export function readFileConfig(path: string): FileConfig {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as FileConfig;
		// A ratio of 1 or more is meaningful: it disables the ceiling. Zero or negative is not.
		return typeof raw.triggerRatio === "number" && raw.triggerRatio > 0 ? { triggerRatio: raw.triggerRatio } : {};
	} catch {
		return {};
	}
}

// ---------------------------------------------------------------- extension

export default function (pi: ExtensionAPI) {
	const triggerRatio = readFileConfig(join(getAgentDir(), "compaction-trigger.json")).triggerRatio ?? CONFIG.triggerRatio;

	/**
	 * `agent_settled` fires once pi has decided that no compaction, retry or queued
	 * continuation is coming, so this adds a trigger rather than racing pi's own: if pi
	 * was going to compact, it already has.
	 */
	pi.on("agent_settled", (_event, ctx) => {
		const usage = ctx.getContextUsage();
		if (!shouldTriggerEarly(usage, DEFAULT_RESERVE_TOKENS, triggerRatio)) return;
		const at = triggerAt(usage?.contextWindow ?? 0, DEFAULT_RESERVE_TOKENS, triggerRatio);
		if (CONFIG.notify && ctx.hasUI) {
			const percent = Math.round(100 * triggerRatio);
			ctx.ui.notify(`Compacting at ${usage?.tokens} tokens: past the ${percent}% ceiling (${at})`, "info");
		}
		ctx.compact();
	});
}
