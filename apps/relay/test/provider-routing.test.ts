import type { RunnerAccessObservation } from "@hobo/ci-core";
import {
	PROVIDER_SETTINGS_PATH,
	ROUTE_PATH,
	type RouteIdentity,
} from "@hobo/ci-gh-actions";
import {
	buildRunnerIntegration,
	RUNNER_INTEGRATION_PROVIDERS,
} from "@hobo/ci-gh-actions/runner-integrations";
import { createMemoryBlobSdk } from "@hobo/data-vercel-blob";
import { expect, it } from "vitest";
import { providerSettingsBlob } from "../src/provider-settings.js";
import {
	ORIGIN,
	openStatelessRelay,
	REPOSITORY,
	RUN_ID,
} from "./stateless-harness.js";

const identity: RouteIdentity = {
	async verify(token) {
		if (token !== "workflow") throw Error();
		return {
			iss: "https://token.actions.githubusercontent.com",
			aud: ORIGIN + ROUTE_PATH,
			repository_id: "101",
			repository: REPOSITORY,
			run_id: String(RUN_ID),
			run_attempt: "1",
			event_name: "push",
			workflow_ref: "ci",
			workflow_sha: "a".repeat(40),
			sha: "a".repeat(40),
			exp: 300,
			nbf: 1,
			iat: 1,
		};
	},
};
const route = (
	relay: Awaited<ReturnType<typeof openStatelessRelay>>["relay"],
	query = "",
	token = "workflow",
) =>
	relay.handle(
		new Request(`${ORIGIN + ROUTE_PATH}?${query}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
		}),
	);
const repository = (personal = false, isPublic = false) => ({
	id: 101,
	private: !isPublic,
	owner: { type: personal ? "User" : "Organization" },
});
it("uses account settings on cold hosted instances with no bridge offers, enforcing permissions for every provider", async () => {
	const providerSettings = providerSettingsBlob(
		"store_test",
		ORIGIN,
		createMemoryBlobSdk(),
	);
	const open = (providerRun: {
		repository: object;
		head_repository?: object;
	}) =>
		openStatelessRelay({
			providerSettings,
			machineDocument: JSON.stringify({
				workflows: {
					".github/workflows/ci.yml": {
						jobs: {
							build: {
								machine: { vcpus: 2, memoryGb: 7, arch: "x64", os: "linux" },
							},
							heavy: { machine: { vcpus: 8 } },
						},
					},
				},
			}),
			routeIdentity: identity,
			providerRun: {
				actor: { login: "author" },
				triggering_actor: { login: "author" },
				...providerRun,
			},
		});
	const h = await open({ repository: repository() });
	const headers = {
		authorization: `Bearer ${h.token}`,
		"content-type": "application/json",
	};
	const save = async (
		body:
			| { disconnect: string }
			| {
					integration: ReturnType<typeof buildRunnerIntegration>;
					routing: Routing;
			  },
	) => {
		const url = ORIGIN + PROVIDER_SETTINGS_PATH;
		const res = await h.relay.handle(new Request(url, { headers }));
		return h.relay.handle(
			new Request(url, {
				method: "PUT",
				headers: { ...headers, "if-match": res.headers.get("etag") ?? "" },
				body: JSON.stringify(body),
			}),
		);
	};
	const policy = {
		repositoryIds: [101],
		publicRepositories: true,
		priority: 100,
	};
	type Routing = typeof policy & {
		primaryLabels?: boolean;
		additionalLabels?: string[];
		boatUsers?: string[];
		lizardPersonal?: boolean;
		repositoryAccess?: RunnerAccessObservation[] | undefined;
	};
	const configure = (
		key: (typeof RUNNER_INTEGRATION_PROVIDERS)[number],
		routing: Routing,
		enabled = true,
	) =>
		save({ integration: { ...buildRunnerIntegration(key), enabled }, routing });
	expect((await route(h.relay, "", "invalid")).status).toBe(401);
	expect((await route(h.relay)).status).toBe(409);
	expect((await configure("jog", policy)).status).toBe(200);
	expect((await route(h.relay, "provider=jog")).status).toBe(409);
	const access = (
		personal: boolean,
		isPublic: boolean,
	): RunnerAccessObservation => ({
		provider: "jog",
		label: "jog",
		repository: REPOSITORY,
		visibility: isPublic ? "public" : "private",
		ownerType: personal ? "user" : "organization",
		installed: true,
		enabled: true,
		repositorySelected: true,
		creditsAvailable: true,
		observedAt: h.clock.now(),
		sizeAvailable: true,
		previouslyPublic: false,
		waitlisted: false,
		runnerGroup: personal
			? undefined
			: { repositories: "all", workflows: "all", allowPublic: true },
		run: {
			runId: String(RUN_ID),
			attempt: 1,
			event: "push",
			actor: "admin",
			triggeringActor: "write",
		},
	});
	const user = await open({ repository: repository(true, true) });
	const org = await open({ repository: repository(false, true) });
	const admit = async (row: RunnerAccessObservation) =>
		configure("jog", { ...policy, repositoryAccess: [row] });
	const personalJob = "provider=jog&job=build";
	expect(
		(await admit({ ...access(true, true), repository: "other/repo" })).status,
	).toBe(403);
	const invalidRows: Partial<RunnerAccessObservation>[] = [
		{ creditsAvailable: false },
		{ installed: false },
		{ enabled: false },
		{ sizeAvailable: false },
		{ publicAllowed: false },
		{
			run: {
				runId: String(RUN_ID),
				event: "push",
				actor: "admin",
				triggeringActor: "admin",
				attempt: 2,
			},
		},
		{
			run: {
				runId: String(RUN_ID),
				event: "push",
				actor: "read",
				triggeringActor: "admin",
				attempt: 1,
			},
		},
		{ observedAt: new Date(h.clock.nowMs() - 901000).toISOString() },
	];
	for (const invalid of invalidRows) {
		expect((await admit({ ...access(true, true), ...invalid })).status).toBe(
			200,
		);
		expect((await route(user.relay, personalJob)).status).toBe(409);
	}
	expect((await admit(access(true, true))).status).toBe(200);
	expect(await (await route(user.relay, personalJob)).json()).toMatchObject({
		provider: "jog",
		runner: "jog",
	});
	expect((await route(user.relay, "provider=jog&job=heavy")).status).toBe(409);
	expect((await route(user.relay, "provider=jog&job=typo")).status).toBe(409);
	expect((await route(user.relay, `${personalJob}&job=heavy`)).status).toBe(
		400,
	);
	expect((await route(org.relay, personalJob)).status).toBe(409);
	expect(
		(
			await admit({
				...access(false, true),
				runnerGroup: {
					repositories: "all",
					workflows: "all",
					allowPublic: false,
				},
			})
		).status,
	).toBe(200);
	expect((await route(org.relay, personalJob)).status).toBe(409);
	expect((await admit(access(false, true))).status).toBe(200);
	expect((await route(org.relay, personalJob)).status).toBe(200);
	org.clock.advance(901000);
	expect((await route(org.relay, personalJob)).status).toBe(409);
	expect(
		(await configure("namespace", { ...policy, repositoryIds: [102] })).status,
	).toBe(403);
	expect(
		(
			await configure("namespace", {
				...policy,
				additionalLabels: ["self-hosted"],
			})
		).status,
	).toBe(400);
	const privateOnly = ["berrybox", "heaven"];
	const orgOnly = [
		"blacksmith",
		"depot",
		"starsling",
		"monkci",
		"latchkey",
		"berrybox",
		"lizard",
		"flamewill",
		"homemade",
		"tuist",
	];
	for (const key of RUNNER_INTEGRATION_PROVIDERS) {
		expect(
			(
				await configure(key, {
					...policy,
					publicRepositories: !privateOnly.includes(key),
					priority: key === "jog" ? 1 : key === "depot" ? 2 : 100,
					repositoryAccess:
						key === "jog"
							? [access(false, false), access(true, false), access(false, true)]
							: undefined,
				})
			).status,
			key,
		).toBe(200);
	}
	const preview = await h.relay.handle(
		new Request(`${ORIGIN + PROVIDER_SETTINGS_PATH}?preview=org%2Frepo`, {
			headers,
		}),
	);
	expect(await preview.json()).toMatchObject({
		private: true,
		decision: { provider: "jog" },
	});
	const pub = await open({ repository: repository(false, true) });
	const personal = await open({ repository: repository(true) });
	for (const key of RUNNER_INTEGRATION_PROVIDERS) {
		const query = `provider=${key}${key === "flamewill" ? "&platform=linux-arm64" : ""}`;
		const response = await route(h.relay, query);
		expect(response.status, key).toBe(200);
		expect(await response.json()).toMatchObject({
			provider: key,
			runner:
				key === "runs-on"
					? "runs-on=900/runner=2cpu-linux-x64"
					: buildRunnerIntegration(key).runsOn[0],
		});
		expect((await route(pub.relay, query)).status, key).toBe(
			privateOnly.includes(key) ? 409 : 200,
		);
		expect((await route(personal.relay, query)).status, key).toBe(
			orgOnly.includes(key) ? 409 : 200,
		);
	}
	expect(await (await route(h.relay)).json()).toMatchObject({
		provider: "jog",
	});
	expect(await (await route(pub.relay)).json()).toMatchObject({
		provider: "jog",
	});
	expect((await route(h.relay, "provider=flamewill")).status).toBe(409);
	expect(
		(await route(h.relay, "provider=depot&label=ubuntu-latest")).status,
	).toBe(409);
	expect(
		(await configure("boat", { ...policy, boatUsers: ["owner"] })).status,
	).toBe(200);
	expect((await route(pub.relay, "provider=boat")).status).toBe(409);
	expect(
		(await configure("tuist", { ...policy, additionalLabels: ["tuist-macos"] }))
			.status,
	).toBe(200);
	expect(
		await (await route(pub.relay, "platform=macos-arm64")).json(),
	).toMatchObject({ runner: "tuist-macos" });
	expect(
		(
			await configure("tuist", {
				...policy,
				additionalLabels: ["tuist-macos"],
				primaryLabels: false,
			})
		).status,
	).toBe(200);
	expect((await route(h.relay, "provider=tuist")).status).toBe(409);
	expect(
		(await route(h.relay, "provider=tuist&platform=macos-arm64")).status,
	).toBe(200);
	expect(
		(await configure("lizard", { ...policy, lizardPersonal: true })).status,
	).toBe(200);
	expect((await route(personal.relay, "provider=lizard")).status).toBe(200);
	expect(
		(await configure("boat", { ...policy, boatUsers: ["Author"] })).status,
	).toBe(200);
	expect((await route(pub.relay, "provider=boat")).status).toBe(200);
	expect(
		(await configure("boat", { ...policy, publicRepositories: false })).status,
	).toBe(200);
	expect((await route(pub.relay, "provider=boat")).status).toBe(409);
	expect((await configure("tuist", policy, false)).status).toBe(200);
	expect((await route(h.relay, "provider=tuist")).status).toBe(409);
	expect((await save({ disconnect: "depot" })).status).toBe(200);
	expect((await route(pub.relay, "provider=depot")).status).toBe(409);
	const recorded = await h.relay.handle(
		new Request(`${ORIGIN}/ci/accounts/self/routes?since=0&limit=1`, {
			headers,
		}),
	);
	expect(await recorded.json()).toMatchObject({
		routes: [
			{
				mode: "provider",
				request: {
					repository: REPOSITORY,
					job: "runner route (linux-x64, tuist)",
				},
				decision: { outcome: "none" },
			},
		],
	});
	const fork = await open({
		repository: repository(),
		head_repository: { id: 202 },
	});
	expect((await route(fork.relay)).status).toBe(403);
	await Promise.all([fork, pub, h, personal].map((x) => x.relay.close()));
}, 30000);
