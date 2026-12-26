import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonString } from "../../src/json.js";
import { sources, tenant } from "./cd-yard-fixture.js";

const vault = () =>
	JSON.parse(readFileSync(join(process.cwd(), "vault.json"), "utf8"));

export function createCdOwnerSessions() {
	return {
		establish: async () => ({ status: "established" as const }),
		credentials: () => ({
			async resolve(ref: string) {
				const token = vault()[ref.replace("owner://", "")];
				if (!isJsonString(token)) throw new Error(`No ${ref}`);
				return { token };
			},
		}),
		close: async () => {},
	};
}
export async function openProductionInputs() {
	return {
		tenant,
		credentialRefs: [],
		runtime: { applicationSources: sources },
		inspect: async () => undefined,
		adopt: async () => {
			throw new Error("Unexpected adoption");
		},
	};
}
