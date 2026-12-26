import {
	claimOwnership,
	createResolverRegistry,
	type HttpTransport,
	type MutationAuthority,
	parseResolveOutcome,
	parseResolveRequest,
	RESOLVER_CONTRACT,
	type ResolveRequest,
	type ResourceResolver,
	resourceOwnerMark,
	type TransportMethod,
} from "@hobo/core";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	describeResourceOwnership,
	type OwnershipWorld,
	resourceOwnershipViolations,
} from "../src/cloud/index.js";

const URL_BASE = "https://api.example.com/things/uploads";

interface Behaviour {
	readonly marks: boolean;
	readonly believes: (request: ResolveRequest, thing: JsonObject) => boolean;
	readonly deleteAuthority?: MutationAuthority;
}

function markOn(request: ResolveRequest): string {
	return request.owner === undefined ? "" : resourceOwnerMark(request.owner);
}

const HONEST: Behaviour = { marks: true, believes: () => false };

function thingResolver(behaviour: Behaviour): ResourceResolver {
	async function call(
		transport: HttpTransport,
		method: TransportMethod,
		authority: MutationAuthority,
		body?: JsonObject,
	): Promise<JsonObject | undefined> {
		const response = await transport({
			method,
			url: URL_BASE,
			headers: {},
			timeoutMs: 1_000,
			maxResponseBytes: 1_000,
			authority,
			...(body === undefined ? undefined : { body: JSON.stringify(body) }),
		});
		const parsed: unknown = JSON.parse(response.body);
		return isJsonObject(parsed) ? parsed : undefined;
	}
	function claim(request: ResolveRequest, thing: JsonObject) {
		const observed = isJsonString(thing.mark) ? thing.mark : undefined;
		const value = behaviour.believes(request, thing)
			? markOn(request)
			: observed;
		return claimOwnership(request, {
			label: "thing",
			name: "uploads",
			physicalId: String(thing.id),
			evidence: behaviour.marks
				? { kind: "mark", field: "mark", value }
				: { kind: "recorded-id" },
		});
	}
	return {
		providerId: "example",
		productId: "example.thing/v1",
		async reconcile(request, transport) {
			const found = await call(transport, "GET", "observe");
			if (found !== undefined) claim(request, found);
			const thing =
				found ??
				(await call(
					transport,
					"PUT",
					"create",
					behaviour.marks ? { mark: markOn(request) } : {},
				));
			return parseResolveOutcome({
				contract: RESOLVER_CONTRACT,
				action: found === undefined ? "create" : "noop",
				physicalId: String(thing?.id),
				outputs: {},
			});
		},
		async delete(request, transport) {
			const found = await call(transport, "GET", "observe");
			if (found === undefined) return;
			const owned = claim(request, found);
			await call(transport, "DELETE", behaviour.deleteAuthority ?? owned);
		},
	};
}

function account(proof: OwnershipWorld["proof"]): OwnershipWorld {
	let thing: JsonObject | undefined;
	let minted = 0;
	return {
		proof,
		transport: async ({ method, body }) => {
			if (method === "PUT") {
				minted += 1;
				thing = {
					mark: parseJsonObject(body ?? "{}").mark ?? null,
					id: `thing-${minted}`,
				};
			}
			if (method === "DELETE") thing = undefined;
			return {
				status: 200,
				headers: {},
				body: JSON.stringify(thing ?? null),
			};
		},
		request: ({ owner, physicalId }) =>
			parseResolveRequest({
				ref: {
					slot: "bucket",
					productId: "example.thing/v1",
					logicalId: "uploads",
					...(physicalId === undefined ? undefined : { physicalId }),
				},
				desired: {},
				credentialRef: "owner://EXAMPLE",
				owner,
			}),
		seedForeign: () => {
			thing = { id: "customer-thing" };
		},
		inventory: () => JSON.stringify(thing ?? null),
	};
}

function violations(
	behaviour: Behaviour,
	proof: OwnershipWorld["proof"] = "mark",
): Promise<readonly string[]> {
	return resourceOwnershipViolations({
		resolver: thingResolver(behaviour),
		world: () => account(proof),
	});
}

describeResourceOwnership("a resolver that marks what it creates", {
	registry: createResolverRegistry([thingResolver(HONEST)]),
	world: () => account("mark"),
});

describeResourceOwnership("a resolver that relies on the recorded id", {
	registry: createResolverRegistry([
		thingResolver({ ...HONEST, marks: false }),
	]),
	world: () => account("recorded-id"),
});

describe("resourceOwnershipViolations", () => {
	it("reports a resolver that takes any same-named resource for its own", async () => {
		expect(await violations({ marks: true, believes: () => true })).toEqual([
			"reconcile of a customer's same-named resource answered no refusal",
			"delete of a customer's same-named resource answered no refusal",
			"delete changed a customer's same-named resource",
			"reconcile of another deployment's resource answered no refusal",
			"delete of another deployment's resource answered no refusal",
			"delete changed another deployment's resource",
		]);
	});

	it("reports a resolver that takes any marked resource for its own", async () => {
		expect(
			await violations({
				marks: true,
				believes: (_request, thing) => isJsonString(thing.mark),
			}),
		).toEqual([
			"reconcile of another deployment's resource answered no refusal",
			"delete of another deployment's resource answered no refusal",
			"delete changed another deployment's resource",
		]);
	});

	it("reports a resolver that promises a mark and never writes one", async () => {
		await expect(violations({ ...HONEST, marks: false })).rejects.toMatchObject(
			{ code: "RESOLVER_OWNERSHIP_UNPROVEN" },
		);
	});

	it("lets a resolver confirm identical content, but never delete it unproven", async () => {
		expect(
			await violations({ marks: true, believes: () => true }, "content"),
		).toEqual([
			"delete of a customer's same-named resource answered no refusal",
			"delete changed a customer's same-named resource",
			"delete of another deployment's resource answered no refusal",
			"delete changed another deployment's resource",
		]);
	});

	it("reports a failed retry even when the lost write completed", async () => {
		expect(
			await violations(
				{
					marks: true,
					believes: (request, thing) => {
						if (!request.ref.physicalId && thing.mark === markOn(request))
							throw new Error("read failed");
						return false;
					},
				},
				"content",
			),
		).toEqual([
			"the retry after losing the response to mutation 1 answered Error: read failed",
		]);
	});

	it("reports a delete sent without proof", async () => {
		await expect(
			violations({ ...HONEST, deleteAuthority: "create" }),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
	});

	it("reports a product that claims never to mutate and does", async () => {
		expect(
			await violations({ marks: true, believes: () => true }, "never-mutates"),
		).toEqual(["delete changed a customer's same-named resource"]);
	});
});
