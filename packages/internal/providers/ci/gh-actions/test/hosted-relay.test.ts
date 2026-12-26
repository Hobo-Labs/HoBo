import { clone, create } from "@bufbuild/protobuf";
import {
	CiEventSchema,
	ConfigurationSchema,
	type Lease,
	LeaseSchema,
	MachineDiscovery,
	OfferSchema,
	RunnerMachineRequirementSchema,
	runnerTarget,
} from "@hobo/ci-core";
import { afterEach, expect, it, vi } from "vitest";
import { HostedRelay, type HostedRelayStore } from "../src/hosted-relay.js";
import {
	createHostedRelayRuntime,
	type HostedInboxStore,
} from "../src/hosted-runtime.js";
import type { WorkerStorageLease } from "../src/isolated-worker/storage-admission.js";
import { qualifyRunners } from "../src/runner-grants.js";
import {
	buildRunnerIntegration,
	RUNNER_INTEGRATION_PROVIDERS,
} from "../src/runner-integrations.js";
import { commonBudget } from "./fixtures/common-budget.js";
import { harness, job, NOW, queued, SECRET, signed } from "./fixtures.js";

const fixtures: ReturnType<typeof harness>[] = [];
function setup(
	runnerEvidence?: ConstructorParameters<
		typeof HostedRelay
	>[0]["runnerEvidence"],
	machineDiscovery?: MachineDiscovery,
) {
	const h = harness();
	fixtures.push(h);
	h.store.configure(h.configuration, 0, NOW);
	const revision = (expected?: number) => {
		if (
			expected !== undefined &&
			h.store.configuration()?.revision !== expected
		)
			throw new Error("configuration revision conflict");
	};
	const store: HostedRelayStore = {
		async configuration() {
			return h.store.configuration();
		},
		async policySnapshot() {
			const state = h.store.configuration();
			const policies = (state?.configuration?.accounts ?? []).flatMap(
				(account) => {
					const record = h.store.controlRecord(`ci-policy:${account.id}`);
					return record
						? [{ accountId: account.id, bodyJson: record.bodyJson }]
						: [];
				},
			);
			return { state, policies };
		},
		async get(id) {
			return h.store.get(id);
		},
		async all() {
			return h.store.all();
		},
		async activeLeases() {
			return h.store
				.all()
				.filter((lease) =>
					[
						"reserved",
						"dispatching",
						"dispatched",
						"claiming",
						"running",
						"uncertain",
					].includes(lease.state),
				);
		},
		async accountLeases(accountId) {
			return h.store.all().filter((lease) => lease.accountId === accountId);
		},
		async pendingJobs() {
			return h.store.pendingJobs();
		},
		async observe(job, at, expected) {
			revision(expected);
			h.store.observe(job, at);
		},
		async queue(job, at, expected) {
			revision(expected);
			h.store.queue(job, at);
		},
		async reserve(account, job, at, expected) {
			revision(expected);
			return h.store.reserve(account, job, at);
		},
		async transition(id, expected, update, event, at, expectedRevision) {
			revision(expectedRevision);
			return h.store.transition(id, expected, update, event, at);
		},
		async cancelAndRequeue(id, job, at) {
			h.store.cancelAndRequeue(id, job, at);
		},
		async abortIsolatedAndRequeue(id, job, at) {
			h.store.abortIsolatedAndRequeue(id, job, at);
		},
		async withdrawQueuedJob(job, at, expectedRevision) {
			revision(expectedRevision);
			return h.store.withdrawQueuedJob(job, at);
		},
		async settleObserved(id, host, minutes, at, unmet, complete, observed) {
			const current = h.store.get(id);
			if (
				!current ||
				current.state !== observed.state ||
				current.hostRunId !== observed.hostRunId ||
				current.runnerId !== observed.runnerId
			)
				return undefined;
			return h.store.settle(id, host, minutes, at, unmet, complete);
		},
	};
	const relay = new HostedRelay({
		runnerEvidence,
		machineDiscovery,
		config: h.configuration,
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		now: () => h.clock.now,
	});
	return { ...h, relay, asyncStore: store };
}
afterEach(() => {
	for (const h of fixtures.splice(0)) {
		h.store.close();
		expect(h.api.violations).toEqual([]);
	}
});
async function reserve(h: ReturnType<typeof harness>) {
	const request = signed(queued());
	const result = await h.relay.webhook(
		request.body,
		request.signature,
		"workflow_job",
	);
	const lease = h.store.all().find((entry) => entry.jobId === 1);
	if (!lease) throw new Error(`missing lease: ${result}`);
	h.api.leaseId = lease.id;
	h.api.host.display_title = `HoBo lease ${lease.id}`;
	return lease;
}

/** Runtime recovery consumes an already-admitted provider record. It cannot
 * convert a live lease to a different provider through the financial authority. */
function sandboxRecoveryStore(
	h: ReturnType<typeof setup>,
	original: Lease,
	state: string,
	event: string,
): HostedInboxStore {
	const lease = clone(LeaseSchema, original);
	lease.provider = "vercel";
	lease.sandboxName = `hobo-${lease.id}`;
	lease.state = state;
	const events = [
		create(CiEventSchema, { type: event, leaseId: lease.id, at: NOW }),
	];
	return {
		...h.asyncStore,
		async get(id) {
			return id === lease.id ? clone(LeaseSchema, lease) : undefined;
		},
		async all() {
			return [clone(LeaseSchema, lease)];
		},
		async activeLeases() {
			return [clone(LeaseSchema, lease)];
		},
		async transition(id, expected, update, type, at) {
			if (id !== lease.id || !expected.includes(lease.state)) return undefined;
			update(lease);
			events.push(create(CiEventSchema, { type, leaseId: id, at }));
			return clone(LeaseSchema, lease);
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return events.filter((item) => ids.includes(item.leaseId));
		},
		async claimWebhook() {
			return undefined;
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ackWebhook() {
			return true;
		},
		async failWebhook() {
			return "retry";
		},
	};
}

it.each([
	["hobo@jog", "jog", "jog-4vcpu"],
	["hobo@usejog/jog-4vcpu", "jog", "jog-4vcpu"],
	["hobo@blacksmith", "blacksmith", "blacksmith-4vcpu-ubuntu-2404"],
	["hobo@custom/forge-linux", "custom", "forge-linux"],
])(
	"reserves, dispatches, claims and settles %s without switching to a cheaper provider",
	async (label, provider, runsOn) => {
		const h = setup(
			provider === "jog"
				? async () => ({
						repositoryAccess: [
							{
								provider,
								label: runsOn,
								repository: "org/repo",
								ownerType: "user",
								visibility: "private",
								installed: true,
								enabled: true,
								repositorySelected: true,
								observedAt: NOW,
								previouslyPublic: false,
								creditsAvailable: true,
								sizeAvailable: true,
							},
						],
					})
				: undefined,
		);
		const account = h.configuration.accounts[0];
		const free = account?.offers[0];
		if (!account || !free) throw new Error("missing account");
		free.provider = "github";
		free.runsOn = "ubuntu-24.04";
		account.offers.push(
			create(OfferSchema, {
				...free,
				id: "selected",
				providerAccountId: "selected-account",
				provider,
				runsOn,
				freeMinutes: 0,
			}),
		);
		h.store.configure(h.configuration, 1, NOW);
		h.api.hostLabel = runsOn;
		h.api.jobLabel = label;
		const lease = await reserve(h);
		expect(lease).toMatchObject({
			state: "reserved",
			provider,
			runsOn,
			requestedLabel: label,
		});
		await h.relay.dispatchPending();
		expect(h.api.dispatches).toBe(1);
		await h.relay.claim(lease.id, "valid");
		await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow();
		expect(h.api.registrations).toBe(1);
		expect(h.store.get(lease.id)?.state).toBe("running");
		h.api.host.status = "completed";
		h.api.jobStatus = "completed";
		h.clock.now = "2026-10-26T12:02:00Z";
		await h.relay.reconcile(lease.id, 22);
		expect(h.store.get(lease.id)).toMatchObject({
			state: "completed",
			billedMinutes: 1,
		});
		expect(h.api.deletes).toBe(1);
	},
);

it("allows one concurrent claimant and requeues with the original provider pin after an idle host", async () => {
	const h = setup();
	h.api.jobLabel = "hobo@blacksmith";
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	const claims = await Promise.allSettled([
		h.relay.claim(lease.id, "valid"),
		h.relay.claim(lease.id, "valid"),
	]);
	expect(claims.map((result) => result.status).sort()).toEqual([
		"fulfilled",
		"rejected",
	]);
	expect(h.api.registrations).toBe(1);
	h.api.host.status = "completed";
	h.clock.now = "2026-10-26T12:02:00Z";
	await h.relay.reconcile(lease.id, 22);
	expect(h.store.pendingJobs()).toMatchObject([
		{ id: 1, labels: ["hobo@blacksmith"] },
	]);
	expect(h.api.deletes).toBe(1);
});

it.each(["completed", "in_progress"])(
	"does not claim a job that became %s before registration",
	async (status) => {
		const h = setup();
		h.api.jobLabel = "hobo@blacksmith";
		const lease = await reserve(h);
		await h.relay.dispatchPending();
		h.api.jobStatus = status;
		await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow();
		expect(h.api.registrations).toBe(0);
	},
);

it("refuses a changed routing label between dispatch and claim", async () => {
	const h = setup();
	h.api.jobLabel = "hobo@blacksmith";
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	h.api.jobLabel = "hobo";
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow();
	expect(h.api.registrations).toBe(0);
});

it.each([
	"hobo@custom",
	"hobo@jog/jog-3vcpu",
	"hobo@jog/blacksmith-4vcpu-ubuntu-2404",
	"hobo@unknown",
	"hobo@custom/self-hosted",
	"hobo@jog",
])("does not substitute an unrelated enabled host for %s", async (label) => {
	const h = setup();
	h.api.jobLabel = label;
	const request = signed(queued());
	await h.relay.webhook(request.body, request.signature, "workflow_job");
	await h.relay.dispatchPending();
	expect(h.store.all()).toHaveLength(0);
	expect(h.api.dispatches).toBe(0);
});

it("requeues a paid reservation for a partial free host under maximize-credits", async () => {
	const h = setup();
	const account = h.configuration.accounts[0];
	const paid = account?.offers[0];
	if (!account || !paid) throw new Error("missing offer");
	account.routingStrategy = "maximize-credits";
	paid.freeMinutes = 0;
	paid.priceMicrosPerMinute = 1;
	paid.observedAt = "2026-10-26T11:00:00Z";
	h.store.configure(h.configuration, 1, NOW);
	const original = await reserve(h);
	const free = clone(OfferSchema, paid);
	free.id = "partial-free";
	free.providerAccountId = "another-account";
	free.freeMinutes = 1;
	free.priceMicrosPerMinute = 1000;
	account.offers.push(free);
	h.store.configure(h.configuration, 2, NOW);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(original.id)?.state).toBe("cancelled");
	expect(h.store.pendingJobs()).toHaveLength(1);
	h.api.strictLeaseId = false;
	h.api.hostLabel = free.runsOn;
	await h.relay.dispatchPending();
	expect(h.store.all().find((entry) => entry.id !== original.id)).toMatchObject(
		{
			offerId: free.id,
			state: "dispatched",
		},
	);
});

it("reserves newly measured free minutes on the same unlaunched host", async () => {
	const h = setup();
	const offer = h.configuration.accounts[0]?.offers[0];
	if (!offer) throw new Error("missing offer");
	offer.freeMinutes = 0;
	offer.observedAt = "2026-10-26T11:00:00Z";
	h.store.configure(h.configuration, 1, NOW);
	const original = await reserve(h);
	offer.freeMinutes = 1;
	offer.observedAt = "2026-10-26T11:30:00Z";
	h.store.configure(h.configuration, 2, NOW);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(original.id)?.state).toBe("cancelled");
	h.api.strictLeaseId = false;
	await h.relay.dispatchPending();
	expect(h.store.all().find((entry) => entry.id !== original.id)).toMatchObject(
		{
			offerId: offer.id,
			reservedFreeMinutes: 1,
			state: "dispatched",
		},
	);
	const replacement = h.store.all().find((entry) => entry.id !== original.id);
	offer.freeMinutes = 2;
	offer.observedAt = "2026-10-26T11:45:00Z";
	h.store.configure(h.configuration, 3, NOW);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(1);
	expect(h.store.get(replacement?.id ?? "")?.state).toBe("dispatched");
});

function setIsolatedOnly(h: ReturnType<typeof setup>, duringLease = false) {
	const connection = h.configuration.connections[0];
	if (!connection) throw new Error("fixture connection");
	connection.isolatedOnly = true;
	connection.acceptAllMatchingRepositoryJobs = true;
	connection.publicRepositoryAcknowledged = true;
	connection.allowedEvents = [];
	connection.allowedRefs = [];
	connection.bridgeWorkflow = "";
	connection.bridgeRef = "";
	connection.bridgeSha = "";
	connection.dispatcherActorId = 0;
	if (duringLease) {
		// Exercise a concurrent authority change defensively even though the
		// current store prevents changing bindings while leases are active.
		const state = h.store.configuration();
		if (!state) throw new Error("fixture configuration");
		h.asyncStore.policySnapshot = async () => ({
			state: { ...state, configuration: h.configuration },
			policies: [],
		});
	} else h.store.configure(h.configuration, 1, NOW);
}

it("requires isolated execution for private push jobs on isolated-only connections", async () => {
	const h = setup();
	setIsolatedOnly(h);
	h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("waiting-for-budget-or-capacity");
	expect(h.store.pendingJobs()).toMatchObject([{ isolatedRequired: true }]);
	await h.relay.dispatchPending();
	expect(h.store.all()).toEqual([]);
	expect(h.api.dispatches).toBe(0);
});

it("fails closed without an isolated host for an isolated-only connection", async () => {
	const h = setup();
	setIsolatedOnly(h);
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("ignored");
	expect(h.store.pendingJobs()).toEqual([]);
});

it("rechecks isolation for demand queued before the connection changed", async () => {
	const h = setup();
	h.store.queue(job(), NOW);
	setIsolatedOnly(h);
	h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	await h.relay.dispatchPending();
	expect(h.store.all()).toEqual([]);
	expect(h.api.dispatches).toBe(0);
});

it("reads active leases immediately before storage admission", async () => {
	const h = setup();
	h.store.queue(job(), NOW);
	setIsolatedOnly(h);
	h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	const activeLeases = h.asyncStore.activeLeases.bind(h.asyncStore);
	let reads = 0;
	h.asyncStore.activeLeases = async () => {
		reads++;
		const leases = await activeLeases();
		if (reads !== 2) return leases;
		return [
			...leases,
			create(LeaseSchema, {
				id: "fresh-lease",
				sandboxName: "hobo-fresh-lease",
				jobId: 99,
				state: "dispatching",
			}),
		];
	};
	const admissions: (readonly WorkerStorageLease[])[] = [];
	h.relay.options.storageAdmission = {
		admit: async (leases) => {
			admissions.push(leases);
			return true;
		},
		release() {},
		bindGrant() {},
		reap: async () => undefined,
		maintain: async () => undefined,
	};

	await h.relay.dispatchPending();

	expect(admissions).toEqual([
		[
			{
				id: "fresh-lease",
				sandboxName: "hobo-fresh-lease",
				jobId: "99",
			},
		],
	]);
});

it("cancels and requeues a bridge reservation after isolation becomes required", async () => {
	const h = setup();
	const lease = await reserve(h);
	setIsolatedOnly(h, true);
	h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	await h.relay.dispatchPending();
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
	expect(h.store.pendingJobs()).toMatchObject([{ isolatedRequired: true }]);
	expect(h.api.dispatches).toBe(0);
});

it("releases inode grants when a reserved lease is cancelled", async () => {
	const h = setup();
	const release = vi.fn();
	h.relay.options.storageAdmission = {
		admit: async () => true,
		release,
		bindGrant: vi.fn(),
		reap: async () => undefined,
		maintain: async () => undefined,
	};
	const lease = await reserve(h);
	h.api.jobStatus = "completed";
	await h.relay.dispatchPending();
	expect(release).toHaveBeenCalledWith(lease.id);
	expect(release).toHaveBeenCalledWith(String(lease.jobId));
});

it("does not claim an already dispatched bridge after isolation becomes required", async () => {
	const h = setup();
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(1);
	setIsolatedOnly(h, true);
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow(
		"workflow bridge disabled for isolated connection",
	);
	expect(h.api.registrations).toBe(0);
});

it("admits a fork PR under universal isolated consent even when GitHub omits its PR list", async () => {
	const h = setup();
	setIsolatedOnly(h);
	h.api.original.event = "pull_request";
	h.api.original.repository.private = false;
	h.api.original.head_repository.id = 999;
	h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("waiting-for-budget-or-capacity");
	expect(h.store.pendingJobs()).toMatchObject([{ isolatedRequired: true }]);
});

it.each(["schedule", "release", "pull_request_target", "workflow_call"])(
	"admits any %s event without branch restrictions under universal consent",
	async (event) => {
		const h = setup();
		setIsolatedOnly(h);
		h.api.original.event = event;
		h.api.original.head_branch = "untrusted";
		h.api.original.head_repository.id = 999;
		h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
		const request = signed(queued());
		expect(
			await h.relay.webhook(request.body, request.signature, "workflow_job"),
		).toBe("waiting-for-budget-or-capacity");
		expect(h.store.pendingJobs()).toMatchObject([{ isolatedRequired: true }]);
	},
);

it.each([
	"no universal consent",
	"no public acknowledgement",
	"restricted event",
	"restricted branch",
	"selective PR flag",
])("does not admit an invalid isolated policy with %s", async (caseName) => {
	const h = setup();
	setIsolatedOnly(h);
	const connection = h.configuration.connections[0];
	if (!connection) throw new Error("fixture connection");
	if (caseName === "no universal consent")
		connection.acceptAllMatchingRepositoryJobs = false;
	if (caseName === "no public acknowledgement")
		connection.publicRepositoryAcknowledged = false;
	if (caseName === "restricted event") connection.allowedEvents = ["push"];
	if (caseName === "restricted branch")
		connection.allowedRefs = ["refs/heads/main"];
	if (caseName === "selective PR flag") connection.allowAllPullRequests = true;
	const state = h.store.configuration();
	if (!state) throw new Error("fixture configuration");
	h.asyncStore.policySnapshot = async () => ({
		state: { ...state, configuration: h.configuration },
		policies: [],
	});
	h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("ignored");
	expect(h.store.pendingJobs()).toEqual([]);
});

it.each([
	"no-opt-in",
	"no-host",
	"no-event",
	"no-public-ack",
	"wrong-repository",
])("denies an all-PR grant without %s", async (missing) => {
	const h = setup();
	const connection = h.configuration.connections[0];
	if (!connection) throw new Error("fixture connection");
	connection.allowedEvents =
		missing === "no-event" ? ["push"] : ["pull_request"];
	connection.allowAllPullRequests = missing !== "no-opt-in";
	connection.publicRepositoryAcknowledged = missing !== "no-public-ack";
	h.store.configure(h.configuration, 1, NOW);
	h.api.original.event = "pull_request";
	h.api.original.repository.private = false;
	if (missing === "wrong-repository") h.api.original.repository.id = 999;
	if (missing !== "no-host")
		h.relay.options.isolatedHost = { async launch() {}, async reconcile() {} };
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("ignored");
	expect(h.store.pendingJobs()).toEqual([]);
});

it.each(["dispatching", "dispatched", "claiming", "running"] as const)(
	"force-stops %s sandbox leases through a recovery-only host",
	async (state) => {
		const h = setup();
		const lease = await reserve(h);
		const store = sandboxRecoveryStore(h, lease, state, "ci.SandboxCreated");
		const calls: Array<{ id: string; forceStop?: boolean }> = [];
		const runtime = createHostedRelayRuntime({
			store,
			github: h.api,
			identity: h.relay.options.identity,
			webhookSecret: SECRET,
			control: async () => undefined,
			now: () => NOW,
			isolatedRecoveryHost: {
				async reconcile(id, forceStop) {
					calls.push({ id, forceStop });
				},
			},
		});
		await runtime.tick();
		expect(calls).toEqual([{ id: lease.id, forceStop: true }]);
	},
);

it("does not accelerate recovery of an in-flight workflow bridge", async () => {
	const h = setup();
	const lease = await reserve(h);
	h.store.transition(
		lease.id,
		["reserved"],
		(entry) => {
			entry.state = "dispatching";
		},
		"ci.DispatchRequested",
		NOW,
	);
	const store: HostedInboxStore = {
		...h.asyncStore,
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return h.store.events().filter((event) => ids.includes(event.leaseId));
		},
		async claimWebhook() {
			return undefined;
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ackWebhook() {
			return true;
		},
		async failWebhook() {
			return "retry";
		},
	};
	const calls: string[] = [];
	const request = h.api.request.bind(h.api);
	h.api.request = async (installation, path, method, body) => {
		calls.push(path);
		return request(installation, path, method, body);
	};
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => NOW,
		isolatedRecoveryHost: {
			async reconcile() {
				throw new Error("unexpected sandbox recovery");
			},
		},
	});
	await runtime.tick();
	expect(calls).toEqual([]);
	expect(h.store.get(lease.id)?.state).toBe("dispatching");
});

it.each([
	["dispatching", "ci.DispatchRequested"],
	["dispatched", "ci.SandboxCreated"],
	["claiming", "ci.RunnerClaimed"],
])(
	"recovers abandoned sandbox %s only after the function deadline",
	async (state, event) => {
		const h = setup();
		const lease = await reserve(h);
		const store = sandboxRecoveryStore(h, lease, state, event);
		let now = new Date(Date.parse(NOW) + 800_000).toISOString();
		const reconciliations: Array<{ id: string; forceStop?: boolean }> = [];
		const runtime = createHostedRelayRuntime({
			store,
			github: h.api,
			identity: h.relay.options.identity,
			webhookSecret: SECRET,
			control: async () => undefined,
			now: () => now,
			isolatedHost: {
				async launch() {},
				async reconcile(id, forceStop) {
					reconciliations.push({ id, forceStop });
				},
			},
		});
		await runtime.tick();
		expect((await store.get(lease.id))?.state).toBe(state);
		expect(reconciliations.some((item) => item.forceStop)).toBe(false);
		now = new Date(Date.parse(NOW) + 1_021_000).toISOString();
		await runtime.tick();
		expect((await store.get(lease.id))?.state).toBe("uncertain");
		expect(reconciliations.at(-1)).toEqual({ id: lease.id, forceStop: true });
	},
);
it("attributes delayed job completion to the job's own attempt after a rerun starts", async () => {
	const h = setup();
	h.api.original.run_attempt = 2;
	h.api.jobStatus = "completed";
	const seen: number[] = [];
	const observe = h.asyncStore.observe.bind(h.asyncStore);
	h.asyncStore.observe = async (job, at, revision) => {
		seen.push(job.runAttempt);
		await observe(job, at, revision);
	};
	const webhook = queued();
	const body = Buffer.from(
		JSON.stringify({
			...webhook,
			action: "completed",
			workflow_job: { ...webhook.workflow_job, run_attempt: undefined },
		}),
	);
	expect(await h.relay.processWebhook(body, "workflow_job")).toBe("ignored");
	expect(seen).toEqual([1]);
});
it("records the fresh completed job when a queued webhook arrives late", async () => {
	const h = setup();
	h.api.jobStatus = "completed";
	const seen: string[] = [];
	const observe = h.asyncStore.observe.bind(h.asyncStore);
	h.asyncStore.observe = async (job, at, revision) => {
		seen.push(job.action);
		await observe(job, at, revision);
	};
	expect(
		await h.relay.processWebhook(
			Buffer.from(JSON.stringify(queued())),
			"workflow_job",
		),
	).toBe("ignored");
	expect(seen).toEqual(["completed"]);
	expect(h.store.all()).toHaveLength(0);
	// A terminal observation fences a subsequent stale queue attempt.
	h.store.queue(job(), NOW);
	expect(h.store.pendingJobs()).toHaveLength(0);
});
it("does not record a terminal event from a stale webhook while GitHub reports waiting", async () => {
	const h = setup();
	h.api.jobStatus = "waiting";
	const seen: string[] = [];
	const observe = h.asyncStore.observe.bind(h.asyncStore);
	h.asyncStore.observe = async (entry, at, revision) => {
		seen.push(entry.action);
		await observe(entry, at, revision);
	};
	const completed = { ...queued(), action: "completed" };
	expect(
		await h.relay.processWebhook(
			Buffer.from(JSON.stringify(completed)),
			"workflow_job",
		),
	).toBe("ignored");
	expect(seen).toEqual([]);
	// The skipped stale event must not install a terminal tombstone.
	h.store.queue(job(), NOW);
	expect(h.store.pendingJobs()).toHaveLength(1);
});
it("records an in-progress observation when an older completed webhook arrives", async () => {
	const h = setup();
	h.api.jobStatus = "in_progress";
	const seen: string[] = [];
	const observe = h.asyncStore.observe.bind(h.asyncStore);
	h.asyncStore.observe = async (entry, at, revision) => {
		seen.push(entry.action);
		await observe(entry, at, revision);
	};
	const completed = { ...queued(), action: "completed" };
	expect(
		await h.relay.processWebhook(
			Buffer.from(JSON.stringify(completed)),
			"workflow_job",
		),
	).toBe("ignored");
	expect(seen).toEqual(["in_progress"]);
	h.store.queue(job(), NOW);
	expect(h.store.pendingJobs()).toHaveLength(1);
});
it("retains a delivery for retry when GitHub omits the job attempt", async () => {
	const h = setup();
	const request = h.api.request.bind(h.api);
	h.api.request = async (installation, path, method, body) => {
		if (path === "/repos/org/repo/actions/jobs/1")
			return Response.json({
				id: 1,
				run_id: 11,
				status: "queued",
				labels: ["hobo"],
			});
		return request(installation, path, method, body);
	};
	await expect(
		h.relay.processWebhook(
			Buffer.from(JSON.stringify(queued())),
			"workflow_job",
		),
	).rejects.toThrow();
	expect(h.store.all()).toHaveLength(0);
});
it("does not dispatch an old reservation after a newer workflow attempt starts", async () => {
	const h = setup();
	const lease = await reserve(h);
	h.api.original.run_attempt = 2;
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
});
it("denies workflow bridge admission when unisolated execution is gated", async () => {
	const h = setup();
	h.relay.options.denyUnisolated = true;
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("ignored");
	expect(h.store.all()).toHaveLength(0);
});
it("cancels an existing bridge reservation without dispatch when execution is gated", async () => {
	const h = setup();
	const lease = await reserve(h);
	h.relay.options.denyUnisolated = true;
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
});
it("refuses an already-dispatched bridge claim before JIT registration when execution is gated", async () => {
	const h = setup();
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(1);
	h.relay.options.denyUnisolated = true;
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow(
		"original workflow authority revoked",
	);
	expect(h.api.registrations).toBe(0);
});
it("rejects a RunsOn host label bound to a different run before registration", async () => {
	const h = harness();
	fixtures.push(h);
	const offer = h.configuration.accounts[0]?.offers[0];
	if (!offer) throw new Error("missing offer");
	offer.provider = "runs-on";
	offer.runsOn = "runs-on-2cpu-linux-x64";
	h.api.dispatchLabel = "runs-on={0}/runner=2cpu-linux-x64";
	h.api.hostLabel = "runs-on=23/runner=2cpu-linux-x64";
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow(
		"unexpected provider host",
	);
	expect(h.api.registrations).toBe(0);
});

it.each(RUNNER_INTEGRATION_PROVIDERS)(
	"dispatches a %s offer, claims its host and settles its lease",
	async (provider) => {
		const h =
			provider === "jog"
				? setup(async () => ({
						repositoryAccess: [
							{
								provider: "jog",
								label: "jog",
								repository: "org/repo",
								visibility: "private",
								ownerType: "organization",
								observedAt: NOW,
								installed: true,
								enabled: true,
								repositorySelected: true,
								creditsAvailable: true,
								previouslyPublic: false,
								waitlisted: false,
								sizeAvailable: true,
								runnerGroup: { repositories: "all", workflows: "all" },
							},
						],
					}))
				: harness();
		if (provider !== "jog") fixtures.push(h);
		const offer = h.configuration.accounts[0]?.offers[0];
		const label = buildRunnerIntegration(provider).runsOn[0];
		if (!offer || !label) throw new Error("missing fixture");
		offer.id = provider;
		offer.provider = provider;
		offer.providerAccountId = `account-${provider}`;
		offer.runsOn = label;
		h.api.hostLabel = label;
		if (provider === "runs-on") {
			h.api.dispatchLabel = "runs-on={0}/runner=2cpu-linux-x64";
			h.api.hostLabel = "runs-on=22/runner=2cpu-linux-x64";
		}
		if (provider === "jog") h.store.configure(h.configuration, 1, NOW);
		const lease = await reserve(h);
		expect(lease.provider).toBe(provider);
		await h.relay.dispatchPending();
		expect(h.api.dispatches).toBe(1);
		expect(h.store.get(lease.id)?.state).toBe("dispatched");
		expect(await h.relay.claim(lease.id, "valid")).toMatchObject({
			encodedJitConfig: "c2VjcmV0",
		});
		h.api.host.status = "completed";
		h.clock.now = h.api.host.updated_at;
		h.api.jobStatus = "completed";
		await h.relay.reconcile(lease.id, 22);
		expect(h.store.get(lease.id)).toMatchObject({
			state: "completed",
			runnerId: 42,
			billedMinutes: 1,
		});
		expect(h.api.registrations).toBe(1);
		expect(h.api.deletes).toBe(1);
	},
);

it("runs a durable async reservation through provider dispatch, JIT and settlement", async () => {
	const h = setup();
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(1);
	expect(h.store.get(lease.id)?.state).toBe("dispatched");
	expect(await h.relay.claim(lease.id, "valid")).toMatchObject({
		encodedJitConfig: "c2VjcmV0",
	});
	h.api.host.status = "completed";
	h.clock.now = h.api.host.updated_at;
	h.api.jobStatus = "completed";
	h.clock.now = h.api.host.updated_at;
	await h.relay.reconcile(lease.id, 22);
	expect(h.store.get(lease.id)).toMatchObject({
		state: "completed",
		runnerId: 42,
		billedMinutes: 1,
	});
	expect(h.api.registrations).toBe(1);
	expect(h.api.deletes).toBe(1);
});
it("registers a bridge runner under the trunk label its job asks for", async () => {
	const h = setup();
	h.api.jobLabel = "hobo-trunk";
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	expect(await h.relay.claim(lease.id, "valid")).toMatchObject({
		encodedJitConfig: "c2VjcmV0",
	});
	expect(h.api.registrations).toBe(1);
	expect(h.api.violations).toEqual([]);
});
it("refuses a bridge claim once its job asks for a label no hobo runner serves", async () => {
	const h = setup();
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	h.api.jobLabel = "ubuntu-latest";
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow(
		"original job no longer asks for a hobo runner",
	);
	expect(h.api.registrations).toBe(0);
});
it("preserves ambiguous dispatch reservations and never repeats the provider request", async () => {
	const h = setup();
	const lease = await reserve(h);
	h.api.uncertain = true;
	await h.relay.dispatchPending();
	await h.relay.dispatchPending();
	expect(h.store.get(lease.id)?.state).toBe("uncertain");
	expect(h.api.dispatches).toBe(1);
});
it("never settles when a concurrent JIT claim starts during host verification", async () => {
	const h = setup();
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	h.api.host.status = "completed";
	h.clock.now = h.api.host.updated_at;
	const request = h.api.request.bind(h.api);
	h.api.request = async (installation, path, method, body) => {
		const result = await request(installation, path, method, body);
		if (path === "/repos/org/repo/actions/jobs/1") {
			h.store.transition(
				lease.id,
				["dispatched"],
				(entry) => {
					entry.state = "claiming";
					entry.hostRunId = 22;
				},
				"ci.RunnerClaimed",
				NOW,
			);
		}
		return result;
	};
	await h.relay.reconcile(lease.id, 22);
	expect(h.store.get(lease.id)).toMatchObject({
		state: "claiming",
		hostRunId: 22,
	});
});
it("retains an uncertain registration when its runner ID is unknown", async () => {
	const h = setup();
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	h.store.transition(
		lease.id,
		["dispatched"],
		(entry) => {
			entry.state = "uncertain";
			entry.hostRunId = 22;
		},
		"ci.LeaseUncertain",
		NOW,
	);
	await expect(h.relay.reconcile(lease.id, 22)).rejects.toThrow(
		"runner registration outcome is unresolved",
	);
	expect(h.store.get(lease.id)?.state).toBe("uncertain");
});
function desiredPolicy(enabled: boolean, blockedByThreshold = false) {
	return JSON.stringify({
		accountId: "account-a",
		tenantId: "tenant-a",
		pool: { label: "hobo", os: "linux", architecture: "x64" },
		budget: {
			scope: "ci-account",
			currency: "USD",
			limitMicros: 1000000,
			period: "manual",
			timeZone: "UTC",
		},
		routing: {
			strategy: "min-cost",
			noEligibleProvider: "queue",
			unknownAllocation: "zero",
		},
		providers: [
			{
				id: "blacksmith-a",
				kind: "blacksmith",
				connectionRef: "owned-blacksmith-account",
				runsOn: "blacksmith-2vcpu-ubuntu-2404",
				enabled,
			},
		],
		budgetPolicy: blockedByThreshold ? commonBudget() : undefined,
		thresholds: blockedByThreshold ? [{ fraction: 0.8, allow: [] }] : [],
	});
}
it("honors a disabled SDK provider before reserving or dispatching", async () => {
	const h = setup();
	h.store.putControlRecord(
		"ci-policy:account-a",
		"account-a",
		desiredPolicy(false),
		NOW,
	);
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("waiting-for-budget-or-capacity");
	await h.relay.dispatchPending();
	expect(h.store.all()).toHaveLength(0);
	expect(h.api.dispatches).toBe(0);
});
it("applies an active budget threshold again after a lease is reserved", async () => {
	const h = setup();
	const lease = await reserve(h);
	const next = clone(ConfigurationSchema, h.configuration);
	const account = next.accounts[0];
	if (!account) throw new Error("fixture");
	const key =
		'broker:v2:["tenant-a","shared-budget","period-a","revision-a"]:0.8';
	account.routingSignalCrossed[key] = true;
	account.routingSignalCycles[key] = 2;
	h.store.putControlRecord(
		"ci-policy:account-a",
		"account-a",
		desiredPolicy(true, true),
		NOW,
	);
	h.store.configure(next, 1, NOW);
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
});
it("rejects a stale policy revision before dispatch when trust changes during a store await", async () => {
	const h = setup();
	const initial = h.configuration.connections[0];
	if (!initial) throw new Error("fixture");
	initial.allowedRefs.push("refs/heads/other");
	h.store.configure(h.configuration, 1, NOW);
	const lease = await reserve(h);
	let changed = false;
	const active = h.asyncStore.activeLeases.bind(h.asyncStore);
	h.asyncStore.activeLeases = async () => {
		const values = await active();
		if (!changed) {
			changed = true;
			const next = clone(ConfigurationSchema, h.configuration);
			const connection = next.connections[0];
			if (!connection) throw new Error("fixture");
			connection.allowedRefs = ["refs/heads/other"];
			h.store.configure(next, 2, NOW);
		}
		return values;
	};
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
});
it("fences dispatch when policy changes after preflight and before transactional transition", async () => {
	const h = setup();
	const initial = h.configuration.connections[0];
	if (!initial) throw new Error("fixture");
	initial.allowedRefs.push("refs/heads/other");
	h.store.configure(h.configuration, 1, NOW);
	const lease = await reserve(h);
	const transition = h.asyncStore.transition.bind(h.asyncStore);
	h.asyncStore.transition = async (
		id,
		expected,
		update,
		event,
		at,
		expectedRevision,
	) => {
		if (event === "ci.DispatchRequested") {
			const next = clone(ConfigurationSchema, h.configuration);
			const connection = next.connections[0];
			if (!connection) throw new Error("fixture");
			connection.allowedRefs = ["refs/heads/other"];
			h.store.configure(next, 2, NOW);
		}
		return transition(id, expected, update, event, at, expectedRevision);
	};
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(lease.id)?.state).toBe("reserved");
	await h.relay.dispatchPending();
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
});

it("durably records signed delivery before a bounded worker launches a host", async () => {
	const h = setup();
	let accepted = false;
	let pending = false;
	let acknowledged = false;
	let ignored = false;
	let stored = new Uint8Array();
	const store: HostedInboxStore = {
		...h.asyncStore,
		async acceptIgnoredWebhook(input) {
			expect(input.deliveryId).toBe("ignored-delivery");
			ignored = true;
			return { duplicate: false };
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return h.store.events().filter((event) => ids.includes(event.leaseId));
		},
		async acceptWebhook(input) {
			if (accepted) return { duplicate: true };
			accepted = true;
			pending = true;
			stored = input.rawBody;
			return { duplicate: false };
		},
		async claimWebhook() {
			if (!pending) return undefined;
			pending = false;
			return {
				deliveryId: "delivery",
				event: "workflow_job",
				rawBody: stored,
				token: "owned",
			};
		},
		async ackWebhook(id, token) {
			expect(id).toBe("delivery");
			expect(token).toBe("owned");
			acknowledged = true;
			return true;
		},
		async failWebhook() {
			pending = true;
			return "retry";
		},
	};
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => NOW,
	});
	const payload = signed(queued());
	const input = {
		deliveryId: "delivery",
		event: "workflow_job" as const,
		rawBody: payload.body,
		receivedAt: NOW,
	};
	expect(await runtime.ready()).toBe(true);
	expect(
		await runtime.ingestWebhook({
			...input,
			deliveryId: "ignored-delivery",
			rawBody: Buffer.from(
				JSON.stringify({
					installation: { id: 999 },
					repository: { id: 999, full_name: "unknown/repo" },
				}),
			),
		}),
	).toBe("ignored");
	expect(ignored).toBe(true);
	expect(accepted).toBe(false);
	expect(await runtime.ingestWebhook(input)).toBe("accepted");
	expect(await runtime.ingestWebhook(input)).toBe("requeued");
	expect(h.api.dispatches).toBe(0);
	h.api.strictLeaseId = false;
	await runtime.tick();
	expect(acknowledged).toBe(true);
	expect(h.api.dispatches).toBe(1);
	const lease = h.store.all()[0];
	if (!lease) throw new Error("missing lease");
	h.api.host.display_title = `HoBo lease ${lease.id}`;
	expect((await runtime.claim(lease.id, "valid")).status).toBe(200);
});

it("never acknowledges an inbox delivery if policy verification fails", async () => {
	const h = setup();
	let acked = false;
	let released = false;
	let claimed = false;
	const payload = signed(queued());
	const store: HostedInboxStore = {
		...h.asyncStore,
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return h.store.events().filter((event) => ids.includes(event.leaseId));
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async claimWebhook() {
			if (claimed) return undefined;
			claimed = true;
			return {
				deliveryId: "delivery",
				event: "workflow_job",
				rawBody: payload.body,
				token: "owned",
			};
		},
		async ackWebhook() {
			acked = true;
			return true;
		},
		async failWebhook() {
			released = true;
			return "retry";
		},
	};
	h.api.request = async () => {
		throw new Error("provider temporarily unavailable");
	};
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => NOW,
	});
	await runtime.tick();
	expect(acked).toBe(false);
	expect(released).toBe(true);
	expect(h.store.all()).toEqual([]);
});

it("ignores unsupported GitHub workflow job actions instead of poisoning the inbox", async () => {
	const h = setup();
	const payload = { ...queued(), action: "waiting" };
	const result = await h.relay.processWebhook(
		Buffer.from(JSON.stringify(payload)),
		"workflow_job",
	);
	expect(result).toBe("ignored");
	expect(h.store.all()).toEqual([]);
});

it("drains only the requested bounded number of durable deliveries", async () => {
	const h = setup();
	const remaining = ["1", "2", "3"];
	const acknowledged: string[] = [];
	const store: HostedInboxStore = {
		...h.asyncStore,
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return h.store.events().filter((event) => ids.includes(event.leaseId));
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async claimWebhook() {
			const deliveryId = remaining.shift();
			if (!deliveryId) return undefined;
			return {
				deliveryId,
				event: "workflow_run",
				rawBody: Buffer.from(
					JSON.stringify({
						action: "completed",
						installation: { id: 10 },
						repository: { id: 101, full_name: "org/repo" },
						workflow_run: { id: 22, display_title: "unrelated" },
					}),
				),
				token: deliveryId,
			};
		},
		async ackWebhook(id, token) {
			expect(id).toBe(token);
			acknowledged.push(id);
			return true;
		},
		async failWebhook() {
			throw new Error("unexpected release");
		},
	};
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => NOW,
	});
	await runtime.tick({ maxDeliveries: 2 });
	expect(acknowledged).toEqual(["1", "2"]);
	expect(remaining).toEqual(["3"]);
	await runtime.tick({ maxDeliveries: 2 });
	expect(acknowledged).toEqual(["1", "2", "3"]);
	await expect(runtime.tick({ maxDeliveries: 51 })).rejects.toThrow(
		"invalid delivery batch size",
	);
});

it("recovers stale in-flight dispatch intent as uncertain without launching twice", async () => {
	const h = setup();
	const lease = await reserve(h);
	h.store.transition(
		lease.id,
		["reserved"],
		(entry) => {
			entry.state = "dispatching";
		},
		"ci.DispatchRequested",
		NOW,
	);
	const store: HostedInboxStore = {
		...h.asyncStore,
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return h.store.events().filter((event) => ids.includes(event.leaseId));
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async claimWebhook() {
			return undefined;
		},
		async ackWebhook() {
			return true;
		},
		async failWebhook() {
			return "retry";
		},
	};
	h.api.host.display_title = "not the lease";
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => "2026-10-26T12:03:00Z",
	});
	await runtime.tick();
	expect(h.store.get(lease.id)?.state).toBe("uncertain");
	expect(h.api.dispatches).toBe(0);
});

it("never admits an acknowledged public repository to the workflow bridge", async () => {
	const h = setup();
	const connection = h.configuration.connections[0];
	if (!connection) throw new Error("fixture connection");
	connection.publicRepositoryAcknowledged = true;
	h.store.configure(h.configuration, 1, NOW);
	h.api.original.repository.private = false;
	const request = signed(queued());
	expect(
		await h.relay.webhook(request.body, request.signature, "workflow_job"),
	).toBe("ignored");
	await h.relay.dispatchPending();
	expect(h.store.all()).toEqual([]);
	expect(h.api.dispatches).toBe(0);
	expect(h.api.registrations).toBe(0);
});

it("does not dispatch a reserved host after its acknowledged repository becomes public", async () => {
	const h = setup();
	const connection = h.configuration.connections[0];
	if (!connection) throw new Error("fixture connection");
	connection.publicRepositoryAcknowledged = true;
	h.store.configure(h.configuration, 1, NOW);
	const lease = await reserve(h);
	h.api.original.repository.private = false;
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(0);
	expect(h.store.get(lease.id)?.state).toBe("cancelled");
});

it("refuses runner registration if its acknowledged repository becomes public after dispatch", async () => {
	const h = setup();
	const connection = h.configuration.connections[0];
	if (!connection) throw new Error("fixture connection");
	connection.publicRepositoryAcknowledged = true;
	h.store.configure(h.configuration, 1, NOW);
	const lease = await reserve(h);
	await h.relay.dispatchPending();
	h.api.original.repository.private = false;
	h.api.host.repository.private = false;
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow(
		/authority revoked/,
	);
	expect(h.api.registrations).toBe(0);
});

it("backs off a failed delivery and still processes subsequent accounts", async () => {
	const h = setup();
	const remaining = ["poison", "valid"];
	const failed: string[] = [];
	const acknowledged: string[] = [];
	const store: HostedInboxStore = {
		...h.asyncStore,
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents(ids) {
			return h.store.events().filter((event) => ids.includes(event.leaseId));
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async claimWebhook() {
			const deliveryId = remaining.shift();
			if (!deliveryId) return undefined;
			const rawBody =
				deliveryId === "poison"
					? Buffer.from("malformed signed GitHub payload")
					: Buffer.from(
							JSON.stringify({
								action: "completed",
								installation: { id: 10 },
								repository: { id: 101, full_name: "org/repo" },
								workflow_run: { id: 22, display_title: "unrelated" },
							}),
						);
			return { deliveryId, event: "workflow_run", rawBody, token: deliveryId };
		},
		async ackWebhook(id) {
			acknowledged.push(id);
			return true;
		},
		async failWebhook(id, token, at) {
			expect(token).toBe(id);
			expect(at).toBe(NOW);
			failed.push(id);
			return "retry";
		},
	};
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => NOW,
	});
	await runtime.tick();
	expect(failed).toEqual(["poison"]);
	expect(acknowledged).toEqual(["valid"]);
});

it("does not claim inbox deliveries when maxDeliveries is zero", async () => {
	const h = setup();
	let claims = 0;
	const store: HostedInboxStore = {
		...h.asyncStore,
		async acceptIgnoredWebhook() {
			return { duplicate: false };
		},
		async ready() {
			return true;
		},
		async latestLeaseIntents() {
			return [];
		},
		async acceptWebhook() {
			return { duplicate: false };
		},
		async claimWebhook() {
			claims += 1;
			return undefined;
		},
		async ackWebhook() {
			throw new Error("unexpected ack");
		},
		async failWebhook() {
			throw new Error("unexpected fail");
		},
	};
	const runtime = createHostedRelayRuntime({
		store,
		github: h.api,
		identity: h.relay.options.identity,
		webhookSecret: SECRET,
		control: async () => undefined,
		now: () => NOW,
	});
	const startedAt = Date.now();
	await runtime.tick({ maxDeliveries: 0 });
	expect(claims).toBe(0);
	expect(Date.now() - startedAt).toBeLessThan(2_000);
});

function withPullRequestRun(h: ReturnType<typeof setup>, jobCalls: number[]) {
	const request = h.api.request.bind(h.api);
	h.api.request = async (installation, path, method, body) => {
		const jobId = /\/actions\/jobs\/(\d+)$/.exec(path)?.[1];
		if (jobId) jobCalls.push(Number(jobId));
		if (path === "/repos/org/repo/actions/runs/12")
			return Response.json({
				...h.api.original,
				id: 12,
				event: "pull_request",
				head_branch: "feature",
				run_started_at: "2026-10-26T11:00:00Z",
			});
		return request(installation, path, method, body);
	};
}
function pullRequestJob() {
	const demand = job(2);
	demand.runId = 12;
	return demand;
}

it("reserves a trunk job before an older pull-request job queued ahead of it", async () => {
	const h = setup();
	withPullRequestRun(h, []);
	h.store.queue(pullRequestJob(), NOW);
	h.store.queue(job(1), NOW);
	h.api.strictLeaseId = false;
	await h.relay.dispatchPending();
	expect(h.store.all().map((lease) => lease.jobId)).toEqual([1]);
	expect(h.store.pendingJobs().map((demand) => demand.id)).toEqual([2]);
});

it("keeps lower ranks queued while a trunk job cannot reserve a slot", async () => {
	const h = setup();
	const offer = h.configuration.accounts[0]?.offers[0];
	const connection = h.configuration.connections[0];
	if (!offer || !connection) throw new Error("missing offer or connection");
	offer.concurrency = 2;
	connection.allowedEvents = ["push", "pull_request"];
	connection.allowedRefs = ["refs/heads/main", "refs/heads/feature"];
	h.store.configure(h.configuration, 1, NOW);
	withPullRequestRun(h, []);
	const reserve = h.asyncStore.reserve.bind(h.asyncStore);
	h.asyncStore.reserve = async (account, demand, at, expected) =>
		demand.id === 1 ? undefined : reserve(account, demand, at, expected);
	h.store.queue(job(1), NOW);
	h.store.queue(pullRequestJob(), NOW);
	h.api.strictLeaseId = false;
	await h.relay.dispatchPending();
	expect(h.store.all()).toEqual([]);
	expect(h.store.pendingJobs().map((demand) => demand.id)).toEqual([1, 2]);
	await h.relay.dispatchPending();
	expect(h.store.all()).toEqual([]);
	expect(h.store.pendingJobs().map((demand) => demand.id)).toEqual([1, 2]);
	h.asyncStore.reserve = reserve;
	await h.relay.dispatchPending();
	expect(
		h.store
			.all()
			.map((lease) => lease.jobId)
			.sort(),
	).toEqual([1, 2]);
	expect(h.store.pendingJobs()).toEqual([]);
});

it("launches reserved trunk leases before pull-request leases", async () => {
	const h = setup();
	const offer = h.configuration.accounts[0]?.offers[0];
	if (!offer) throw new Error("missing offer");
	offer.concurrency = 2;
	h.store.configure(h.configuration, 1, NOW);
	const jobCalls: number[] = [];
	withPullRequestRun(h, jobCalls);
	h.store.queue(pullRequestJob(), NOW);
	h.store.queue(job(1), NOW);
	const activeLeases = h.asyncStore.activeLeases.bind(h.asyncStore);
	// Lease ids are random, so pin the store's order to the unfavourable one.
	h.asyncStore.activeLeases = async () =>
		(await activeLeases()).sort((a, b) => b.jobId - a.jobId);
	h.api.strictLeaseId = false;
	await h.relay.dispatchPending();
	expect(jobCalls).toEqual([1, 2]);
	expect(h.store.all().find((lease) => lease.jobId === 1)?.state).toBe(
		"dispatched",
	);
});

it.each([0, 1])(
	"rechecks the pinned offer expiry at preflight with a %i ns amendment",
	async (amendment) => {
		const h = setup();
		const lease = await reserve(h);
		const revised = clone(ConfigurationSchema, h.configuration);
		const selected = revised.accounts[0]?.offers.find(
			(offer) => offer.id === lease.offerId,
		);
		if (!selected) throw new Error("missing reserved offer");
		const millis = new Date(Date.parse(selected.validUntil))
			.toISOString()
			.slice(0, -1);
		selected.validUntil = `${millis}${String(amendment).padStart(6, "0")}Z`;
		h.clock.now = new Date(Date.parse(NOW) + 1000).toISOString();
		selected.observedAt = h.clock.now;
		h.store.configure(revised, 1, h.clock.now);
		await h.relay.dispatchPending();
		expect(h.store.get(lease.id)?.state).toBe(
			amendment ? "cancelled" : "dispatched",
		);
		expect(h.api.dispatches).toBe(amendment ? 0 : 1);
		expect(
			h.store.pendingJobs().filter((entry) => entry.id === lease.jobId),
		).toHaveLength(amendment ? 1 : 0);
	},
);
it("pins the commit manifest before the cheaper host is considered and checks the grant again at claim", async () => {
	let enabled = true;
	const h = setup(async () => ({
		repositoryAccess: [
			{
				provider: "jog",
				repository: "org/repo",
				label: "jog-4vcpu",
				visibility: "private",
				ownerType: "organization",
				observedAt: NOW,
				installed: true,
				enabled,
				repositorySelected: true,
				creditsAvailable: true,
				previouslyPublic: false,
				waitlisted: false,
				sizeAvailable: true,
				runnerGroup: { repositories: "all", workflows: "all" },
			},
		],
	}));
	h.api.runnerManifest = true;
	h.api.manifest = JSON.stringify({
		definitions: {
			machines: {
				build: { requirements: { labels: { vcpus: "4", memoryGb: "16" } } },
			},
		},
		machine: { $ref: "#/definitions/machines/build" },
	});
	const account = h.configuration.accounts[0];
	const free = account?.offers[0];
	if (!account || !free) throw new Error("missing account");
	free.provider = "github";
	free.runsOn = "ubuntu-24.04";
	account.offers.push(
		create(OfferSchema, {
			...free,
			id: "qualified",
			providerAccountId: "paid",
			provider: "jog",
			runsOn: "jog-4vcpu",
			freeMinutes: 0,
		}),
	);
	h.store.configure(h.configuration, 1, NOW);
	h.api.hostLabel = "jog-4vcpu";
	const lease = await reserve(h);
	expect(lease).toMatchObject({
		requestedLabel: "hobo",
		provider: "jog",
		machine: { vcpus: 4, memoryGb: 16 },
	});
	await h.relay.dispatchPending();
	expect(h.api.dispatches).toBe(1);
	enabled = false;
	await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow();
	expect(h.api.registrations).toBe(0);
});
it("discovers a custom host for runs-on hobo before reserving, reuses its measurement and claims once", async () => {
	const measure = vi.fn(async () => ({
		vcpus: 8,
		memoryGb: 32,
		os: "linux" as const,
		arch: "x64" as const,
	}));
	const h = setup(
		async () => ({
			repositoryAccess: [
				{
					provider: "custom",
					repository: "org/repo",
					label: "forge-linux",
					visibility: "private",
					ownerType: "organization",
					observedAt: NOW,
					installed: true,
					enabled: true,
					repositorySelected: true,
				},
			],
		}),
		new MachineDiscovery(measure),
	);
	h.api.runnerManifest = true;
	h.api.manifest = JSON.stringify({
		runnerOrder: {
			steps: [{ key: "fleet" }],
			machine: { vcpus: 8, unknown: "probe" },
		},
	});
	const host = h.configuration.accounts[0]?.offers[0];
	if (!host) throw new Error("missing offer");
	host.provider = "custom";
	host.runsOn = "forge-linux";
	h.api.hostLabel = host.runsOn;
	h.store.configure(h.configuration, 1, NOW);
	const lease = await reserve(h);
	expect(measure).toHaveBeenCalledWith(
		{ repository: "org/repo", provider: "custom", label: "forge-linux" },
		expect.any(AbortSignal),
	);
	expect(lease).toMatchObject({
		provider: "custom",
		requestedLabel: "hobo",
		machine: { vcpus: 8 },
	});
	await h.relay.dispatchPending();
	await h.relay.claim(lease.id, "valid");
	expect(h.api.registrations).toBe(1);
	expect(measure).toHaveBeenCalledTimes(1);
});

it("does not probe or reserve an unknown host when the provider rejects this repository", async () => {
	const measure = vi.fn(async () => undefined);
	const h = setup(
		async () => ({
			repositoryAccess: [
				{
					provider: "custom",
					repository: "org/repo",
					label: "forge-linux",
					visibility: "private",
					ownerType: "organization",
					observedAt: NOW,
					installed: true,
					enabled: true,
					repositorySelected: false,
				},
			],
		}),
		new MachineDiscovery(measure),
	);
	h.api.runnerManifest = true;
	h.api.manifest = JSON.stringify({
		runnerOrder: {
			steps: [{ key: "fleet" }],
			machine: { memoryGb: 8, unknown: "probe" },
		},
	});
	const host = h.configuration.accounts[0]?.offers[0];
	if (!host) throw new Error("missing offer");
	host.provider = "custom";
	host.runsOn = "forge-linux";
	h.store.configure(h.configuration, 1, NOW);
	const request = signed(queued());
	await h.relay.webhook(request.body, request.signature, "workflow_job");
	await h.relay.dispatchPending();
	expect(h.store.all()).toHaveLength(0);
	expect(measure).not.toHaveBeenCalled();
	expect(h.api.dispatches).toBe(0);
});
it("requests access facts for enabled labels and reaches a second unknown host when the first is silent", async () => {
	const offers = ["silent", "large", "disabled"].map((runsOn) =>
		create(OfferSchema, {
			id: runsOn,
			provider: "custom",
			runsOn,
			enabled: runsOn !== "disabled",
			backend: "gh-actions",
		}),
	);
	const queries: string[][] = [];
	const probed: string[] = [];
	const discovery = new MachineDiscovery(async (target) => {
		probed.push(target.label);
		return target.label === "large"
			? { os: "linux", arch: "x64", vcpus: 8, memoryGb: 16 }
			: undefined;
	});
	const demand = job(1);
	demand.machine = create(RunnerMachineRequirementSchema, {
		vcpus: 8,
		unknown: "probe",
	});
	const lookup = () =>
		qualifyRunners(
			demand,
			offers,
			NOW,
			async (targets, signal) => {
				if (signal.aborted) return {};
				queries.push(targets.map((target) => target.label));
				return {
					repositoryAccess: targets.map((target) => ({
						...target,
						ownerType: "organization" as const,
						visibility: "private" as const,
						observedAt: NOW,
						installed: true,
						enabled: true,
						repositorySelected: true,
					})),
				};
			},
			discovery,
		);
	expect((await lookup()).targets).toEqual([]);
	expect(probed).toEqual(["silent"]);
	const second = await lookup();
	expect(queries).toEqual([
		["silent", "large"],
		["silent", "large"],
	]);
	expect(probed).toEqual(["silent", "large"]);
	const large = offers[1];
	if (!large) throw new Error("missing large offer");
	expect(second.targets).toEqual([runnerTarget(large)]);
});

it.each([
	"before registration",
	"after registration",
	"after stale intent recovery",
] as const)(
	"recovers a queue deadline crossed %s without a second JIT request",
	async (when) => {
		const h = setup();
		const deadline = "2026-10-26T12:00:02Z";
		const account = h.configuration.accounts[0];
		if (!account) throw new Error("missing account");
		const lease = h.store.reserve(
			account,
			{ ...job(), queueDeadlineAt: deadline },
			NOW,
		);
		if (!lease) throw new Error("missing lease");
		h.api.leaseId = lease.id;
		h.api.host.display_title = `HoBo lease ${lease.id}`;
		await h.relay.dispatchPending();
		const transition = h.asyncStore.transition.bind(h.asyncStore);
		const before = when === "before registration";
		h.asyncStore.transition = async (...args) => {
			const result = await transition(...args);
			if (before && args[3] === "ci.RunnerClaimed") h.clock.now = deadline;
			return result;
		};
		const request = h.api.request.bind(h.api);
		h.api.request = async (...args) => {
			const response = await request(...args);
			if (args[1].endsWith("/generate-jitconfig")) {
				h.clock.now = deadline;
				if (when === "after stale intent recovery") h.store.recover(deadline);
			}
			return response;
		};
		await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow();
		expect(h.store.get(lease.id)).toMatchObject({
			state: before ? "dispatched" : "uncertain",
			runnerId: before ? 0 : 42,
			hostRunId: 22,
		});
		await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow();
		expect(h.api.registrations).toBe(before ? 0 : 1);
		await expect(h.relay.reconcile(lease.id, 22)).rejects.toThrow(
			"host completion not established",
		);
		expect(h.api.deletes).toBe(0);
		h.api.host.status = "completed";
		h.clock.now = h.api.host.updated_at;
		await h.relay.reconcile(lease.id, 22);
		expect(h.api.deletes).toBe(before ? 0 : 1);
		expect(h.store.get(lease.id)).toMatchObject({
			state: "completed",
			billedMinutes: 1,
		});
		expect(h.store.pendingJobs()).toEqual([]);
	},
);
it.each([403, 500])(
	"preserves ambiguous registration outcomes after HTTP %i",
	async (status) => {
		const h = setup();
		const lease = await reserve(h);
		await h.relay.dispatchPending();
		const request = h.api.request.bind(h.api);
		h.api.request = async (...args) =>
			args[1].endsWith("/generate-jitconfig")
				? new Response(null, { status })
				: request(...args);
		await expect(h.relay.claim(lease.id, "valid")).rejects.toThrow(
			"runner registration failed",
		);
		h.api.host.status = "completed";
		h.clock.now = h.api.host.updated_at;
		if (status === 403) {
			await h.relay.reconcile(lease.id, 22);
			expect(h.store.get(lease.id)?.state).toBe("completed");
			expect(h.store.pendingJobs()).toMatchObject([{ id: 1 }]);
		} else {
			await expect(h.relay.reconcile(lease.id, 22)).rejects.toThrow(
				"runner registration outcome is unresolved",
			);
			expect(h.store.get(lease.id)?.state).toBe("uncertain");
		}
		expect(h.api.deletes).toBe(0);
	},
);
