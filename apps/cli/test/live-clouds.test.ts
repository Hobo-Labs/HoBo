import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
	cloudResourceName,
	parseSpendLimit,
	runCloudApplyLane,
} from "./support/cloud-apply-lane.js";
import { CLOUD_PROVIDERS } from "./support/cloud-apply-providers.js";
import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const receipts = fileURLToPath(
	new URL("../../../.hobo/clouds/", import.meta.url),
);
const setting = (variable: string) => process.env[variable] ?? "";
const sleep = async (ms: number) => {
	await delay(ms);
};
const chosen = new Set(
	CLOUD_PROVIDERS.filter(({ limitVariable, variables }) =>
		[limitVariable, ...variables].every((variable) => setting(variable) !== ""),
	),
);
const session = chosen.size > 0 ? await establishLiveOwnerSession() : undefined;

for (const provider of CLOUD_PROVIDERS) {
	const { slug, title, limitVariable, currency, entries, variables, open } =
		provider;
	describe.skipIf(!session?.established || !chosen.has(provider))(
		`${title} live lane (creates and deletes a real resource; needs ${entries.map(ownerEntry).join(" and ")} in the owner's store session: ${OWNER_SESSION_PRECONDITION}; ${variables.join(", ")}; and a spending limit in ${limitVariable})`,
		() => {
			it("applies, reads back and destroys", async () => {
				const limit = parseSpendLimit(
					limitVariable,
					setting(limitVariable),
					currency,
				);
				const secrets = new Map<string, string>();
				for (const entry of entries) {
					const value = await session?.resolve(
						ownerEntry(entry),
						`${slug}://live-lane`,
					);
					if (!value || !/^[\x21-\x7e]+$/u.test(value))
						throw new Error(
							`${ownerEntry(entry)} is empty or holds a space or line break`,
						);
					secrets.set(entry, value);
				}
				const run = randomBytes(4).toString("hex");
				process.stderr.write(
					`${title}, resource of this run: ${cloudResourceName(run)}\n`,
				);
				const receipt = await runCloudApplyLane(
					run,
					open({
						read: setting,
						secret: (entry) => secrets.get(entry) ?? "",
						deps: { fetchImpl: globalThis.fetch, sleep, now: Date.now },
					}),
					limit,
					{
						sleep,
						now: Date.now,
						report: (detail) => {
							let shown = detail;
							for (const value of secrets.values())
								shown = shown.replaceAll(value, "[credential]");
							process.stderr.write(`${shown}\n`);
						},
					},
				);
				const recorded = `${JSON.stringify(receipt, null, "\t")}\n`;
				for (const value of secrets.values())
					expect(recorded.includes(value)).toBe(false);
				mkdirSync(receipts, { recursive: true });
				writeFileSync(`${receipts}${slug}.json`, recorded);
				expect(receipt.cleanup).toEqual({ remaining: 0 });
				expect(receipt.failure).toBeUndefined();
				expect(receipt).toMatchObject({
					applied: true,
					readBack: true,
					reapplied: "noop",
				});
			}, 7_200_000);
		},
	);
}
