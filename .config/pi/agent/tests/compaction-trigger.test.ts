/**
 * extensions/compaction-trigger.ts decides when a compaction starts early. The cases pin
 * that the ratio is a ceiling over pi's own margin, never a replacement for it, and that
 * an unmeasured context or a broken config file never starts one.
 *
 * The extension imports pi's package at runtime, so it is loaded behind tests/lib.ts's
 * `redirectPiImports()`. No compaction happens here.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { redirectPiImports } from "./lib.ts";

redirectPiImports();

// Dynamic, so the hook above is installed before the module's own imports run.
const { readFileConfig, triggerAt, shouldTriggerEarly } = await import("../extensions/compaction-trigger.ts");

test("an unreadable or malformed config file leaves the defaults in place", (t) => {
	assert.deepEqual(readFileConfig(join(tmpdir(), "compaction-trigger-does-not-exist.json")), {});

	const dir = mkdtempSync(join(tmpdir(), "compaction-trigger-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const write = (body: string) => {
		const path = join(dir, `${Math.random().toString(36).slice(2)}.json`);
		writeFileSync(path, body, "utf8");
		return path;
	};
	assert.deepEqual(readFileConfig(write("{ not json")), {});
	assert.deepEqual(readFileConfig(write('{"triggerRatio": "high"}')), {}, "a wrong type is not a value");
	assert.deepEqual(readFileConfig(write('{"triggerRatio": 0}')), {}, "a ratio of zero is not a way to disable");
	assert.deepEqual(readFileConfig(write('{"triggerRatio": 1}')), { triggerRatio: 1 }, "1 disables the ceiling");
	assert.deepEqual(readFileConfig(write('{"triggerRatio": 0.85}')), { triggerRatio: 0.85 });
});

test("the ratio ceiling is a ceiling, and only binds where pi's absolute margin is thin", () => {
	const R = 16_384;
	// Above the crossover the ratio wins: a 1M window stops at 92% instead of 98.4%.
	assert.equal(triggerAt(1_000_000, R, 0.92), 920_000);
	assert.equal(triggerAt(1_048_576, R, 0.92), 964_689);
	// The crossover, `reserveTokens / (1 - ratio)`: both rules give the same point.
	assert.equal(triggerAt(204_800, R, 0.92), 188_416);
	assert.equal(204_800 - R, Math.floor(0.92 * 204_800));
	// Below it pi's margin is already the earlier of the two and nothing changes. A flat
	// 92% here would be a regression: 0.92 * 65,536 leaves 5,243 tokens, under one turn.
	assert.equal(triggerAt(200_000, R, 0.92), 183_616);
	assert.equal(triggerAt(131_072, R, 0.92), 114_688);
	assert.equal(triggerAt(65_536, R, 0.92), 49_152);
	// A ratio of 1 or more disables the ceiling; so does a nonsensical one.
	assert.equal(triggerAt(1_000_000, R, 1), 983_616);
	assert.equal(triggerAt(1_000_000, R, 0), 983_616);
	assert.equal(triggerAt(1_000_000, R, Number.NaN), 983_616);
});

test("an unmeasured context is not an over-full one", () => {
	const over = { tokens: 950_000, contextWindow: 1_000_000 };
	assert.equal(shouldTriggerEarly(over, 16_384, 0.92), true);
	assert.equal(shouldTriggerEarly({ tokens: 900_000, contextWindow: 1_000_000 }, 16_384, 0.92), false);
	// Right after a compaction pi reports null until the next response measures the window.
	// Treating that as over would compact again immediately, on nothing.
	assert.equal(shouldTriggerEarly({ tokens: null, contextWindow: 1_000_000 }, 16_384, 0.92), false);
	assert.equal(shouldTriggerEarly(undefined, 16_384, 0.92), false);
	assert.equal(shouldTriggerEarly({ tokens: 950_000, contextWindow: 0 }, 16_384, 0.92), false, "no window, no ratio");
	assert.equal(shouldTriggerEarly(over, 16_384, 1), false, "disabled leaves the decision to pi");
});
