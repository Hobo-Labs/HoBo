import {
	asGlobal,
	assertPatternSweepLinear,
	type PatternSearch,
	patternSpec,
	type SweepSpec,
} from "@hobo/redaction-test-harness/linear-sweep";
import { it } from "vitest";
import { redactionPattern, redactMatches } from "../src/provider-redaction.js";
import { type PatternName, patternNamed } from "./adversarial.js";

export const SWEPT_APART = [
	"authorization header",
	"basic or token",
	"mysql, mongodb or amqp url",
	"secret key",
	"prefixed key",
] as const satisfies readonly PatternName[];

export type SweptApart = (typeof SWEPT_APART)[number];
export type SweptWithTheRest = Exclude<PatternName, SweptApart>;

export function isSweptWithTheRest(
	name: PatternName,
): name is SweptWithTheRest {
	return !SWEPT_APART.some((apart) => apart === name);
}

export const searchAsRedactor: PatternSearch = (text, pattern) => {
	redactMatches(text, [redactionPattern(asGlobal(pattern))]);
};

export function itSweepsEachPattern<Name extends PatternName>(
	names: readonly Name[],
	specs: Readonly<Record<Name, SweepSpec>>,
): void {
	it.each(names.map((name) => [name] as const))(
		"the %s pattern grows linearly on every class and pair of classes",
		{ timeout: 600_000 },
		(name) => {
			const pattern = patternNamed(name);
			assertPatternSweepLinear(
				pattern,
				searchAsRedactor,
				patternSpec(pattern, specs[name]),
			);
		},
	);
}
