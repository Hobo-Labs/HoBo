import { parseManifest } from "@hobo/bindles";
import { afterEach, describe, expect, it } from "vitest";
import {
	createYardClient,
	type YardRuntime,
} from "../src/cloud/yard-client.js";
import { parseArgv } from "../src/shell/parse.js";
import {
	createFakeDelivery,
	fakeFreightManifestCodec,
} from "./cd-delivery-fakes.js";
import {
	hostingFixture,
	manifest,
	session,
} from "./support/hosting-fixture.js";

const dispose: (() => void)[] = [];
afterEach(() => {
	while (dispose.length) dispose.pop()?.();
});
function fixture() {
	const fx = hostingFixture();
	dispose.push(fx.close);
	return fx;
}

describe("production CLI budget execution", () => {
	it.each([
		"cloud",
		"cd",
	] as const)("supervises budgeted deployments under the %s authority", async (kind) => {
		const fx = fixture();
		const fake = createFakeDelivery({
			store: fx.runtime.store,
			registry: fx.runtime.registry,
			orchestrator: fx.runtime,
			tenant: session.tenant,
		});
		const deployment: YardRuntime["deployment"] =
			kind === "cloud"
				? { kind }
				: { kind, cd: fake.cd, freightManifest: fakeFreightManifestCodec };
		const options = { deploymentId: "one", session };
		const original = await createYardClient(fx.runtime).up(manifest, options);
		expect(original.status).toBe("waiting");
		const held = fx.ledger.lookup("hosting:tenant:one");
		expect(held).toMatchObject({ status: "held", reservedMicros: 10 });
		const { hostingExecution: supervisor, ...runtime } = fx.runtime;
		const refused = await createYardClient({ ...runtime, deployment }).up(
			manifest,
			options,
		);
		expect(refused).toMatchObject({
			status: "rejected",
			remediations: [{ code: "budget.authority-required" }],
		});
		if (!supervisor) throw new Error("fixture supervisor missing");
		const resumed = await createYardClient({
			...runtime,
			deployment,
			hostingExecution: supervisor,
		}).up(manifest, options);
		expect(resumed).toEqual(original);
		expect(fx.ledger.lookup("hosting:tenant:one")).toEqual(held);
		expect(fake.calls).toEqual([]);
		expect(fx.counts()).toEqual({
			directWrites: 0,
			reservations: 1,
			supervised: 2,
			teardowns: 0,
		});
	});
	it("refuses a production path with no supervisor before reserving or applying", async () => {
		const fx = fixture(),
			{ hostingExecution: _removed, ...runtime } = fx.runtime;
		expect(
			(
				await createYardClient(runtime).up(manifest, {
					deploymentId: "one",
					session,
				})
			).status,
		).toBe("rejected");
		expect(fx.counts().reservations).toBe(0);
		expect(fx.counts().directWrites).toBe(0);
	});
	it("plans against trusted evidence without consuming a reservation", async () => {
		const fx = fixture();
		expect(
			(
				await createYardClient(fx.runtime).planAuthoritatively(manifest, {
					deploymentId: "one",
					session,
				})
			).ok,
		).toBe(true);
		expect(fx.counts().reservations).toBe(0);
	});
	it("uses the authored shared objective when resolving authoritative planning evidence", async () => {
		const fx = fixture();
		const authority = fx.runtime.hostingBudgetAuthority;
		if (!authority?.resolve) throw new Error("missing hosting authority");
		const resolve = authority.resolve;
		const objectives: string[] = [];
		const budgetPolicy = {
			schemaVersion: "hobo.budget-policy/v1",
			tenantId: "tenant",
			budgetId: "hosting",
			periodId: "period",
			revision: "r1",
			workloads: ["hosting"],
			currency: "USD",
			limitMicros: 100,
			objective: "maximize-credits",
			enforcement: "conservative",
			periodKind: "manual",
			constraints: [],
		};
		const authored = parseManifest({
			...manifest.value,
			policy: { budgetPolicy },
		});
		const client = createYardClient({
			...fx.runtime,
			hostingBudgetAuthority: {
				...authority,
				resolve: async (request) => {
					objectives.push(request.objective);
					return { ...(await resolve(request)), budgetPolicy };
				},
			},
		});
		const result = await client.planAuthoritatively(authored, {
			deploymentId: "one",
			session,
		});
		expect(result.ok).toBe(true);
		expect(objectives).toEqual(["maximize-credits"]);
		expect(fx.counts().reservations).toBe(0);
	});
	it("honors a recorded hosting reservation when the Yard switches to CD without a configured budget", async () => {
		const fx = fixture(),
			client = createYardClient(fx.runtime);
		await client.up(manifest, { deploymentId: "one", session });
		const {
			hostingBudgetRequired: _required,
			defaultHostingBudgetId: _default,
			...runtime
		} = fx.runtime;
		const fake = createFakeDelivery({
			store: runtime.store,
			registry: runtime.registry,
			orchestrator: runtime,
			tenant: session.tenant,
		});
		const cdClient = createYardClient({
			...runtime,
			deployment: {
				kind: "cd",
				cd: fake.cd,
				freightManifest: fakeFreightManifestCodec,
			},
		});
		const options = { deploymentId: "one", session };
		expect(await cdClient.up(manifest, options)).toMatchObject({
			status: "rejected",
			reason: expect.stringContaining("budget ID"),
		});
		await cdClient.down(manifest, options);
		expect(fake.calls).toEqual([]);
		expect(fx.counts().teardowns).toBe(1);
		expect(fx.counts().directWrites).toBe(0);
	});
	it("parses budget identity only on hosting verbs and rejects a missing value", () => {
		expect(parseArgv(["up", "--budget", "hosting"]).flags.budgetId).toBe(
			"hosting",
		);
		expect(parseArgv(["plan", "--budget-id", "hosting"]).flags.budgetId).toBe(
			"hosting",
		);
		expect(() => parseArgv(["up", "--budget"])).toThrow();
		expect(() => parseArgv(["doctor", "--budget", "hosting"])).toThrow();
	});
});
