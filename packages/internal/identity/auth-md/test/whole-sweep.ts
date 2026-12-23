import {
	assertSweepLinear,
	type SweepPart,
	type SweepResult,
} from "@hobo/redaction-test-harness/linear-sweep";
import { redactText } from "../src/index.js";

const DASHES = "-".repeat(5);
const KEY_LINE = `${DASHES}BEGIN PRIVATE KEY${DASHES}`;
const END_LINE = `${DASHES}END PRIVATE KEY${DASHES}`;

export function assertWholeSweepLinear(
	part: SweepPart,
): readonly SweepResult[] {
	return assertSweepLinear(
		(text) => redactText(text),
		{
			alphabet: "aZ9",
			words: ["eyJ", KEY_LINE, `${KEY_LINE}\nabc\n${END_LINE}`, "Bearer "],
			fragments: ["-----END"],
		},
		{ part },
	);
}
