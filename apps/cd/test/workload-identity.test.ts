import type { OpenedSecretStore } from "@hobo/ci-cli";
import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort } from "@hobo/identity-core";
import {
	createInfisicalAdmin,
	type InfisicalAdmin,
	InfisicalError,
	type InfisicalOidcTrust,
	recordedIdentity,
} from "@hobo/secrets-infisical";
import { describe, expect, it } from "vitest";

import {
	CD_STORE_COORDINATES_HANDOFF,
	CD_VERCEL_PROJECT_ID_SETTING,
	CD_WORKLOAD_IDENTITY_ENTRY,
	cdStoreCoordinatesText,
	enableVercelProjectOidc,
	ensureCdWorkloadIdentity,
	VercelProjectOwnershipError,
	vercelTeamSlug,
} from "../platform/workload-identity.js";
import { withForeignEntries } from "./support/foreign-entries.js";

function fakeAdmin(
	existing?: Readonly<{
		name: string;
		id: string;
		oidc: boolean;
		foreign?: true;
	}>,
) {
	const calls: string[] = [];
	const trusts: InfisicalOidcTrust[] = [];
	let next = 0;
	const admin: InfisicalAdmin = {
		createProject: async () => {
			throw new Error("not used");
		},
		createFolder: async () => {
			throw new Error("not used");
		},
		findProjectIdentity: async ({ projectId, name }) => {
			calls.push(`find ${name} in ${projectId}`);
			if (existing?.name !== name) return undefined;
			if (existing.foreign)
				throw new InfisicalError("find identity", "ownership-unproven");
			return recordedIdentity(existing.id);
		},
		oidcAuthAttached: async (id) => {
			calls.push(`oidc? ${id}`);
			return existing?.id === id && existing.oidc;
		},
		createProjectIdentity: async ({ projectId, name, role }) => {
			next += 1;
			calls.push(`create ${name} in ${projectId} as ${role}`);
			return {
				identityId: recordedIdentity(
					`00000000-0000-4000-8000-00000000000${next}`,
				),
			};
		},
		attachOidcAuth: async (id, trust) => {
			calls.push(`attach ${id}`);
			trusts.push(trust);
		},
		updateOidcAuth: async (id, trust) => {
			calls.push(`update ${id}`);
			trusts.push(trust);
		},
		deleteIdentity: async (id) => {
			calls.push(`delete ${id}`);
		},
		probeToken: async () => "valid",
	};
	return { admin, calls, trusts };
}

function infisicalStore(
	port = createMemorySecretsPort({ id: "memory" }),
): OpenedSecretStore {
	return {
		id: "infisical",
		port,
		reference: (name) => `infisical://proj-1/prod/hobo-cd/${name}`,
	};
}

function signedInVault() {
	const vault = createTrustedVault();
	vault.put("INFISICAL_TOKEN", "owner-session");
	vault.put("VERCEL_TOKEN", "vercel-token");
	vault.put("VERCEL_TEAM_ID", "team_abc");
	return vault;
}

function handedOff(
	vault: ReturnType<typeof createTrustedVault>,
): string | undefined {
	return vault.reveal(CD_STORE_COORDINATES_HANDOFF);
}

const vercel = {
	teamSlug: async () => "acme",
	enableProjectOidc: async () => "prj_1",
};

describe("the CD workload identity", () => {
	it("is created once, trusting the hobo-cd project's preview tokens", async () => {
		const { admin, calls, trusts } = fakeAdmin();
		const store = infisicalStore();
		const vault = signedInVault();
		const step = await ensureCdWorkloadIdentity({
			store,
			vault,
			project: "hobo-cd",
			environment: "preview",
			deps: { ...vercel, admin: () => admin },
		});
		expect(step.outcome).toBe("created");
		expect(calls).toEqual([
			"find hobo-cd in proj-1",
			"create hobo-cd in proj-1 as viewer",
			"attach 00000000-0000-4000-8000-000000000001",
		]);
		expect(trusts[0]).toEqual({
			issuer: "https://oidc.vercel.com/acme",
			audiences: ["https://vercel.com/acme"],
			subject: "owner:acme:project:hobo-cd:environment:preview",
			claims: { owner_id: "team_abc", project_id: "prj_1" },
			ttlSeconds: 3600,
		});
		const kept = await store.port.access(CD_WORKLOAD_IDENTITY_ENTRY);
		expect(kept.status === "ok" && kept.material).toBe(
			"00000000-0000-4000-8000-000000000001",
		);
		expect(handedOff(vault)).toBe(
			cdStoreCoordinatesText({
				siteUrl: "https://app.infisical.com",
				projectId: "proj-1",
				environment: "prod",
				secretPath: "/hobo-cd",
				identityId: "00000000-0000-4000-8000-000000000001",
			}),
		);
		expect(handedOff(vault)).toContain('"kind": "infisical-cloud-attach"');
		expect(step.detail).not.toContain("00000000-0000-4000-8000-000000000001");
		expect(step.detail).not.toContain("proj-1");
	});

	it.each(["denied", "empty", "malformed"])(
		"leaves both providers unchanged when the saved identity is %s",
		async (scenario) => {
			const { admin, calls } = fakeAdmin();
			const port = createMemorySecretsPort();
			await port.put(
				CD_WORKLOAD_IDENTITY_ENTRY,
				scenario === "empty" ? "" : "bad/id",
			);
			const store = infisicalStore({
				...port,
				access: async (name) =>
					name === CD_WORKLOAD_IDENTITY_ENTRY && scenario === "denied"
						? {
								status: "denied",
								reason: "offline",
								code: "infisical-unavailable",
							}
						: port.access(name),
			});
			const vault = signedInVault();
			await expect(
				ensureCdWorkloadIdentity({
					store,
					vault,
					project: "hobo-cd",
					environment: "production",
					deps: {
						teamSlug: vercel.teamSlug,
						enableProjectOidc: async () => {
							calls.push("vercel");
							return "prj_1";
						},
						admin: () => admin,
					},
				}),
			).rejects.toThrow();
			expect(calls).toEqual([]);
			expect(handedOff(vault)).toBeUndefined();
			expect(await port.listVersions(CD_WORKLOAD_IDENTITY_ENTRY)).toHaveLength(
				1,
			);
		},
	);

	it("leaves an identity of that name HoBo did not make alone", async () => {
		const { admin, calls } = fakeAdmin({
			name: "hobo-cd",
			id: "00000000-0000-4000-8000-0000000000cd",
			oidc: true,
			foreign: true,
		});
		const store = infisicalStore();
		await expect(
			ensureCdWorkloadIdentity({
				store,
				vault: signedInVault(),
				project: "hobo-cd",
				environment: "production",
				deps: { ...vercel, admin: () => admin },
			}),
		).rejects.toMatchObject({ code: "ownership-unproven" });
		expect(calls).toEqual(["find hobo-cd in proj-1"]);
		expect(
			(await store.port.access(CD_WORKLOAD_IDENTITY_ENTRY)).status,
		).not.toBe("ok");
	});

	it("proves the store entry before it touches Vercel or Infisical", async () => {
		const { admin, calls } = fakeAdmin();
		await expect(
			ensureCdWorkloadIdentity({
				store: infisicalStore(
					withForeignEntries(createMemorySecretsPort({ id: "memory" }), [
						CD_WORKLOAD_IDENTITY_ENTRY,
					]),
				),
				vault: signedInVault(),
				project: "hobo-cd",
				environment: "production",
				deps: {
					teamSlug: vercel.teamSlug,
					enableProjectOidc: async () => {
						calls.push("vercel");
						return "prj_1";
					},
					admin: () => admin,
				},
			}),
		).rejects.toThrow(CD_WORKLOAD_IDENTITY_ENTRY);
		expect(calls).toEqual([]);
	});

	it("adopts a marked organization identity the owner added to the project", async () => {
		const calls: string[] = [];
		const http: typeof fetch = async (url, init) => {
			const call = `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`;
			calls.push(call);
			switch (call) {
				case "GET /api/v1/projects/proj-1/memberships/identities":
					return Response.json({
						identityMemberships: [
							{
								identityId: "org-identity",
								identity: {
									id: "org-identity",
									name: "hobo-cd",
									projectId: null,
								},
							},
						],
						totalCount: 1,
					});
				case "GET /api/v1/identities/org-identity":
					return Response.json({
						identity: {
							identity: { id: "org-identity", name: "hobo-cd" },
							metadata: [{ key: "managed-by", value: "hobo" }],
						},
					});
				case "GET /api/v1/auth/oidc-auth/identities/org-identity":
					return Response.json({}, { status: 404 });
				case "POST /api/v1/auth/oidc-auth/identities/org-identity":
					return Response.json({
						identityOidcAuth: { identityId: "org-identity" },
					});
				default:
					return Response.json({}, { status: 404 });
			}
		};
		const store = infisicalStore();
		await ensureCdWorkloadIdentity({
			store,
			vault: signedInVault(),
			project: "hobo-cd",
			environment: "production",
			deps: {
				...vercel,
				admin: (input) => createInfisicalAdmin({ ...input, fetch: http }),
			},
		});
		const entry = await store.port.access(CD_WORKLOAD_IDENTITY_ENTRY);
		expect(entry.status === "ok" && entry.material).toBe("org-identity");
		expect(calls).not.toContain(
			"GET /api/v1/projects/proj-1/identities/org-identity",
		);
	});

	it("adopts the identity of that name an interrupted run of HoBo made", async () => {
		const id = "00000000-0000-4000-8000-0000000000cd";
		for (const oidc of [false, true]) {
			const { admin, calls } = fakeAdmin({ name: "hobo-cd", id, oidc });
			const store = infisicalStore();
			const vault = signedInVault();
			const step = await ensureCdWorkloadIdentity({
				store,
				vault,
				project: "hobo-cd",
				environment: "production",
				deps: { ...vercel, admin: () => admin },
			});
			expect(step.outcome).toBe("created");
			expect(calls).toEqual([
				"find hobo-cd in proj-1",
				`oidc? ${id}`,
				oidc ? `update ${id}` : `attach ${id}`,
			]);
			const kept = await store.port.access(CD_WORKLOAD_IDENTITY_ENTRY);
			expect(kept.status === "ok" && kept.material).toBe(id);
			expect(handedOff(vault)).toContain(id);
		}
	});

	it("is reused on a re-run, its trust re-applied and pinned to the project once that exists", async () => {
		const { admin, calls, trusts } = fakeAdmin();
		const store = infisicalStore();
		await store.port.put(
			CD_WORKLOAD_IDENTITY_ENTRY,
			"00000000-0000-4000-8000-0000000000aa",
		);
		await store.port.put(
			"HOBO_CD_SETTINGS",
			JSON.stringify({ [CD_VERCEL_PROJECT_ID_SETTING]: "prj_recorded" }),
		);
		const recorded: (string | undefined)[] = [];
		for (const projectId of [undefined, "prj_1"]) {
			const step = await ensureCdWorkloadIdentity({
				store,
				vault: signedInVault(),
				project: "hobo-cd",
				environment: "preview",
				deps: {
					...vercel,
					enableProjectOidc: async (_token, _team, _project, recordedId) => {
						recorded.push(recordedId);
						return projectId;
					},
					admin: () => admin,
				},
			});
			expect(step.outcome).toBe("unchanged");
		}
		expect(calls).toEqual([
			"update 00000000-0000-4000-8000-0000000000aa",
			"update 00000000-0000-4000-8000-0000000000aa",
		]);
		expect(trusts.map((trust) => trust.claims)).toEqual([
			{ owner_id: "team_abc" },
			{ owner_id: "team_abc", project_id: "prj_1" },
		]);
		expect(recorded).toEqual(["prj_recorded", "prj_recorded"]);
	});

	it("requires an atomic claim before setting up an unsaved identity", async () => {
		const { admin, calls } = fakeAdmin();
		const store = infisicalStore();
		const { createOnly: _createOnly, ...port } = store.port;
		await expect(
			ensureCdWorkloadIdentity({
				store: { ...store, port },
				vault: signedInVault(),
				project: "hobo-cd",
				environment: "preview",
				deps: {
					teamSlug: vercel.teamSlug,
					admin: () => admin,
					enableProjectOidc: async () => {
						calls.push("vercel");
						return "prj_1";
					},
				},
			}),
		).rejects.toThrow("atomic create");
		expect(calls).toEqual([]);
	});

	it("retains the identity another run adopted by name before the creator saved it", async () => {
		const { admin, calls } = fakeAdmin();
		const store = infisicalStore();
		const vault = signedInVault();
		const retryVault = signedInVault();
		const id = "00000000-0000-4000-8000-000000000001";
		const retry = fakeAdmin({ name: "hobo-cd", id, oidc: true });
		await ensureCdWorkloadIdentity({
			store: {
				...store,
				port: {
					...store.port,
					async createOnly() {
						await ensureCdWorkloadIdentity({
							store,
							vault: retryVault,
							project: "hobo-cd",
							environment: "preview",
							deps: { ...vercel, admin: () => retry.admin },
						});
						return { created: false };
					},
				},
			},
			vault,
			project: "hobo-cd",
			environment: "preview",
			deps: { ...vercel, admin: () => admin },
		});
		expect(calls).not.toContain(`delete ${id}`);
		expect(handedOff(vault)).toContain(id);
		expect(handedOff(retryVault)).toEqual(handedOff(vault));
		expect(
			await store.port.listVersions(CD_WORKLOAD_IDENTITY_ENTRY),
		).toHaveLength(1);
	});

	it.each(["created", "adopted"])(
		"keeps the first saved identity when this run %s another one",
		async (source) => {
			const loser = "00000000-0000-4000-8000-000000000001";
			const winner = "00000000-0000-4000-8000-0000000000bb";
			const { admin, calls } = fakeAdmin(
				source === "adopted"
					? { name: "hobo-cd", id: loser, oidc: false }
					: undefined,
			);
			const port = createMemorySecretsPort();
			const vault = signedInVault();
			await ensureCdWorkloadIdentity({
				store: infisicalStore(port),
				vault,
				project: "hobo-cd",
				environment: "preview",
				deps: {
					...vercel,
					admin: () => ({
						...admin,
						async attachOidcAuth(id, trust) {
							await admin.attachOidcAuth(id, trust);
							await port.put(CD_WORKLOAD_IDENTITY_ENTRY, winner);
						},
					}),
				},
			});
			expect(calls.filter((call) => call.startsWith("delete "))).toEqual(
				source === "created" ? [`delete ${loser}`] : [],
			);
			expect(handedOff(vault)).toContain(winner);
			expect(await port.listVersions(CD_WORKLOAD_IDENTITY_ENTRY)).toHaveLength(
				1,
			);
		},
	);

	it.each([undefined, "", "bad/id"])(
		"keeps its candidate if it cannot confirm the winner (%s)",
		async (winner) => {
			const { admin, calls } = fakeAdmin();
			const port = createMemorySecretsPort();
			const vault = signedInVault();
			await expect(
				ensureCdWorkloadIdentity({
					store: infisicalStore({
						...port,
						async createOnly(name) {
							if (winner !== undefined) await port.put(name, winner);
							return { created: false };
						},
					}),
					vault,
					project: "hobo-cd",
					environment: "preview",
					deps: { ...vercel, admin: () => admin },
				}),
			).rejects.toThrow();
			expect(calls).toContain("attach 00000000-0000-4000-8000-000000000001");
			expect(calls.some((call) => call.startsWith("delete "))).toBe(false);
			expect(handedOff(vault)).toBeUndefined();
		},
	);

	it("says why it did nothing where it cannot apply", async () => {
		const { admin, calls } = fakeAdmin();
		const deps = { ...vercel, admin: () => admin };
		const base = {
			project: "hobo-cd",
			environment: "preview" as const,
			deps,
		};
		const bitwarden: OpenedSecretStore = {
			...infisicalStore(),
			id: "bitwarden",
		};
		expect(
			(
				await ensureCdWorkloadIdentity({
					...base,
					store: bitwarden,
					vault: signedInVault(),
				})
			).detail,
		).toMatch(/Infisical only/u);
		const noSession = createTrustedVault();
		noSession.put("VERCEL_TOKEN", "t");
		noSession.put("VERCEL_TEAM_ID", "team_abc");
		expect(
			(
				await ensureCdWorkloadIdentity({
					...base,
					store: infisicalStore(),
					vault: noSession,
				})
			).detail,
		).toMatch(/no Infisical sign-in/u);
		const noTeam = createTrustedVault();
		noTeam.put("INFISICAL_TOKEN", "s");
		noTeam.put("VERCEL_TOKEN", "t");
		expect(
			(
				await ensureCdWorkloadIdentity({
					...base,
					store: infisicalStore(),
					vault: noTeam,
				})
			).detail,
		).toMatch(/no team/u);
		expect(calls).toEqual([]);
	});
});

describe("team OIDC on the hobo-cd Vercel project", () => {
	const teamIssuer = { enabled: true, issuerMode: "team" };
	const hoboBuild = { meta: { hoboBuild: "hobo-cd-0123abc" } };
	function vercelProject(
		project: Readonly<{
			oidcTokenConfig?: Readonly<{ enabled: boolean; issuerMode: string }>;
			latestDeployments?: ReadonlyArray<
				Readonly<{ meta: Readonly<Record<string, string>> }>
			>;
		}>,
		loseFirstPatch = false,
	) {
		let state = project;
		const requests: string[] = [];
		const http: typeof fetch = async (url, init) => {
			const method = init?.method ?? "GET";
			requests.push(`${method} ${new URL(String(url)).pathname}`);
			if (method === "PATCH") {
				const { oidcTokenConfig } = JSON.parse(String(init?.body));
				state = { ...state, oidcTokenConfig };
				if (loseFirstPatch) throw new TypeError("connection reset");
			}
			return Response.json({ id: "prj_1", ...state });
		};
		return { http, requests, state: () => state };
	}

	it.each(["global", "team"])(
		"leaves a project of that name HoBo never deployed to unchanged, its %s issuer on",
		async (issuerMode) => {
			const foreign = {
				oidcTokenConfig: { enabled: true, issuerMode },
				latestDeployments: [{ meta: { githubCommitSha: "abc" } }],
			};
			const project = vercelProject(foreign);
			await expect(
				enableVercelProjectOidc(
					"t",
					"team_1",
					"hobo-cd",
					undefined,
					project.http,
				),
			).rejects.toThrow(VercelProjectOwnershipError);
			expect(project.state()).toBe(foreign);
			expect(project.requests).toEqual(["GET /v9/projects/hobo-cd"]);
		},
	);

	it("takes a project the owner handed over by its recorded id, and no other", async () => {
		const project = vercelProject({});
		await expect(
			enableVercelProjectOidc(
				"t",
				"team_1",
				"hobo-cd",
				"prj_other",
				project.http,
			),
		).rejects.toThrow(`"${CD_VERCEL_PROJECT_ID_SETTING}": "prj_1"`);
		expect(
			await enableVercelProjectOidc(
				"t",
				"team_1",
				"hobo-cd",
				"prj_1",
				project.http,
			),
		).toBe("prj_1");
		expect(project.state().oidcTokenConfig).toEqual(teamIssuer);
	});

	it("patches by id the project HoBo deployed to, and a retry after a lost answer changes nothing", async () => {
		const project = vercelProject({ latestDeployments: [hoboBuild] }, true);
		const run = () =>
			enableVercelProjectOidc(
				"t",
				"team_1",
				"hobo-cd",
				undefined,
				project.http,
			);
		await expect(run()).rejects.toThrow("connection reset");
		expect(project.state().oidcTokenConfig).toEqual(teamIssuer);
		expect(await run()).toBe("prj_1");
		expect(project.requests).toEqual([
			"GET /v9/projects/hobo-cd",
			"PATCH /v9/projects/prj_1",
			"GET /v9/projects/hobo-cd",
		]);
	});
});

describe("the Vercel team's slug", () => {
	type TeamsBody = Readonly<{
		id?: string;
		slug?: string;
		teams?: ReadonlyArray<Readonly<{ id: string; slug: string }>>;
		pagination?: Readonly<{ next: number | null }>;
	}>;
	const reply = (status: number, body: TeamsBody) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	it("reads it from the team when the connection may read the team", async () => {
		const http: typeof fetch = async () =>
			reply(200, { id: "team_1", slug: "acme" });
		expect(await vercelTeamSlug("t", "team_1", http)).toBe("acme");
	});

	it("finds it among the sign-in's teams when the team itself answers 403", async () => {
		const seen: string[] = [];
		const http: typeof fetch = async (url) => {
			const target = String(url);
			seen.push(target);
			if (target.endsWith("/v2/teams/team_2")) return reply(403, {});
			if (!target.includes("until="))
				return reply(200, {
					teams: [{ id: "team_1", slug: "other" }],
					pagination: { next: 7 },
				});
			return reply(200, {
				teams: [{ id: "team_2", slug: "acme" }],
				pagination: { next: null },
			});
		};
		expect(await vercelTeamSlug("t", "team_2", http)).toBe("acme");
		expect(seen).toHaveLength(3);
	});

	it("says which answers it got when neither names the team", async () => {
		const http: typeof fetch = async (url) =>
			String(url).endsWith("/v2/teams")
				? reply(200, { teams: [], pagination: { next: null } })
				: reply(403, {});
		await expect(vercelTeamSlug("t", "team_3", http)).rejects.toThrow(
			/HTTP 403.*did not list it/u,
		);
	});
});
