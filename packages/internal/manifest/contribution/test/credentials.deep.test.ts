import { assertPatternSweepLinear } from "@hobo/redaction-test-harness/linear-sweep";
import { it } from "vitest";
import { assignedSecretPatterns } from "../src/credentials.js";

it.each(assignedSecretPatterns.map((pattern) => [pattern.source, pattern]))(
	"/%s/ grows linearly",
	{ timeout: 600_000 },
	(_source, pattern) => {
		assertPatternSweepLinear(new RegExp(pattern), (text, search) =>
			text.search(search),
		);
	},
);
