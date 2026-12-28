import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	BitwardenError,
	bitwardenBinding,
	createBitwardenSecretsPort,
} from "../src/index.js";
import {
	bitwardenReplays,
	callLine,
	ORGANIZATION_ID,
	PROJECT_ID,
	STATES,
} from "./support/pact-world.js";

const binding = bitwardenBinding({
	organizationId: ORGANIZATION_ID,
	projectId: PROJECT_ID,
});

const LIST = "POST /sdk/secrets.list";
const GET = "POST /sdk/secrets.get";
const CREATE = "POST /sdk/secrets.create";
const UPDATE = "POST /sdk/secrets.update";
const DELETE = "POST /sdk/secrets.delete";
const EMPTY_LIST =
	"secrets.list of an organization without secrets returns no identifiers";

const replays = bitwardenReplays();
afterEach(() => replays.assertHonoured());

describe("the bitwarden SecretsPort", () => {
	it("creates, reads and updates one secret per key in the bound project", async () => {
		const { world, client } = replays.open(
			[STATES.empty, STATES.holds, STATES.updated],
			{
				lifecycle: {
					initial: "empty",
					created: "created",
					creates: [CREATE],
					answers: {
						empty: { [LIST]: EMPTY_LIST },
						updated: {
							[GET]: "secrets.get returns HOBO_CI_VALKEY_URL after its update",
						},
					},
					transitions: { [CREATE]: "created", [UPDATE]: "updated" },
				},
			},
		);
		const port = createBitwardenSecretsPort({ client, binding });
		expect(port.kind).toBe("bitwarden");
		await port.put("HOBO_CI_VALKEY_URL", "fixture-value-1");
		await port.put("HOBO_CI_VALKEY_URL", "fixture-value-3");
		expect(world.countCreates()).toBe(1);
		expect(world.calls.map(callLine)).toEqual([
			LIST,
			CREATE,
			LIST,
			GET,
			UPDATE,
		]);
		const read = await port.access("HOBO_CI_VALKEY_URL");
		expect(read).toMatchObject({ status: "ok", material: "fixture-value-3" });
		expect(binding.apiUrl).toBe("https://api.bitwarden.com");
	});

	it("leaves a secret HoBo did not make unchanged and says how to hand it over", async () => {
		const { world, client } = replays.open([STATES.ownerMade]);
		const port = createBitwardenSecretsPort({ client, binding });
		await expect(
			port.put("HOBO_CI_VALKEY_URL", "fixture-value-3"),
		).rejects.toMatchObject({
			code: "ownership-unproven",
			message: expect.stringMatching(
				/"managed-by=hobo".*HOBO_CI_VALKEY_URL.*rename/u,
			),
		});
		expect(world.calls.map(callLine)).toEqual([LIST, GET]);
		await expect(
			port.proveWritable?.(["MISSING", "HOBO_CI_VALKEY_URL"]),
		).rejects.toMatchObject({
			code: "ownership-unproven",
			message: expect.stringContaining('"HOBO_CI_VALKEY_URL" ('),
		});
		await port.proveWritable?.(["MISSING"]);
		expect(await port.access("HOBO_CI_VALKEY_URL")).toMatchObject({
			material: "fixture-owner-value",
		});
	});

	it("updates the secret its own create made when the answer was lost", async () => {
		let lose = true;
		const { world, client } = replays.open([STATES.empty, STATES.holds], {
			lifecycle: {
				initial: "empty",
				created: "created",
				creates: [CREATE],
				answers: { empty: { [LIST]: EMPTY_LIST } },
				transitions: { [CREATE]: "created" },
			},
			wrap: (transport) => async (request) => {
				const answer = await transport(request);
				if (!lose || !request.url.endsWith("/secrets.create")) return answer;
				lose = false;
				throw new Error("connection lost");
			},
		});
		const port = createBitwardenSecretsPort({ client, binding });
		await expect(
			port.put("HOBO_CI_VALKEY_URL", "fixture-value-1"),
		).rejects.toMatchObject({ code: "unavailable" });
		await port.put("HOBO_CI_VALKEY_URL", "fixture-value-3");
		expect(world.countCreates()).toBe(1);
		expect(world.calls.map(callLine)).toEqual([
			LIST,
			CREATE,
			LIST,
			GET,
			UPDATE,
		]);
	});

	it("ignores the same key in another project", async () => {
		const { world, client } = replays.open([STATES.otherProject]);
		const port = createBitwardenSecretsPort({ client, binding });
		expect(await port.access("HOBO_CI_VALKEY_URL")).toMatchObject({
			status: "denied",
			code: "secret-not-found",
		});
		expect(world.calls.map(callLine)).toEqual([LIST, GET]);
	});

	it("never carries the SDK's error text, which may quote a value", async () => {
		const { world, client } = replays.open([STATES.holds], {
			wrap: (transport) => async (request) => {
				await transport(request);
				throw new Error("boom synthetic-secret-value");
			},
		});
		const port = createBitwardenSecretsPort({ binding, client });
		const result = await port.access("HOBO_CI_VALKEY_URL");
		expect(result).toMatchObject({
			status: "denied",
			code: "bitwarden-unavailable",
		});
		expect(inspect(result)).not.toContain("synthetic-secret-value");
		expect(world.calls.map(callLine)).toEqual([LIST]);
	});

	it("refuses a binding that is not one", () => {
		expect(() =>
			bitwardenBinding({
				organizationId: "nope",
				projectId: "22222222-2222-4222-8222-222222222222",
			}),
		).toThrow(BitwardenError);
		expect(() =>
			bitwardenBinding({
				organizationId: "11111111-1111-4111-8111-111111111111",
				projectId: "22222222-2222-4222-8222-222222222222",
				apiUrl: "http://api.bitwarden.com",
			}),
		).toThrow(BitwardenError);
	});

	it.each(["immediate", "delayed", "absent"] as const)(
		"creates a key only once when visibility is %s",
		async (visibility) => {
			const { world, client } = replays.open([STATES.empty, STATES.claimed], {
				lifecycle: {
					initial: "empty",
					created: "claimed",
					creates: [CREATE],
					answers: {
						empty: { [LIST]: EMPTY_LIST },
						claimed: {
							[LIST]: "secrets.list returns the one claim HOBO_CD_CLAIM_1",
						},
					},
					transitions: { [CREATE]: "claimed" },
				},
				wrap: (transport) => {
					let empty: Awaited<ReturnType<typeof transport>> | undefined;
					let checks = 0;
					return async (request) => {
						const reply = await transport(request);
						if (!request.url.endsWith("/secrets.list")) return reply;
						if (!empty) {
							empty = reply;
							return reply;
						}
						if (
							visibility === "absent" ||
							(visibility === "delayed" && ++checks < 3)
						)
							return empty;
						return reply;
					};
				},
			});
			const port = createBitwardenSecretsPort({ client, binding });
			const save = port.createOnly?.("HOBO_CD_CLAIM_1", "fixture-claim-1");
			if (visibility === "absent") {
				await expect(save).rejects.toMatchObject({ code: "invalid-response" });
				expect(world.calls.map(callLine)).toEqual([
					LIST,
					CREATE,
					LIST,
					LIST,
					LIST,
				]);
				return;
			}
			const first = await save;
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
				...(visibility === "delayed" ? [LIST, LIST] : []),
				LIST,
				GET,
				LIST,
				GET,
				LIST,
				GET,
			]);
		},
	);

	it("lets exactly one of two racing create-only calls win, and keeps one secret", async () => {
		const { world, client } = replays.open(
			[STATES.empty, STATES.raced, STATES.settled],
			{
				lifecycle: {
					initial: "empty",
					created: "raced",
					creates: [CREATE],
					answers: {
						empty: { [LIST]: EMPTY_LIST },
						raced: {
							[LIST]: "secrets.list returns both racing claims HOBO_CD_CLAIM_1",
						},
						settled: {
							[LIST]: "secrets.list returns the racing claim that was kept",
						},
					},
					transitions: { [CREATE]: "raced", [DELETE]: "settled" },
				},
			},
		);
		const one = createBitwardenSecretsPort({ client, binding });
		const two = createBitwardenSecretsPort({ client, binding });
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
			GET,
			GET,
			GET,
			GET,
			DELETE,
		]);
		expect(
			world.calls
				.filter((call) => callLine(call) === DELETE)
				.map((call) => call.body),
		).toEqual([{ ids: ["88888888-8888-4888-8888-888888888888"] }]);
		expect(world.state()).toBe("settled");
		const winner = results[0]?.created ? "one" : "two";
		expect(await one.access("HOBO_CD_CLAIM_1")).toMatchObject({
			material: `fixture-claim-${winner}`,
		});
	});

	it("reads the earliest created secret when a key repeats in the project", async () => {
		const { world, client } = replays.open([STATES.repeated]);
		const port = createBitwardenSecretsPort({ client, binding });
		expect(await port.access("HOBO_CI_VALKEY_URL")).toMatchObject({
			material: "fixture-value-earlier",
		});
		expect(world.calls.map(callLine)).toEqual([LIST, GET, GET]);
	});
});
