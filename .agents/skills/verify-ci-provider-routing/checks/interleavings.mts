import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelCheck } from "@hobo/model-check";

const scratch = mkdtempSync(join(tmpdir(), "provider-sessions-"));
try {
	for (const [model, cases] of Object.entries({
		ProviderSessions: {
			unbound: "BoundAccount",
			blind: "NoLostUpdate",
			neighbor: "FreshDecision",
		},
		PairApproval: {
			startOnly: "BeforeDeadline",
			replay: "OneApproval",
			forever: "LiveAccess",
		},
	})) {
		const check = createModelCheck(scratch, model);
		const read = (suffix: string) =>
			readFileSync(
				new URL("../models/" + model + "." + suffix, import.meta.url),
				"utf8",
			);
		for (const [mutation, invariant] of Object.entries(cases)) {
			check(
				model + mutation,
				read("tla"),
				read("cfg").replace('"none"', JSON.stringify(mutation)),
				invariant,
			);
		}
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
