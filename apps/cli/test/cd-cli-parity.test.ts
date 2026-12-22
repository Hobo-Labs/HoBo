import { DEPLOY_SUBCOMMANDS } from "@hobo/commands";
import { describe, expect, it } from "vitest";
import { CD_DEPLOY_SUBCOMMANDS } from "../src/cd-deploy.js";

function usageFlags(usage: string): string[] {
	return [
		...new Set([...usage.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1] ?? "")),
	].sort();
}

const PUBLISHER_TOKEN_USAGE = new Map([
	["freight record", ["publisher-token-file"]],
	["source poll", ["publisher-token-file"]],
]);

describe("hobo deploy shell/CD parity", () => {
	it("each usage line names exactly the flags the shell accepts for it", () => {
		const common = new Set(DEPLOY_SUBCOMMANDS.common);
		for (const [name, sub] of Object.entries(CD_DEPLOY_SUBCOMMANDS)) {
			const declared = [...(DEPLOY_SUBCOMMANDS.subcommands.get(name) ?? [])]
				.filter((flag) => !common.has(flag))
				.sort();
			const landing = PUBLISHER_TOKEN_USAGE.get(name) ?? [];
			const settled = (flags: readonly string[]) =>
				flags.filter((flag) => !landing.includes(flag));
			expect(settled(usageFlags(sub.usage)), name).toEqual(settled(declared));
		}
	});
});
