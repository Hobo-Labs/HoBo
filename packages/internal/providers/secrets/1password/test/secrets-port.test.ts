import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	createOnePasswordSecretsPort,
	OnePasswordError,
	onePasswordBinding,
} from "../src/index.js";
import {
	callLine,
	onePasswordReplays,
	STATES,
	VAULT_ID,
} from "./support/pact-world.js";

const binding = onePasswordBinding({
	vaultId: VAULT_ID,
	authMode: "desktop-app",
	accountName: "my.1password.com",
});

const LIST = "POST /sdk/items.list";
const GET = "POST /sdk/items.get";
const CREATE = "POST /sdk/items.create";
const PUT = "POST /sdk/items.put";
const DELETE = "POST /sdk/items.delete";

const replays = onePasswordReplays();
afterEach(() => replays.assertHonoured());

describe("the 1password SecretsPort", () => {
	it("creates, reads and updates one Password item per secret", async () => {
		const { world, client } = replays.open(
			[STATES.empty, STATES.holds, STATES.updated],
			{
				lifecycle: {
					initial: "empty",
					created: "created",
					creates: [CREATE],
					answers: {
						empty: {
							[LIST]: "items.list of an empty vault returns no overviews",
						},
						updated: {
							[GET]:
								"items.get returns HOBO_CI_VALKEY_URL at version 2 after its update",
						},
					},
					transitions: { [CREATE]: "created", [PUT]: "updated" },
				},
			},
		);
		const port = createOnePasswordSecretsPort({ client, binding });
		expect(port.kind).toBe("1password");
		expect(await port.put("HOBO_CI_VALKEY_URL", "fixture-value-1")).toEqual({
			versionId: "1",
		});
		expect(await port.put("HOBO_CI_VALKEY_URL", "fixture-value-3")).toEqual({
			versionId: "2",
		});
		const read = await port.access("HOBO_CI_VALKEY_URL");
		expect(read).toMatchObject({ status: "ok", material: "fixture-value-3" });
		expect(read.status === "ok" && read.valueRef).toMatch(
			/^op:\/\/[a-z0-9]{26}\/[a-z0-9]+\/password$/u,
		);
		expect(
			world.calls.find((call) => callLine(call) === CREATE)?.body,
		).toMatchObject({ category: "Password" });
		expect(await port.listVersions("HOBO_CI_VALKEY_URL")).toEqual(["2"]);
		expect((await port.accessVersion("HOBO_CI_VALKEY_URL", "1")).status).toBe(
			"denied",
		);
		expect(world.countCreates()).toBe(1);
		expect(world.state()).toBe("updated");
	});

	it("leaves an item HoBo did not make unchanged and says how to hand it over", async () => {
		const { world, client } = replays.open([STATES.ownerMade]);
		const port = createOnePasswordSecretsPort({ client, binding });
		await expect(
			port.put("HOBO_CI_VALKEY_URL", "fixture-value-3"),
		).rejects.toMatchObject({
			code: "ownership-unproven",
			message: expect.stringMatching(/itemowner.*tag "hobo".*rename/u),
		});
		expect(world.calls.map(callLine)).toEqual([LIST, GET]);
		await expect(
			port.proveWritable?.(["MISSING", "HOBO_CI_VALKEY_URL"]),
		).rejects.toMatchObject({
			code: "ownership-unproven",
			message: expect.stringMatching(/"HOBO_CI_VALKEY_URL" \(itemowner\)/u),
		});
		await port.proveWritable?.(["MISSING"]);
		expect(await port.access("HOBO_CI_VALKEY_URL")).toMatchObject({
			material: "fixture-owner-value",
		});
	});

	it("updates the item its own create made when the answer was lost", async () => {
		let lose = true;
		const { world, client } = replays.open([STATES.empty, STATES.holds], {
			lifecycle: {
				initial: "empty",
				created: "created",
				creates: [CREATE],
				answers: {
					empty: {
						[LIST]: "items.list of an empty vault returns no overviews",
					},
				},
				transitions: { [CREATE]: "created" },
			},
			wrap: (transport) => async (request) => {
				const answer = await transport(request);
				if (!lose || !request.url.endsWith("/items.create")) return answer;
				lose = false;
				throw new Error("connection lost");
			},
		});
		const port = createOnePasswordSecretsPort({ client, binding });
		await expect(
			port.put("HOBO_CI_VALKEY_URL", "fixture-value-1"),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(await port.put("HOBO_CI_VALKEY_URL", "fixture-value-3")).toEqual({
			versionId: "2",
		});
		expect(world.countCreates()).toBe(1);
	});

	it("answers not-found as a denial, and refuses names that are not keys", async () => {
		const { world, client } = replays.open([STATES.holds]);
		const port = createOnePasswordSecretsPort({ client, binding });
		expect(await port.access("MISSING")).toMatchObject({
			status: "denied",
			code: "secret-not-found",
		});
		await expect(port.put("not a key", "v")).rejects.toThrow(OnePasswordError);
		expect(world.calls.map(callLine)).toEqual([LIST]);
	});

	it("never carries the SDK's error text, which may quote a value", async () => {
		const { world, client } = replays.open([STATES.holds], {
			wrap: (transport) => async (request) => {
				await transport(request);
				throw new Error("boom synthetic-secret-value");
			},
		});
		const port = createOnePasswordSecretsPort({ binding, client });
		const result = await port.access("HOBO_CI_VALKEY_URL");
		expect(result).toMatchObject({
			status: "denied",
			code: "1password-unavailable",
		});
		expect(inspect(result)).not.toContain("synthetic-secret-value");
		await expect(port.put("X", "v")).rejects.toThrow(
			/^1password list items failed: unavailable$/u,
		);
		expect(world.calls.map(callLine)).toEqual([LIST, LIST]);
	});

	it("refuses a binding that is not one", () => {
		expect(() =>
			onePasswordBinding({ vaultId: "short", authMode: "service-account" }),
		).toThrow(OnePasswordError);
		expect(() =>
			onePasswordBinding({
				vaultId: "abcdefghijklmnopqrstuvwxyz",
				authMode: "desktop-app",
			}),
		).toThrow(OnePasswordError);
	});

	it("offers no create-only claim through a client that cannot delete", () => {
		const { world, client } = replays.open([STATES.empty]);
		const { delete: _unused, ...items } = client.items;
		const port = createOnePasswordSecretsPort({ client: { items }, binding });
		expect(port.createOnly).toBeUndefined();
		expect(world.calls).toEqual([]);
	});

	it("creates a key only once: a second create-only sees the first", async () => {
		const { world, client } = replays.open([STATES.empty, STATES.claimed], {
			lifecycle: {
				initial: "empty",
				created: "claimed",
				creates: [CREATE],
				answers: {
					empty: {
						[LIST]: "items.list of an empty vault returns no overviews",
					},
					claimed: {
						[LIST]:
							"items.list returns the one claim HOBO_CD_CLAIM_1 with its creation time",
					},
				},
				transitions: { [CREATE]: "claimed" },
			},
		});
		const port = createOnePasswordSecretsPort({ client, binding });
		const first = await port.createOnly?.("HOBO_CD_CLAIM_1", "fixture-claim-1");
		const second = await port.createOnly?.(
			"HOBO_CD_CLAIM_1",
			"fixture-claim-2",
		);
		expect(first).toMatchObject({ created: true });
		expect(second).toEqual({ created: false });
		expect(await port.access("HOBO_CD_CLAIM_1")).toMatchObject({
			material: "fixture-claim-1",
		});
		expect(world.countCreates()).toBe(1);
		expect(world.calls.map(callLine)).toEqual([
			LIST,
			CREATE,
			LIST,
			LIST,
			LIST,
			GET,
		]);
	});

	it("lets exactly one of two racing create-only calls win, and keeps one item", async () => {
		const { world, client } = replays.open(
			[STATES.empty, STATES.raced, STATES.settled],
			{
				lifecycle: {
					initial: "empty",
					created: "raced",
					creates: [CREATE],
					answers: {
						empty: {
							[LIST]: "items.list of an empty vault returns no overviews",
						},
						raced: {
							[LIST]:
								"items.list returns both racing claims HOBO_CD_CLAIM_1 with their creation times",
						},
						settled: {
							[LIST]: "items.list returns the racing claim that was kept",
						},
					},
					transitions: { [CREATE]: "raced", [DELETE]: "settled" },
				},
			},
		);
		const one = createOnePasswordSecretsPort({ client, binding });
		const two = createOnePasswordSecretsPort({ client, binding });
		const results = await Promise.all([
			one.createOnly?.("HOBO_CD_CLAIM_1", "fixture-claim-one"),
			two.createOnly?.("HOBO_CD_CLAIM_1", "fixture-claim-two"),
		]);
		expect(results.filter((result) => result?.created)).toHaveLength(1);
		expect(world.calls.map(callLine)).toEqual([
			LIST,
			LIST,
			CREATE,
			CREATE,
			LIST,
			LIST,
			DELETE,
		]);
		expect(
			world.calls
				.filter((call) => callLine(call) === DELETE)
				.map((c) => c.body),
		).toEqual([{ vaultId: VAULT_ID, itemId: "itemaaaaaaaaaaaaaaaaaaaaa5" }]);
		expect(world.state()).toBe("settled");
		const winner = results[0]?.created ? "one" : "two";
		expect(await one.access("HOBO_CD_CLAIM_1")).toMatchObject({
			material: `fixture-claim-${winner}`,
		});
	});

	it("reads the earliest created item when a title repeats, and refuses to order items without a creation time", async () => {
		const dated = replays.open([STATES.dated]);
		expect(
			await createOnePasswordSecretsPort({
				client: dated.client,
				binding,
			}).access("HOBO_CI_VALKEY_URL"),
		).toMatchObject({ material: "fixture-value-earlier" });
		expect(dated.world.calls.map((call) => call.body)).toEqual([
			{ vaultId: VAULT_ID },
			{ vaultId: VAULT_ID, itemId: "itemearlier" },
		]);
		const undated = replays.open([STATES.undated]);
		expect(
			await createOnePasswordSecretsPort({
				client: undated.client,
				binding,
			}).access("HOBO_CI_VALKEY_URL"),
		).toMatchObject({
			status: "denied",
			code: "1password-invalid-response",
		});
		expect(undated.world.calls.map(callLine)).toEqual([LIST]);
	});
});
