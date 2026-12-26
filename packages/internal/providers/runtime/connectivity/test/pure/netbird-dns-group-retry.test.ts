import { parseTenantId } from "@hobo/core";
import { isJsonObject, type JsonObject, parseJsonValue } from "@hobo/core/json";
import {
	type ChaosInjection,
	chaosTransport,
	fetchFromTransport,
} from "@hobo/testing-core";
import { expect, it } from "vitest";
import { createNetbirdOverlay } from "../../src/overlay/netbird.js";
import { createNetbirdApiClient } from "../../src/overlay/netbird-api.js";

const COLLECTION = "/api/dns/nameservers";
const HOBO_GROUP = "HoBo hierarchical DNS zones";

function management(groups: JsonObject[] = []) {
	const configure = async (
		domains: string[],
		faults: readonly ChaosInjection[] = [],
		losesWriteResponse = false,
	) => {
		const { transport } = chaosTransport(async ({ method, url, body }) => {
			const path = new URL(url).pathname;
			const sent = parseJsonValue(body ?? "null");
			let answer: JsonObject | JsonObject[] = groups;
			if (method !== "GET") {
				if (!isJsonObject(sent)) throw new Error("expected a JSON object");
				const id =
					method === "POST"
						? `dns-${groups.length + 1}`
						: path.slice(COLLECTION.length + 1);
				answer = Object.fromEntries([...Object.entries(sent), ["id", id]]);
				const at = groups.findIndex((group) => group.id === id);
				groups.splice(at < 0 ? groups.length : at, 1, answer);
			}
			if (losesWriteResponse && method !== "GET") throw new Error("lost");
			return { status: 200, headers: {}, body: JSON.stringify(answer) };
		}, faults);
		return createNetbirdOverlay({
			api: createNetbirdApiClient({
				managementUrl: "https://netbird.example.com",
				accessToken: "token",
				fetchImpl: fetchFromTransport(transport),
			}),
		}).configureSplitDns({
			tenantId: parseTenantId("acme"),
			domains,
			nameservers: ["100.100.100.100"],
		});
	};
	return { groups, configure };
}

it("keeps one group per tenant across repeated configuration", async () => {
	const { groups, configure } = management();
	await configure(["one.test"]);
	await configure(["two.test"]);
	expect(groups).toMatchObject([{ id: "dns-1", domains: ["two.test"] }]);
});

it("finds the group whose create response was lost", async () => {
	const { groups, configure } = management();
	const lost = await configure(["one.test"], [], true);
	expect(lost.applied).toBe(false);
	expect(groups).toHaveLength(1);
	expect((await configure(["one.test"])).applied).toBe(true);
	expect(groups).toHaveLength(1);
});

it("updates every duplicate that an earlier version left", async () => {
	const { groups, configure } = management([
		{ id: "a", name: "hobo-acme", description: HOBO_GROUP, domains: ["old"] },
		{ id: "b", name: "hobo-acme", description: HOBO_GROUP, domains: ["old"] },
	]);
	expect((await configure(["new.test"])).applied).toBe(true);
	expect(groups.map(({ id, domains }) => [id, domains])).toEqual([
		["a", ["new.test"]],
		["b", ["new.test"]],
	]);
});

it("leaves another owner's group with the same name alone", async () => {
	const theirs = {
		id: "a",
		name: "hobo-acme",
		description: "ours",
		domains: [],
	};
	const { groups, configure } = management([theirs]);
	const result = await configure(["new.test"]);
	expect(result.applied).toBe(false);
	expect(result.notes.join()).toContain("HoBo did not create");
	expect(groups).toEqual([theirs]);
});

it("creates nothing when the groups cannot be listed", async () => {
	const { groups, configure } = management();
	const result = await configure(
		["one.test"],
		[{ at: 0, fault: "malformed-body" }],
	);
	expect(result.applied).toBe(false);
	expect(groups).toEqual([]);
});
