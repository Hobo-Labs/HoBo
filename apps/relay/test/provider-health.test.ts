import { create, toJsonString } from "@bufbuild/protobuf";
import {
	AccountSchema,
	ConfigurationSchema,
	ConnectionSchema,
	OfferSchema,
} from "@hobo/ci-core";
import {
	PROVIDER_SETTINGS_PATH,
	ROUTE_PATH,
	type RouteIdentity,
} from "@hobo/ci-gh-actions";
import { buildRunnerIntegration } from "@hobo/ci-gh-actions/runner-integrations";
import { createMemoryBlobSdk } from "@hobo/data-vercel-blob";
import { expect, it } from "vitest";
import { z } from "zod";
import { providerSettingsBlob } from "../src/provider-settings.js";
import { RELAY_QUEUE_TOPICS } from "../src/relay-queue.js";
import {
	ORIGIN,
	openStatelessRelay,
	REPOSITORY,
	RUN_ID,
} from "./stateless-harness.js";

const MINUTE = 60_000;
const members = ["depot", "blacksmith"] as const;
type Member = (typeof members)[number];
const labelOf = (member: Member) => {
	const [label] = buildRunnerIntegration(member).runsOn;
	if (!label) throw new Error(`${member} has no label`);
	return label;
};

const routeIdentity: RouteIdentity = {
	verify: async () => ({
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
	}),
};

const RouteAnswer = z.object({ provider: z.string() });

function rentedMembers(concurrency: number): string {
	const observedAt = new Date(Date.now() - MINUTE).toISOString();
	const validUntil = new Date(Date.now() + 7 * 24 * 60 * MINUTE).toISOString();
	return toJsonString(
		ConfigurationSchema,
		create(ConfigurationSchema, {
			accounts: [
				create(AccountSchema, {
					id: "hobo-labs",
					budgetMicros: 10_000_000,
					maxRuntimeMinutes: 5,
					startupMinutes: 1,
					offers: members.map((member, index) =>
						create(OfferSchema, {
							id: member,
							provider: member,
							backend: "gh-actions",
							providerAccountId: "org",
							enabled: true,
							runsOn: labelOf(member),
							bridgeAcknowledged: true,
							priceMicrosPerMinute: 1000 * (index + 1),
							budgetMicros: 10_000_000,
							concurrency,
							observedAt,
							validUntil,
							sourceUrl: "https://example.test/price",
						}),
					),
				}),
			],
			connections: [
				create(ConnectionSchema, {
					accountId: "hobo-labs",
					repository: REPOSITORY,
					repositoryId: 101,
					installationId: 10,
					runnerGroupId: 1,
					allowedWorkflowPaths: [".github/workflows/ci.yml"],
					allowedEvents: ["push"],
					allowedRefs: ["refs/heads/main"],
					allowedActorIds: [1],
					dispatcherActorId: 2,
					bridgeWorkflow: "hobo-host.yml",
					bridgeRef: "main",
					bridgeSha: "b".repeat(40),
					trustedRepositoryAcknowledged: true,
				}),
			],
		}),
	);
}

async function openFleet({ concurrency = 10 } = {}) {
	const h = await openStatelessRelay({
		settings: { HOBO_CI_CONFIG_JSON: rentedMembers(concurrency) },
		providerSettings: providerSettingsBlob(
			"store_test",
			ORIGIN,
			createMemoryBlobSdk(),
		),
		routeIdentity,
		providerRun: {
			repository: { id: 101, private: true, owner: { type: "Organization" } },
			actor: { id: 1, login: "author" },
			triggering_actor: { login: "author" },
		},
	});
	const headers = {
		authorization: `Bearer ${h.token}`,
		"content-type": "application/json",
	};
	const settings = ORIGIN + PROVIDER_SETTINGS_PATH;
	for (const [priority, member] of members.entries()) {
		const current = await h.relay.handle(new Request(settings, { headers }));
		const saved = await h.relay.handle(
			new Request(settings, {
				method: "PUT",
				headers: { ...headers, "if-match": current.headers.get("etag") ?? "" },
				body: JSON.stringify({
					integration: { ...buildRunnerIntegration(member), enabled: true },
					routing: {
						repositoryIds: [101],
						publicRepositories: false,
						priority: priority + 1,
					},
				}),
			}),
		);
		expect(saved.status).toBe(200);
	}
	await h.relay.run({
		kind: "repair",
		source: "static",
		platformSchedule: false,
	});
	let nextJob = 5000;
	const deliver = async (
		id: number,
		status: "queued" | "in_progress" | "completed",
	) => {
		const job = h.github.job(id);
		job.status = status;
		if (status === "in_progress") {
			job.runnerName = `rented-${id}`;
			job.runnerId = id;
			job.startedAt = h.clock.now();
		}
		if (status === "completed") job.completedAt = h.clock.now();
		expect((await h.webhook(status, id)).response.status).toBe(202);
		await h.drain(RELAY_QUEUE_TOPICS.intake);
		expect(h.failures).toEqual([]);
	};
	const queue = async (labels: readonly string[]) => {
		const id = nextJob++;
		h.jobs.set(id, {
			id,
			status: "queued",
			runnerName: null,
			runnerId: null,
			labels,
			createdAt: h.clock.now(),
		});
		await deliver(id, "queued");
		return id;
	};
	return {
		...h,
		deliver,
		queue,
		routed: async () => {
			const response = await h.relay.handle(
				new Request(ORIGIN + ROUTE_PATH, {
					method: "POST",
					headers: { authorization: "Bearer workflow" },
				}),
			);
			expect(response.status).toBe(200);
			return RouteAnswer.parse(await response.json()).provider;
		},
	};
}

it("stops sending jobs to a member that stopped picking them up, then lets it back", async () => {
	const fleet = await openFleet();
	try {
		expect(await fleet.routed()).toBe("depot");

		for (let count = 0; count < 3; count++)
			await fleet.queue([labelOf("depot")]);
		expect(await fleet.routed()).toBe("depot");
		fleet.clock.advance(16 * MINUTE);
		expect(await fleet.routed()).toBe("blacksmith");
		fleet.clock.advance(3 * MINUTE);
		expect(await fleet.routed()).toBe("blacksmith");

		fleet.clock.advance(2 * MINUTE);
		expect(await fleet.routed()).toBe("depot");
		const trial = await fleet.queue([labelOf("depot")]);
		expect(await fleet.routed()).toBe("blacksmith");

		fleet.clock.advance(MINUTE);
		await fleet.deliver(trial, "in_progress");
		expect(await fleet.routed()).toBe("depot");
		expect(await fleet.routed()).toBe("depot");
	} finally {
		await fleet.relay.close();
	}
});

it("counts jobs that named a member's label against its slots", async () => {
	const fleet = await openFleet({ concurrency: 2 });
	try {
		const first = await fleet.queue([labelOf("depot")]);
		expect(await fleet.routed()).toBe("depot");
		await fleet.queue([labelOf("depot")]);
		expect(await fleet.routed()).toBe("blacksmith");

		await fleet.deliver(first, "in_progress");
		fleet.clock.advance(MINUTE);
		await fleet.deliver(first, "completed");
		expect(await fleet.routed()).toBe("depot");
	} finally {
		await fleet.relay.close();
	}
});
