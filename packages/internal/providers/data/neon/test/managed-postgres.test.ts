import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	createClaimableOperationKeyDeriver,
	type HttpTransport,
	parseResolveOutcome,
	type ResourceMutationJournal,
} from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonArray, isJsonObject } from "@hobo/core/json-value";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createNeonManagedPostgresCandidate,
	createNeonManagedPostgresResolver,
	NEON_MANAGED_LOGICAL_NAMESPACE,
	NEON_MANAGED_POSTGRES_PRODUCT_ID,
	type NeonManagedPostgresOptions,
	type NeonManagedProjectIdentity,
	neonManagedPostgres,
	observeNeonManagedPreflight,
} from "../src/managed-postgres.js";

const NOW = 1_795_000_000_000;
const ORG = "org-shiny-bar-70268179";
const MANAGEMENT_PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-neon-management.pact.json", import.meta.url),
);
const MANAGEMENT_PACT = parsePactDocument(
	JSON.parse(readFileSync(MANAGEMENT_PACT_PATH, "utf8")),
	MANAGEMENT_PACT_PATH,
);
const LIST_PROJECTS = `GET /api/v2/projects?org_id=${ORG}&limit=100`;
const CREATE_PROJECT = "POST /api/v2/projects";
const PROJECT_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "created",
	creates: [CREATE_PROJECT],
	answers: {
		absent: {
			[LIST_PROJECTS]: "list the projects of an organization that has none",
		},
		created: {
			[LIST_PROJECTS]:
				"list the projects of an organization that owns the created project",
		},
	},
	transitions: { [CREATE_PROJECT]: "created" },
};
const RECORDED_ENDPOINT_HOSTS = [
	"ep-ready.us-east-1.aws.neon.tech",
	"ep-second.us-east-1.aws.neon.tech",
];
const worlds: PactWorld[] = [];

afterEach(() => {
	for (const world of worlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});
const limits = {
	activeTimeSeconds: 100_000,
	computeTimeSeconds: 90_000,
	dataTransferBytes: 1_000_000,
	logicalSizeBytes: 2_000_000,
	writtenDataBytes: 3_000_000,
};
const request = {
	ref: {
		slot: "data" as const,
		productId: NEON_MANAGED_POSTGRES_PRODUCT_ID,
		logicalId: "journal",
	},
	credentialRef: "vault://neon/management",
	desired: {
		organizationId: ORG,
		region: "aws-us-east-1",
		quota: limits,
		idempotencyKey: "resource-1",
	},
};

function fixture() {
	type State = { digest: string; status: "uncertain" | "acknowledged" };
	const claims = new Map<string, State>(),
		records = new Map<string, NeonManagedProjectIdentity>(),
		secrets = new Map<string, string>();
	const world = pactBackedTransport(MANAGEMENT_PACT, {
		lifecycle: PROJECT_LIFECYCLE,
	});
	worlds.push(world);
	let tamperProject: ((project: JsonObject) => JsonObject) | undefined;
	let secretWrites = 0,
		probes = 0,
		loseResponse = false,
		failCreateAck = false,
		badHost = false,
		badQuota = false,
		unsafeParameter = false;
	const journal: ResourceMutationJournal &
		NonNullable<NeonManagedPostgresOptions["journal"]> = {
		persistence: "durable-cas",
		async inspect({ mutationId, requestDigest }) {
			const old = claims.get(mutationId);
			if (old && old.digest !== requestDigest)
				throw new Error("mutation digest changed");
			return { status: old?.status ?? "missing" };
		},
		async claim({ mutationId, requestDigest }) {
			const old = claims.get(mutationId);
			if (old && old.digest !== requestDigest)
				throw new Error("mutation digest changed");
			if (old) return { status: old.status };
			claims.set(mutationId, { digest: requestDigest, status: "uncertain" });
			return { status: "claimed" };
		},
		async acknowledge(mutationId, requestDigest) {
			if (failCreateAck && mutationId.endsWith(":create")) {
				failCreateAck = false;
				throw new Error("lost journal acknowledgement");
			}
			claims.set(mutationId, { digest: requestDigest, status: "acknowledged" });
		},
		async uncertain(mutationId, requestDigest) {
			claims.set(mutationId, { digest: requestDigest, status: "uncertain" });
		},
	};
	const options: NeonManagedPostgresOptions = {
		scope: {
			tenantId: "tenant-1",
			providerAccountId: ORG,
			scopeId: "deployment-1",
		},
		deriveOperationKey: createClaimableOperationKeyDeriver(
			Uint8Array.from({ length: 32 }, (_, i) => i + 1),
		),
		journal,
		repository: {
			persistence: "durable-cas",
			identityNamespace: NEON_MANAGED_LOGICAL_NAMESPACE,
			async read(key) {
				return records.get(key);
			},
			async create(key, value) {
				const previous = records.get(key);
				if (previous && JSON.stringify(previous) !== JSON.stringify(value))
					throw new Error("different identity");
				records.set(key, value);
			},
		},
		async resolveCredential() {
			return { accountId: ORG, token: "test-management-value" };
		},
		custody: {
			async read(key) {
				const value = secrets.get(key);
				return value === undefined
					? undefined
					: { ref: `vault://neon/${key}`, value };
			},
			async create(key, value) {
				if (secrets.has(key)) throw new Error("immutable key exists");
				secretWrites++;
				secrets.set(key, value);
			},
		},
		async authorize(input) {
			return {
				tenantId: input.scope.tenantId,
				providerAccountId: input.scope.providerAccountId,
				scopeId: input.scope.scopeId,
				logicalId: input.request.ref.logicalId,
				operation: input.operation,
				desiredDigest: input.desiredDigest,
				budgetId: "budget-1",
				quoteRef: "quote-1",
				permissionEvidenceRef: "permission-1",
				quotaEvidenceRef: "quota-1",
				observedAtMs: NOW,
				expiresAtMs: NOW + 180_000,
			};
		},
		async revalidateBeforeWrite() {},
		clock: () => NOW,
		async probeSession(input) {
			probes++;
			expect(RECORDED_ENDPOINT_HOSTS).toContain(input.host);
			expect(input.database).toBe("hobo_journal");
		},
	};
	const recordedObject = (value: JsonObject, key: string): JsonObject => {
		const field = Object.hasOwn(value, key) ? value[key] : undefined;
		if (!isJsonObject(field))
			throw new Error(`the Neon pact records no object at ${key}`);
		return field;
	};
	const recordedProjects = (value: JsonObject): JsonObject[] => {
		const rows = value.projects;
		if (!isJsonArray(rows) || !rows.every(isJsonObject))
			throw new Error("the Neon pact records no project list");
		return rows;
	};
	const editRecordedBody = (
		body: string,
		edit: (value: JsonObject) => JsonObject,
	): string => JSON.stringify(edit(parseJsonObject(body)));
	const transport: HttpTransport = async (call) => {
		const answered = await world.transport(call);
		const path = new URL(call.url).pathname;
		if (call.method === "POST" && loseResponse)
			throw new Error("connection dropped");
		if (path === "/api/v2/projects" && call.method === "GET" && tamperProject) {
			const edit = tamperProject;
			return {
				...answered,
				body: editRecordedBody(answered.body, (value) => ({
					...value,
					projects: recordedProjects(value).map(edit),
				})),
			};
		}
		if (path === "/api/v2/projects/careful-river-12345678") {
			return {
				...answered,
				body: editRecordedBody(answered.body, (value) => {
					const recorded = recordedObject(value, "project");
					const edited = tamperProject ? tamperProject(recorded) : recorded;
					return {
						project: badQuota
							? {
									...edited,
									settings: {
										...recordedObject(edited, "settings"),
										quota: {},
									},
								}
							: edited,
					};
				}),
			};
		}
		if (path.endsWith("/connection_uri") && (badHost || unsafeParameter)) {
			return {
				...answered,
				body: editRecordedBody(answered.body, (value) => {
					let uri = String(value.uri);
					if (badHost)
						uri = uri.replace(
							"ep-ready.us-east-1.aws.neon.tech",
							"evil.example",
						);
					if (unsafeParameter) uri = `${uri}&host=evil.example`;
					return { uri };
				}),
			};
		}
		return answered;
	};
	return {
		options,
		transport,
		claims,
		records,
		secrets,
		stats: () => ({ posts: world.countCreates(), secretWrites, probes }),
		loseResponse: () => {
			loseResponse = true;
		},
		failCreateAck: () => {
			failCreateAck = true;
		},
		badHost: () => {
			badHost = true;
		},
		badQuota: () => {
			badQuota = true;
		},
		unsafeParameter: () => {
			unsafeParameter = true;
		},
		omitOrganizationId: () => {
			tamperProject = ({ org_id: _, ...other }) => other;
		},
		changeOwner: () => {
			tamperProject = (recorded) => ({ ...recorded, owner_id: "org-foreign" });
		},
	};
}

describe("account-owned Neon PostgreSQL", () => {
	it("declares a separate account-bound product and refuses unlimited quotas", () => {
		expect(
			neonManagedPostgres({
				organizationId: ORG,
				region: "aws-us-east-1",
				quota: limits,
			}).productId,
		).toBe(NEON_MANAGED_POSTGRES_PRODUCT_ID);
		expect(() =>
			neonManagedPostgres({
				organizationId: ORG,
				region: "aws-us-east-1",
				quota: { ...limits, computeTimeSeconds: 0 },
			}),
		).toThrow("finite");
		const candidate = createNeonManagedPostgresCandidate({
			evidenceSignatureValid: true,
			evidenceExpiresAtMs: NOW + 60_000,
			secretCustodyAvailable: true,
			conformance: "pass",
		});
		expect(candidate.hasRegisteredDriver).toBe(false);
		expect(candidate.producesBindingProfiles).toEqual([]);
	});
	it("inspects only account metadata and never claims that quota or permissions are ready", async () => {
		const f = fixture();
		const observation = await observeNeonManagedPreflight({
			providerAccountId: ORG,
			credentialRef: request.credentialRef,
			resolveCredential: f.options.resolveCredential,
			transport: f.transport,
			clock: () => NOW,
		});
		expect(observation).toMatchObject({
			providerAccountId: ORG,
			plan: "free",
			activeProjectCount: 0,
			createPermission: "not-observed",
			remainingCapacity: "not-observed",
			quotedCost: "not-observed",
			databaseSession: "not-observed",
		});
		expect(f.stats()).toEqual({ posts: 0, secretWrites: 0, probes: 0 });
	});
	it.each([
		{ unavailable_project_ids: ["careful-river-12345678"] },
		{ pagination: "invalid" },
	])(
		"refuses an incomplete project inventory before planning or creation",
		async (extra) => {
			const f = fixture();
			const transport: HttpTransport = async (call) => {
				if (
					call.method === "GET" &&
					new URL(call.url).pathname === "/api/v2/projects"
				)
					return {
						status: 200,
						headers: {},
						body: JSON.stringify({ projects: [], ...extra }),
					};
				return f.transport(call);
			};
			await expect(
				observeNeonManagedPreflight({
					providerAccountId: ORG,
					credentialRef: request.credentialRef,
					resolveCredential: f.options.resolveCredential,
					transport,
					clock: () => NOW,
				}),
			).rejects.toThrow("inventory");
			await expect(
				createNeonManagedPostgresResolver(f.options).reconcile(
					request,
					transport,
				),
			).rejects.toThrow("inventory");
			expect(f.stats().posts).toBe(0);
		},
	);
	it("reads every inventory page and refuses a cursor that does not advance", async () => {
		const project = { id: "careful-river-12345678", owner_id: ORG };
		const cursors: (string | null)[] = [];
		const observe = (pages: Record<string, JsonObject>, status = 200) => {
			cursors.length = 0;
			const f = fixture();
			return observeNeonManagedPreflight({
				providerAccountId: ORG,
				credentialRef: request.credentialRef,
				resolveCredential: f.options.resolveCredential,
				transport: async (call) => {
					const url = new URL(call.url);
					if (url.pathname !== "/api/v2/projects") return f.transport(call);
					const cursor = url.searchParams.get("cursor");
					cursors.push(cursor);
					return {
						status,
						headers: {},
						body: JSON.stringify(pages[cursor ?? "first"]),
					};
				},
				clock: () => NOW,
			});
		};
		const first = { projects: [project], pagination: { cursor: "next" } };
		const last = {
			projects: [{ ...project, id: "quiet-lake-12345678" }],
			pagination: { cursor: "" },
		};
		expect((await observe({ first, next: last })).activeProjectCount).toBe(2);
		expect(cursors).toEqual([null, "next"]);
		const back = (cursor: string) => ({ projects: [], pagination: { cursor } });
		await expect(observe({ first, next: back("next") })).rejects.toThrow(
			"cursor",
		);
		await expect(
			observe({ first, next: back("other"), other: back("next") }),
		).rejects.toThrow("cursor");
		await expect(observe({ first, next: first })).rejects.toThrow("ambiguous");
		await expect(
			observe({
				first: { projects: [{ ...project, owner_id: "org-foreign" }] },
			}),
		).rejects.toThrow("foreign");
		await expect(observe({ first }, 503)).rejects.toThrow("unavailable");
	});
	it("refuses a repository that has not declared the migrated logical namespace", () => {
		const f = fixture();
		Reflect.deleteProperty(f.options.repository, "identityNamespace");
		expect(() => createNeonManagedPostgresResolver(f.options)).toThrow(
			"scoped durable authority",
		);
		expect(f.stats().posts).toBe(0);
	});

	it("serializes concurrent create attempts with different retry keys for one resource", async () => {
		const f = fixture();
		const digests = new Map<string, JsonValue | undefined>();
		let firstClaimed: () => void = () => undefined;
		const firstClaim = new Promise<void>((resolve) => {
			firstClaimed = resolve;
		});
		const resolver = createNeonManagedPostgresResolver({
			...f.options,
			async authorize(input) {
				digests.set(input.desiredDigest, input.request.desired.idempotencyKey);
				return f.options.authorize(input);
			},
			journal: {
				...f.options.journal,
				async claim(claim) {
					if (digests.get(claim.requestDigest) === "different-attempt")
						await firstClaim;
					const answer = await f.options.journal.claim(claim);
					firstClaimed();
					return answer;
				},
			},
		});
		const changed = {
			...request,
			desired: { ...request.desired, idempotencyKey: "different-attempt" },
		};
		const results = await Promise.allSettled([
			resolver.reconcile(request, f.transport),
			resolver.reconcile(changed, f.transport),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(f.stats().posts).toBe(1);
	});

	it("keeps different deployment incarnations in separate creation scopes", async () => {
		const f = fixture();
		const first = createNeonManagedPostgresResolver(f.options);
		const second = createNeonManagedPostgresResolver({
			...f.options,
			scope: { ...f.options.scope, scopeId: "deployment-2" },
		});
		expect((await first.reconcile(request, f.transport)).action).toBe("create");
		expect((await second.reconcile(request, f.transport)).action).toBe(
			"create",
		);
		expect(f.stats().posts).toBe(2);
		expect(f.records.size).toBe(2);
	});

	it("does not create another project when the idempotency key changes for the same resource", async () => {
		const f = fixture();
		const resolver = createNeonManagedPostgresResolver(f.options);
		await resolver.reconcile(request, f.transport);
		const changed = {
			...request,
			desired: { ...request.desired, idempotencyKey: "different-attempt" },
		};
		await expect(resolver.reconcile(changed, f.transport)).rejects.toThrow();
		expect(f.stats().posts).toBe(1);
	});

	it("does not retry an uncertain project under a different idempotency key", async () => {
		const f = fixture();
		f.loseResponse();
		const resolver = createNeonManagedPostgresResolver(f.options);
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow();
		const changed = {
			...request,
			desired: { ...request.desired, idempotencyKey: "different-attempt" },
		};
		await expect(resolver.reconcile(changed, f.transport)).rejects.toThrow();
		expect(f.stats().posts).toBe(1);
	});

	it("creates once, verifies the direct session and stores only references in the result", async () => {
		const f = fixture(),
			resolver = createNeonManagedPostgresResolver(f.options);
		const first = await resolver.reconcile(request, f.transport);
		expect(first).toMatchObject({
			action: "create",
			physicalId: "careful-river-12345678",
			outputs: {
				providerAccountId: ORG,
				region: "aws-us-east-1",
				ready: false,
				operationConfirmed: true,
				runtimeRoleStatus: "unverified",
			},
		});
		expect(JSON.stringify(first)).not.toContain("fake-value");
		expect(JSON.stringify(first)).not.toContain("test-management-value");
		expect(
			[...f.secrets.values()].some((value) =>
				value.includes("sslmode=verify-full&channel_binding=require"),
			),
		).toBe(true);
		expect(first.outputs.bindingRef).toBeUndefined();
		expect(first.outputs.managementRef).toBeDefined();
		expect(parseResolveOutcome(JSON.parse(JSON.stringify(first)))).toEqual(
			first,
		);
		expect(f.stats()).toEqual({ posts: 1, secretWrites: 1, probes: 1 });
		const again = await createNeonManagedPostgresResolver(f.options).reconcile(
			request,
			f.transport,
		);
		expect(again.physicalId).toBe(first.physicalId);
		expect(f.stats()).toEqual({ posts: 1, secretWrites: 1, probes: 2 });
		const read = await resolver.read?.(request, f.transport);
		expect(read?.outputs.ready).toBe(false);
		expect(read?.outputs.bindingRef).toBeUndefined();
		expect(f.stats().secretWrites).toBe(1);
	});
	it("never repeats an ambiguous create or adopts a project by name alone", async () => {
		const f = fixture();
		f.loseResponse();
		const resolver = createNeonManagedPostgresResolver(f.options);
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"uncertain",
		);
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"uncertain",
		);
		expect(f.stats()).toEqual({ posts: 1, secretWrites: 0, probes: 0 });
	});
	it("pins the required native owner when the optional organization field is omitted", async () => {
		const f = fixture(),
			resolver = createNeonManagedPostgresResolver(f.options);
		await resolver.reconcile(request, f.transport);
		f.omitOrganizationId();
		expect((await resolver.read?.(request, f.transport))?.physicalId).toBe(
			"careful-river-12345678",
		);
		f.changeOwner();
		await expect(resolver.read?.(request, f.transport)).rejects.toThrow(
			"account",
		);
	});
	it("resumes a recorded successful create after an interrupted journal acknowledgement", async () => {
		const f = fixture();
		f.failCreateAck();
		const resolver = createNeonManagedPostgresResolver(f.options);
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"uncertain",
		);
		const result = await createNeonManagedPostgresResolver(f.options).reconcile(
			request,
			f.transport,
		);
		expect(result.outputs.ready).toBe(false);
		expect(result.outputs.operationConfirmed).toBe(true);
		expect(f.stats().posts).toBe(1);
	});
	it("blocks foreign accounts and expired financial authority before creation", async () => {
		const f = fixture();
		const foreign = createNeonManagedPostgresResolver({
			...f.options,
			async resolveCredential() {
				return { accountId: "org-foreign", token: "fake-management-value" };
			},
		});
		await expect(foreign.reconcile(request, f.transport)).rejects.toThrow(
			"different account",
		);
		const expired = createNeonManagedPostgresResolver({
			...f.options,
			async authorize(input) {
				const evidence = await f.options.authorize(input);
				return { ...evidence, expiresAtMs: NOW };
			},
		});
		await expect(expired.reconcile(request, f.transport)).rejects.toThrow(
			"stale",
		);
		expect(f.stats().posts).toBe(0);
	});
	it("rejects changed provider quota or a credential for a different endpoint", async () => {
		const a = fixture();
		await createNeonManagedPostgresResolver(a.options).reconcile(
			request,
			a.transport,
		);
		a.badQuota();
		await expect(
			createNeonManagedPostgresResolver(a.options).reconcile(
				request,
				a.transport,
			),
		).rejects.toThrow("quota");
		const b = fixture();
		b.badHost();
		await expect(
			createNeonManagedPostgresResolver(b.options).reconcile(
				request,
				b.transport,
			),
		).rejects.toThrow("verified direct endpoint");
		expect(b.stats().secretWrites).toBe(0);
		const c = fixture();
		c.unsafeParameter();
		await expect(
			createNeonManagedPostgresResolver(c.options).reconcile(
				request,
				c.transport,
			),
		).rejects.toThrow("verified direct endpoint");
		expect(c.stats().secretWrites).toBe(0);
	});

	it.each([
		["%FF", "fake-value"],
		["hobo_journal_owner", "%FF"],
	])(
		"rejects malformed credential encoding without probing or storing it",
		async (username, password) => {
			const f = fixture();
			const transport: HttpTransport = async (call) => {
				if (new URL(call.url).pathname.endsWith("/connection_uri"))
					return {
						status: 200,
						headers: {},
						body: JSON.stringify({
							uri: `postgresql://${username}:${password}@ep-ready.us-east-1.aws.neon.tech/hobo_journal?sslmode=require&channel_binding=require`,
						}),
					};
				return f.transport(call);
			};
			await expect(
				createNeonManagedPostgresResolver(f.options).reconcile(
					request,
					transport,
				),
			).rejects.toMatchObject({
				code: "RESOLVER_PROVIDER_REJECTED",
				message: "Neon database credential is invalid",
			});
			expect(f.stats()).toMatchObject({ secretWrites: 0, probes: 0 });
		},
	);

	it("does not recreate missing or changed custody on a read", async () => {
		const f = fixture(),
			resolver = createNeonManagedPostgresResolver(f.options);
		await resolver.reconcile(request, f.transport);
		f.secrets.clear();
		const observed = await resolver.read?.(request, f.transport);
		expect(observed?.outputs.ready).toBe(false);
		expect(observed?.outputs.managementRef).toBeUndefined();
		expect(f.stats().secretWrites).toBe(1);
	});

	it("stops before any native send when the supervisor no longer authorizes effects", async () => {
		const f = fixture();
		const resolver = createNeonManagedPostgresResolver({
			...f.options,
			async revalidateBeforeWrite() {
				throw new Error("revoked");
			},
		});
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"revoked",
		);
		expect(f.stats()).toEqual({ posts: 0, secretWrites: 0, probes: 0 });
		expect(f.claims.size).toBe(0);
	});

	it("holds the create intent when financial evidence expires after its claim", async () => {
		const f = fixture();
		let now = NOW;
		let validations = 0;
		const resolver = createNeonManagedPostgresResolver({
			...f.options,
			clock: () => now,
			async revalidateBeforeWrite() {
				if (++validations === 2) now = NOW + 180_000;
			},
		});
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"expired",
		);
		expect(f.stats()).toEqual({ posts: 0, secretWrites: 0, probes: 0 });
		expect([...f.claims.values()]).toEqual([
			expect.objectContaining({ status: "uncertain" }),
		]);
	});

	it("does not publish a credential after approval expires during the session probe", async () => {
		const f = fixture();
		let now = NOW;
		const resolver = createNeonManagedPostgresResolver({
			...f.options,
			clock: () => now,
			async probeSession() {
				now = NOW + 180_000;
			},
		});
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"expired",
		);
		expect(f.stats()).toEqual({ posts: 1, secretWrites: 0, probes: 0 });
		expect(f.records.size).toBe(1);
	});

	it("refuses changed custody instead of overwriting a prior credential", async () => {
		const f = fixture(),
			resolver = createNeonManagedPostgresResolver(f.options);
		await resolver.reconcile(request, f.transport);
		const key = [...f.secrets.keys()][0];
		if (!key) throw new Error("fixture has no secret");
		f.secrets.set(key, "different provider secret");
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			"immutable generation",
		);
		expect(f.stats().posts).toBe(1);
		expect(f.stats().secretWrites).toBe(1);
	});
});
