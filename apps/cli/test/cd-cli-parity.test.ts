import { CD_SUBCOMMANDS } from "@hobo/commands";
import { describe, expect, it } from "vitest";
import { CD_DEPLOY_SUBCOMMANDS } from "../src/cd-deploy.js";

function usageFlags(usage: string): string[] {
	return [
		...new Set([...usage.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1] ?? "")),
	].sort();
}

describe("hobo cd shell/CD parity", () => {
	it("each usage line names exactly the flags the shell accepts for it", () => {
		const common = new Set(CD_SUBCOMMANDS.common);
		for (const [name, sub] of Object.entries(CD_DEPLOY_SUBCOMMANDS)) {
			const declared = [...(CD_SUBCOMMANDS.subcommands.get(name) ?? [])]
				.filter((flag) => !common.has(flag))
				.sort();
			expect(usageFlags(sub.usage), name).toEqual(declared);
		}
	});
});
