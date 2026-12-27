import type { EventInput, PrincipalRef } from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { describe, expect, it } from "vitest";
import {
	type AccountIdentity,
	CLOUD_EVENTS,
	claimDeployment,
	claimMachineDeployment,
	createInProcessCredentialBroker,
	createInProcessExecutor,
	deploy,
	deploymentImported,
	deploymentViewProjection,
	ERASED_PRINCIPAL_PREFIX,
	foldDeploymentOwnership,
	holdDeployment,
	holdsDeployment,
	MACHINE_ACCOUNT_PREFIX,
	readAccessibleDeployment,
	runCompensation,
	runOrchestrator,
} from "../src/index.js";
import { bindle, registry } from "./support/memory-gateway.js";
import { memoryStore } from "./support/memory-store.js";

const user = (name: string): PrincipalRef => ({
	kind: "user",
	id: `user:${name}`,
});
const TENANT = "acme-corp";
const deploymentId = "shop";
const here = { issuer: "https://id.example.com", tenant: TENANT };

function harness() {
	const { store, log } = memoryStore();
	const actorHost = createInMemoryActorHost();
	const admit = (name: string, port = "kv", source = store, prefix = "user:") =>
		deploy(
			{ store: source, actorHost, registry },
			{ deploymentId, bindle: bindle(port) },
			{ tenant: TENANT, actor: { kind: "user", id: `${prefix}${name}` } },
		);
	const record = (event: EventInput, actor: PrincipalRef) =>
		store.append(`deployment:${deploymentId}`, [event], {
			expectedSeq: log.length,
			actor,
			tenant: TENANT,
		});
	return {
		log,
		store,
		record,
		admit,
		claim: async (name: string, account: string, tenant = TENANT) =>
			(
				await claimDeployment(
					store,
					{ deploymentId, account },
					{ tenant, actor: user(name) },
				)
			).status,
		visible: async (name: string, tenant = TENANT) =>
			(
				await readAccessibleDeployment(store, deploymentId, {
					tenant,
					actor: user(name),
				})
			).length > 0,
		view: () =>
			deploymentViewProjection.get(
				deploymentViewProjection.fold(log),
				deploymentId,
			),
	};
}

const refused = "deployment belongs to a different principal";

describe("deployment ownership", () => {
	it("leaves the deploying account in control until the new owner accepts", async () => {
		const h = harness();
		await h.admit("alice");
		expect(await h.claim("alice", "acme")).toBe("claimed");
		await expect(h.admit("acme")).rejects.toThrow(refused);
		expect(await h.visible("acme")).toBe(false);
		expect(await h.visible("alice")).toBe(true);
		await h.admit("alice");
		expect(h.view()).toMatchObject({
			owner: user("acme"),
			holder: user("alice"),
			pendingClaimBy: user("alice"),
		});

		expect(await h.claim("acme", "acme")).toBe("accepted");
		await expect(h.admit("alice")).rejects.toThrow(refused);
		expect(await h.visible("alice")).toBe(false);
		expect(await h.claim("alice", "alice")).toBe("denied");
		await h.admit("acme");
		expect(await h.visible("acme")).toBe(true);
		expect(await h.claim("acme", "acme")).toBe("already-owned");
	});

	it("lets the claiming account correct a claim, and nobody else", async () => {
		const h = harness();
		await h.admit("alice");
		expect(await h.claim("alice", "acm")).toBe("claimed");
		expect(await h.claim("alice", "acm")).toBe("awaiting-acceptance");
		expect(await h.claim("bob", "bob")).toBe("denied");
		expect(await h.claim("bob", "acm")).toBe("denied");
		expect(await h.claim("alice", "alice", "other")).toBe("no-deployment");
		expect(await h.claim("acm", "acm", "other")).toBe("no-deployment");
		expect(await h.claim("alice", "acme")).toBe("claimed");
		expect(await h.claim("acm", "acm")).toBe("denied");
		expect(h.view()?.owner).toEqual(user("acme"));
	});

	it("refuses to let an account claim a deployment it was not offered", async () => {
		const h = harness();
		expect(await h.claim("bob", "bob")).toBe("no-deployment");
		await h.admit("alice");
		expect(await h.claim("bob", "bob")).toBe("denied");
		expect(await h.claim("alice", "bob", "other")).toBe("no-deployment");
		expect(h.view()?.holder).toEqual(user("alice"));
	});

	it("hides a deployment from other accounts and tenants", async () => {
		const h = harness();
		await h.admit("alice");
		expect(await h.visible("alice")).toBe(true);
		expect(await h.visible("bob")).toBe(false);
		expect(await h.visible("anonymous")).toBe(false);
		expect(await h.visible("alice", "other")).toBe(false);
	});

	it("opens an anonymous deployment to its tenant until it is claimed", async () => {
		const h = harness();
		await h.admit("anonymous");
		expect(await h.visible("bob")).toBe(true);
		await expect(h.admit("bob")).rejects.toThrow(refused);

		expect(await h.claim("anonymous", "acme")).toBe("claimed");
		expect(await h.visible("bob")).toBe(false);
		expect(await h.visible("acme")).toBe(false);
		expect(await h.claim("anonymous", "bob")).toBe("denied");
		expect(await h.claim("anonymous", "acme")).toBe("awaiting-acceptance");
		await h.admit("anonymous");

		expect(await h.claim("acme", "acme")).toBe("accepted");
		await expect(h.admit("anonymous")).rejects.toThrow(refused);
		expect(await h.visible("anonymous")).toBe(false);
	});

	it("gives an imported deployment to the first account that deploys it", async () => {
		const h = harness();
		const imported = deploymentImported({
			deploymentId,
			bindleHash: "sha256:imported",
			resources: ["sessions"],
		});
		await h.record(imported, { kind: "user", id: "user:import" });
		expect(await h.visible("bob")).toBe(true);
		expect(await h.claim("bob", "acmee")).toBe("claimed");
		expect(await h.claim("alice", "alice")).toBe("denied");
		await h.admit("alice");
		expect(await h.claim("bob", "bob")).toBe("denied");
		expect(await h.claim("acmee", "acmee")).toBe("denied");
		expect(h.view()?.holder).toEqual(user("alice"));
		expect(await h.visible("bob")).toBe(false);
	});

	it("keeps an accepted transfer after either account is erased", async () => {
		const h = harness();
		await h.admit("alice");
		await h.claim("alice", "acme");
		await h.claim("acme", "acme");
		const erase = (name: string) =>
			foldDeploymentOwnership(
				h.log.map((event) =>
					event.actor.id === `user:${name}`
						? {
								...event,
								actor: {
									kind: "user",
									id: `${ERASED_PRINCIPAL_PREFIX}digest`,
								},
							}
						: event,
				),
			);
		expect(holdsDeployment(erase("alice"), user("acme"))).toBe(true);
		expect(holdsDeployment(erase("alice"), user("bob"))).toBe(false);
		expect(holdsDeployment(erase("acme"), user("bob"))).toBe(true);
	});

	it("refuses a deploy whose account loses the deployment while it is admitted", async () => {
		const h = harness();
		await h.admit("alice");
		await h.claim("alice", "acme");
		let reads = 0;
		const racing: typeof h.store = {
			...h.store,
			async *read(streamId, fromSeq) {
				if (++reads === 2) await h.claim("acme", "acme");
				yield* h.store.read(streamId, fromSeq);
			},
		};
		const before = h.log.length;
		await expect(h.admit("alice", "sql", racing)).rejects.toThrow(refused);
		expect(reads).toBeGreaterThan(1);
		expect(h.log).toHaveLength(before + 1);
	});

	it("opens a deployment whose agent acted for an erased person", () => {
		const erased = {
			kind: "user" as const,
			id: `${ERASED_PRINCIPAL_PREFIX}digest`,
		};
		expect(
			holdsDeployment(
				{ holder: { kind: "agent", id: "agent:ci", delegatedBy: erased } },
				user("bob"),
			),
		).toBe(true);
	});

	it("lets an agent claim a deployment for itself", async () => {
		const h = harness();
		await h.admit("anonymous");
		const scope = {
			tenant: TENANT,
			actor: { kind: "agent", id: "agent:ci" } as const,
		};
		const claim = { deploymentId, account: "agent:ci" };
		expect((await claimDeployment(h.store, claim, scope)).status).toBe(
			"accepted",
		);
		expect((await claimDeployment(h.store, claim, scope)).status).toBe(
			"already-owned",
		);
		await expect(h.admit("anonymous")).rejects.toThrow(refused);
	});

	it("lets an agent accept a deployment offered to it", async () => {
		const h = harness();
		await h.admit("alice");
		expect(await h.claim("alice", "agent:ci")).toBe("claimed");
		const accept = await claimDeployment(
			h.store,
			{ deploymentId, account: "agent:ci" },
			{ tenant: TENANT, actor: { kind: "agent", id: "agent:ci" } },
		);
		expect(accept).toMatchObject({
			status: "accepted",
			newOwner: { kind: "agent", id: "agent:ci" },
		});
		await expect(h.admit("alice")).rejects.toThrow(refused);
	});

	it("drops an earlier claim from the view when an account deploys", () => {
		const event = (type: string, name: string, data = {}) => ({
			type,
			actor: user(name),
			data,
		});
		expect(
			foldDeploymentOwnership([
				event("deployment.Imported", "importer"),
				event("deployment.Claimed", "bob", {
					newOwner: { kind: "user", id: "acmee" },
				}),
				event("deployment.Requested", "alice"),
			]),
		).toStrictEqual({
			owner: user("alice"),
			holder: user("alice"),
			holderIdentity: undefined,
			claimed: undefined,
			pendingClaimBy: undefined,
			pendingClaimIdentity: undefined,
		});
	});

	it("records who holds a deployment that the gateway did not admit", async () => {
		const h = harness();
		const hold = (name: string, tenant = TENANT) =>
			holdDeployment(h.store, deploymentId, { tenant, actor: user(name) });
		expect(await hold("alice")).toBe("held");
		expect(await hold("alice")).toBe("held");
		expect(h.log).toHaveLength(1);
		expect(await hold("bob")).toBe("denied");
		expect(await hold("alice", "other")).toBe("denied");
		await expect(h.admit("bob")).rejects.toThrow(refused);

		await h.claim("alice", "acme");
		await h.claim("acme", "acme");
		expect(await hold("acme")).toBe("held");
		expect(await hold("alice")).toBe("denied");
		expect(h.log).toHaveLength(3);
	});

	it("records the holder again when a deployment returns after a teardown", async () => {
		const h = harness();
		const scope = { tenant: TENANT, actor: user("alice"), identity: here };
		const hold = () => holdDeployment(h.store, deploymentId, scope);
		const ended = {
			type: CLOUD_EVENTS.DeploymentRolledBack,
			data: { deploymentId },
		};
		await hold();
		await h.record(ended, user("alice"));
		expect(await hold()).toBe("held");
		expect(await hold()).toBe("held");
		expect(h.log.map(({ type }) => type)).toEqual([
			CLOUD_EVENTS.DeploymentHeld,
			CLOUD_EVENTS.DeploymentRolledBack,
			CLOUD_EVENTS.DeploymentHeld,
		]);
		expect(foldDeploymentOwnership(h.log)).toMatchObject({
			holder: user("alice"),
			holderIdentity: here,
		});
	});

	it("records the holder when a delivery joins a deployment the gateway admitted", async () => {
		const h = harness();
		await h.admit("alice");
		const scope = { tenant: TENANT, actor: user("alice") };
		await holdDeployment(h.store, deploymentId, scope);
		expect(h.log.at(-1)?.type).toBe(CLOUD_EVENTS.DeploymentHeld);
	});

	it("records no claim for an unusable account or from a system principal", async () => {
		const h = harness();
		await h.admit("anonymous");
		for (const account of ["", " ", "a b", "anonymous", "subject:digest"])
			expect(await h.claim("alice", account)).toBe("invalid-account");
		const claimed = await claimDeployment(
			h.store,
			{ deploymentId, account: "acme" },
			{ tenant: TENANT, actor: { kind: "system", id: "runtime" } },
		);
		expect(claimed).toEqual({ status: "denied" });
		expect(h.view()?.claimed).toBeUndefined();
	});

	it.each(["did:plc:abc", "github.com/acme"])(
		"accepts a claim from the sign-in identity %s",
		async (id) => {
			const h = harness();
			await h.admit("alice");
			await h.claim("alice", id);
			await claimDeployment(
				h.store,
				{ deploymentId, account: id },
				{ tenant: TENANT, actor: { kind: "user", id } },
			);
			expect(h.view()?.holder).toEqual({ kind: "user", id });
			await h.admit(id.includes(":") ? id : `user:${id}`, "kv", h.store, "");
		},
	);
});

describe("accounts that share a name", () => {
	const others: [string, AccountIdentity | undefined][] = [
		["another tenant", { ...here, tenant: "globex" }],
		["another issuer", { ...here, issuer: "https://other.example.com" }],
		["no identity", undefined],
	];
	const as = (name: string, identity?: AccountIdentity) => ({
		tenant: TENANT,
		actor: user(name),
		...(identity && { identity }),
	});

	it.each(others)("refuses the holder's name from %s", async (_, other) => {
		const h = harness();
		const admit = (identity?: AccountIdentity) =>
			deploy(
				{ store: h.store, actorHost: createInMemoryActorHost(), registry },
				{ deploymentId, bindle: bindle("kv") },
				as("alice", identity),
			);
		await admit(here);
		await expect(admit(other)).rejects.toThrow(refused);
		expect(
			await holdDeployment(h.store, deploymentId, as("alice", other)),
		).toBe("denied");
		expect(
			await readAccessibleDeployment(h.store, deploymentId, as("alice", other)),
		).toEqual([]);
		expect(
			await claimDeployment(
				h.store,
				{ deploymentId, account: "acme" },
				as("alice", other),
			),
		).toEqual({ status: "denied" });
		await admit(here);
		expect(h.view()?.holderIdentity).toEqual(here);
	});

	it.each(others)("refuses an offer accepted from %s", async (_, other) => {
		const h = harness();
		await holdDeployment(h.store, deploymentId, as("alice", here));
		const claim = async (name: string, identity?: AccountIdentity) =>
			(
				await claimDeployment(
					h.store,
					{ deploymentId, account: "acme" },
					as(name, identity),
				)
			).status;
		expect(await claim("alice", here)).toBe("claimed");
		expect(await claim("acme", other)).toBe("denied");
		expect(await claim("acme", here)).toBe("accepted");
		expect(await claim("acme", other)).toBe("denied");
	});

	it("records the account that accepts an offer made without an identity", async () => {
		const h = harness();
		await holdDeployment(h.store, deploymentId, as("machine"));
		const claim = { deploymentId, account: "acme" };
		await claimDeployment(h.store, claim, as("machine"));
		const elsewhere = { ...here, tenant: "globex" };
		await claimDeployment(h.store, claim, as("acme", elsewhere));
		expect(h.view()?.holderIdentity).toEqual(elsewhere);
		expect(
			await readAccessibleDeployment(h.store, deploymentId, as("acme", here)),
		).toEqual([]);
	});

	it("adds the identity of a holder recorded without one", async () => {
		const h = harness();
		await holdDeployment(h.store, deploymentId, as("alice"));
		const other = { ...here, issuer: "https://other.example.com" };
		expect(await holdDeployment(h.store, deploymentId, as("alice", here))).toBe(
			"held",
		);
		expect(foldDeploymentOwnership(h.log).holderIdentity).toEqual(here);
		expect(await holdDeployment(h.store, deploymentId, as("alice", here))).toBe(
			"held",
		);
		expect(h.log).toHaveLength(2);
		expect(
			await holdDeployment(h.store, deploymentId, as("alice", other)),
		).toBe("denied");
	});

	it("moves a machine account's deployment to a signed-in account in one event", async () => {
		const h = harness();
		const machine = `${MACHINE_ACCOUNT_PREFIX}1000`;
		const local = { tenant: TENANT, actor: { ...user(""), id: machine } };
		const claim = async (
			account: string,
			scope: Parameters<typeof claimDeployment>[2],
		) =>
			(await claimDeployment(h.store, { deploymentId, account }, scope)).status;
		expect(await holdDeployment(h.store, deploymentId, local)).toBe("held");

		const agent: PrincipalRef = {
			kind: "agent",
			id: "agent:helper",
			delegatedBy: local.actor,
		};
		for (const actor of [local.actor, agent]) {
			const scope = { tenant: TENANT, actor, identity: here };
			expect(await holdDeployment(h.store, deploymentId, scope)).toBe("denied");
			expect(await claim("acme", scope)).toBe("denied");
			expect(
				await readAccessibleDeployment(h.store, deploymentId, scope),
			).toEqual([]);
		}
		expect(await claim("acme", as("acme", here))).toBe("denied");
		expect(await claim(machine, local)).toBe("invalid-account");
		expect(h.log).toHaveLength(1);

		expect(await claim("acme", local)).toBe("denied");
		const elsewhere = { ...here, tenant: "globex" };
		const takeOver = async (
			actor: PrincipalRef,
			identity: AccountIdentity,
			from = machine,
		) =>
			(
				await claimMachineDeployment(
					h.store,
					{ deploymentId, machine: { ...local.actor, id: from } },
					{ actor, identity },
				)
			).status;
		for (const [actor, identity, from] of [
			[user("acme"), elsewhere, `${MACHINE_ACCOUNT_PREFIX}1001`],
			[user("acme"), { ...elsewhere, issuer: "" }, machine],
			[user("anonymous"), elsewhere, machine],
			[
				{ ...user(""), id: `${ERASED_PRINCIPAL_PREFIX}digest` },
				elsewhere,
				machine,
			],
			[local.actor, elsewhere, machine],
			[agent, elsewhere, machine],
			[{ kind: "service", id: "service:acme" }, elsewhere, machine],
			[{ ...user("acme"), delegatedBy: user("bob") }, elsewhere, machine],
		] as const)
			expect(await takeOver(actor, identity, from)).toBe("denied");
		expect(h.log).toHaveLength(1);

		expect(await takeOver(user("acme"), elsewhere)).toBe("accepted");
		expect(h.log).toHaveLength(2);
		expect(h.log.map(({ tenant }) => tenant)).toEqual([TENANT, TENANT]);
		expect(h.view()?.holderIdentity).toEqual(elsewhere);
		expect(await takeOver(user("acme"), elsewhere)).toBe("already-owned");
		expect(await takeOver(user("acme"), here)).toBe("denied");
		expect(await takeOver(user("alice"), elsewhere)).toBe("denied");
		expect(await holdDeployment(h.store, deploymentId, local)).toBe("denied");
	});

	it("never takes a deployment from a signed-in account", async () => {
		const h = harness();
		await holdDeployment(h.store, deploymentId, as("alice"));
		expect(
			await claimMachineDeployment(
				h.store,
				{ deploymentId, machine: user("alice") },
				{ actor: user("acme"), identity: here },
			),
		).toEqual({ status: "denied" });
	});

	it("moves nothing when another claim of a machine account's deployment lands first", async () => {
		const h = harness();
		const machine = { ...user(""), id: `${MACHINE_ACCOUNT_PREFIX}1000` };
		await holdDeployment(h.store, deploymentId, {
			tenant: TENANT,
			actor: machine,
		});
		const takeOver = (name: string) =>
			claimMachineDeployment(
				h.store,
				{ deploymentId, machine },
				{ actor: user(name), identity: here },
			);
		const results = await Promise.allSettled([
			takeOver("acme"),
			takeOver("alice"),
		]);
		expect(results.map(({ status }) => status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(h.log).toHaveLength(2);
		expect(foldDeploymentOwnership(h.log).pendingClaimBy).toBeUndefined();
	});

	it("keeps an offer for its account after the holder is erased", async () => {
		const h = harness();
		await h.record(
			{ type: "deployment.Held", data: { deploymentId } },
			{ kind: "user", id: `${ERASED_PRINCIPAL_PREFIX}digest` },
		);
		await h.record(
			{
				type: "deployment.Claimed",
				data: { deploymentId, newOwner: user("acme") },
			},
			{ kind: "user", id: `${ERASED_PRINCIPAL_PREFIX}digest` },
		);
		expect(await h.claim("bob", "bob")).toBe("denied");
		expect(await h.claim("acme", "acme")).toBe("accepted");
	});

	it("refuses an identity without an issuer or tenant", async () => {
		const h = harness();
		const partial = { issuer: here.issuer } as AccountIdentity;
		expect(
			await holdDeployment(h.store, deploymentId, as("alice", partial)),
		).toBe("denied");
		await h.record(
			{ type: "deployment.Held", data: { deploymentId, identity: partial } },
			user("alice"),
		);
		expect(await h.visible("alice")).toBe(false);
		expect(await h.claim("alice", "acme")).toBe("denied");
	});

	it("keeps an anonymous deployment visible to the account that offered it", async () => {
		const h = harness();
		await h.admit("anonymous");
		expect(await h.claim("alice", "acme")).toBe("claimed");
		expect(await h.visible("alice")).toBe(true);
		expect(await h.visible("bob")).toBe(false);
		await h.claim("acme", "acme");
		expect(await h.visible("alice")).toBe(false);
	});
});

async function running(owner: string, identity?: AccountIdentity) {
	const { store: memory, log } = memoryStore();
	const refusing = new Set<string>();
	const onFailure: Array<() => Promise<void>> = [];
	const store: typeof memory = {
		...memory,
		append: async (stream, events, options) => {
			const appended = await memory.append(stream, events, options);
			if (events.some(({ type }) => type === "resource.Failed"))
				for (const react of onFailure) await react();
			return appended;
		},
	};
	const actorHost = createInMemoryActorHost();
	const live = new Set<string>();
	const deps = {
		store,
		actorHost,
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async ({ resourceId }) => {
					if (refusing.has(resourceId)) throw new Error("quota");
					return { summary: "one change", changes: 1 };
				},
				apply: async ({ resourceId }) => {
					live.add(resourceId);
					return {};
				},
				destroy: async ({ resourceId }) => {
					live.delete(resourceId);
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const context = (name: string, account?: AccountIdentity) => ({
		tenant: TENANT,
		actor: user(name),
		...(account && { identity: account }),
	});
	const planned = await deploy(
		{ store, actorHost, registry },
		{ deploymentId, bindle: bindle("kv", ["first", "sessions"]) },
		context(owner, identity),
	);
	if (planned.status !== "planned") throw new Error(planned.reason);
	const { plan } = planned;
	const up = (name: string, account?: AccountIdentity) =>
		runOrchestrator(deps, plan, deploymentId, {
			...context(name, account),
			noGoThresholdResources: new Set(["sessions"]),
		});
	const down = (
		name: string,
		account?: AccountIdentity,
		expectedSeq?: number,
	) =>
		runCompensation(
			deps,
			plan,
			deploymentId,
			{ resourceId: "sessions", reason: "teardown" },
			{
				...context(name, account),
				...(expectedSeq !== undefined && { expectedSeq }),
			},
		);
	return {
		log,
		live,
		refusing,
		onFailure,
		up,
		down,
		claim: (name: string, account: string) =>
			claimDeployment(store, { deploymentId, account }, context(name)),
	};
}

describe("running and stopping a deployment", () => {
	it("refuses a recorded teardown after the same owner redeploys the identical plan", async () => {
		const h = await running("alice");
		await h.up("alice");
		const plannedAt = h.log.length;
		expect((await h.down("alice", undefined, plannedAt)).status).toBe(
			"rolled-back",
		);
		await h.up("alice");
		const current = h.log.length;
		expect(await h.down("alice", undefined, plannedAt)).toMatchObject({
			status: "needs-human",
			destroyedOrder: [],
		});
		expect(h.log).toHaveLength(current);
		expect([...h.live]).toEqual(["first", "sessions"]);
	});

	it("is refused to other accounts before anything is recorded or destroyed", async () => {
		const h = await running("alice");
		await expect(h.up("bob")).rejects.toThrow(refused);
		expect(h.live.size).toBe(0);
		await h.up("alice");
		const recorded = h.log.length;
		await expect(h.up("bob")).rejects.toThrow(refused);
		await expect(h.down("bob")).rejects.toMatchObject({
			code: "gateway.unauthorized",
			message: refused,
		});
		expect(h.log).toHaveLength(recorded);
		expect([...h.live]).toEqual(["first", "sessions"]);
		await expect(h.down("alice")).resolves.toMatchObject({
			status: "rolled-back",
		});
		expect(h.live.size).toBe(0);
	});

	it("moves to the new owner when the claim is accepted", async () => {
		const h = await running("alice");
		await h.up("alice");
		await h.claim("alice", "acme");
		await expect(h.down("acme")).rejects.toThrow(refused);
		await h.claim("acme", "acme");
		await expect(h.up("alice")).rejects.toThrow(refused);
		await expect(h.down("alice")).rejects.toThrow(refused);
		expect([...h.live]).toEqual(["first", "sessions"]);
		await expect(h.down("acme")).resolves.toMatchObject({
			status: "rolled-back",
		});
	});

	it("rolls back a failed run whose deployment was accepted meanwhile", async () => {
		const h = await running("alice");
		await h.claim("alice", "acme");
		h.refusing.add("sessions");
		h.onFailure.push(async () => {
			expect([...h.live]).toEqual(["first"]);
			await h.claim("acme", "acme");
		});
		await expect(h.up("alice")).resolves.toMatchObject({
			status: "rolled-back",
		});
		expect(h.live.size).toBe(0);
		await expect(h.up("alice")).rejects.toThrow(refused);
	});

	it("tells accounts with the same name apart", async () => {
		const other = { ...here, issuer: "https://other.example.com" };
		const h = await running("alice", here);
		await h.up("alice", here);
		await expect(h.down("alice", other)).rejects.toThrow(refused);
		await expect(h.down("alice")).rejects.toThrow(refused);
		await expect(h.down("alice", here)).resolves.toMatchObject({
			status: "rolled-back",
		});
	});

	it("lets the tenant stop an anonymous deployment that nobody has claimed", async () => {
		const h = await running("anonymous");
		await h.up("anonymous");
		await expect(h.up("bob")).rejects.toThrow(refused);
		await expect(h.down("bob")).resolves.toMatchObject({
			status: "rolled-back",
		});
	});
});
