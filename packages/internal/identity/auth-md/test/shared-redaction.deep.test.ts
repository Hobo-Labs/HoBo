/**
 * The deep tier of this package's redaction tests (`pnpm run test:deep`): the
 * differential against what it replaced at full size, every pattern it adds
 * swept, and growth measured on hostile text. The fast tier is
 * `shared-redaction.test.ts`.
 */

import {
	KEPT_LOCATOR,
	redactionPattern,
	redactMatches,
	SHARED_PATTERNS,
} from "@hobo/redaction";
import {
	asGlobal,
	assertPatternSweepLinear,
	ownPatterns,
	type PatternSearch,
} from "@hobo/redaction-test-harness/linear-sweep";
import {
	assertGrowsLinearly,
	repeatedTo,
} from "@hobo/redaction-test-harness/linear-time";
import {
	assertRevealsNoMore,
	DEEP_SEEDS,
} from "@hobo/redaction-test-harness/redaction-differential";
import { describe, expect, it } from "vitest";

import { redactText } from "../src/index.js";
import { SECRET_KEY_PATTERN, SECRET_TEXT_PATTERNS } from "../src/redaction.js";
import { redactText as baseRedactText } from "./fixtures/base-redaction.js";

/** A pattern searched the way `redactMatches` searches it, made global. */
const searchAsRedactor: PatternSearch = (text, pattern) => {
	redactMatches(text, [redactionPattern(asGlobal(pattern))]);
};

// The five dashes are built, not written: this package's own test
// (test/redaction.test.ts) refuses a committed file where a dash run and BEGIN
// are followed, with no dash between, by PRIVATE KEY and a dash run, and
// pieces joined by `", "` still read that way.
const DASHES = "-".repeat(5);
const KEY_LINE = `${DASHES}BEGIN PRIVATE KEY${DASHES}`;

describe("redactText", () => {
	it.each([
		["-eyJ", repeatedTo("-eyJ")],
		["BEGIN markers", repeatedTo(KEY_LINE)],
		["short runs", repeatedTo(`${"a-".repeat(19)}. `)],
		// A signature ending in `-`, which a trailing `\b` would refuse, after
		// a run of `eyJ-`: each `eyJ` started the short-JWT search again.
		[
			"eyJ- runs and a signature ending in -",
			(length: number) => `${"eyJ-".repeat(Math.ceil(length / 4))}x.aaaa.----`,
		],
	] as const)(
		"redacting %s grows linearly",
		{ timeout: 600_000 },
		(_case, input) => {
			assertGrowsLinearly((text) => {
				redactText(text);
			}, input);
		},
	);
});

describe("redactText against the scrubber it replaced", () => {
	it.each(DEEP_SEEDS)(
		"hides every marker the old scrubber hid (seed %i)",
		{
			timeout: 600_000,
		},
		(seed) => {
			expect(
				assertRevealsNoMore(baseRedactText, redactText, {
					count: 50_000,
					seed,
					kept: KEPT_LOCATOR,
				}),
			).toBeGreaterThan(1000);
		},
	);
});

// Each of redactText's patterns and its key-name test, on runs of every class and between its own
// fragments (`patternFragments`), but those core shares, which core sweeps.
describe("each pattern on the whole sweep", () => {
	it.each(
		ownPatterns(
			[...SECRET_TEXT_PATTERNS, SECRET_KEY_PATTERN],
			SHARED_PATTERNS,
		).map((pattern) => [pattern.source, pattern] as const),
	)("/%s/ grows linearly", { timeout: 600_000 }, (_source, pattern) => {
		assertPatternSweepLinear(pattern, searchAsRedactor);
	});
});
