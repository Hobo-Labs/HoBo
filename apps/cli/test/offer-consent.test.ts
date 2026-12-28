import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID } from "@hobo/cloud-netlify";
import { parseArgv } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrokerDiscoveryClient } from "../src/broker-discovery.js";
import {
	createMockRemoteBrokerState,
	createRemoteBrokerClient,
	type RemoteBrokerClient,
	RemoteBrokerClientError,
	type RemotePlaceResult,
} from "../src/broker-remote-client.js";
import {
	type BrokerAwareUpCommandDeps,
	createBrokerAwareUpCommand,
} from "../src/broker-up-command.js";
import { createComposedHoboCli } from "../src/cli.js";
import {
	type CredentialPresenter,
	createCredentialPresenter,
} from "../src/credential-presenter.js";
import type { JsonObject } from "../src/json.js";
import { ownerOfferAuthority, pinOfferOwner } from "../src/offer-authority.js";
import { createOfferCommand } from "../src/offer-command.js";
import { authorizeAcceptedOffer } from "../src/offer-gate.js";
import { readOfferEvents } from "../src/offer-journal.js";
import { createDefaultYardRuntime } from "../src/platform/compose.js";
import {
	NOW,
	projectWithStaticSite,
	publishNetlifyTrust,
	RECIPE_ID,
	tempHome,
	writeBindle,
	writeRecipe,
} from "./support/offer-fixture.js";

const BROKER = "https://public.example.com";
const MINUTE = 60_000;

const stores: RuntimeLocalEventStore[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const store of stores.splice(0)) store.close();
});

type BrokerOptions = Parameters<typeof createMockRemoteBrokerState>[0];

async function scenario(options: BrokerOptions = {}) {
	const projectDir = await projectWithStaticSite();
	const home = await tempHome("hobo-home-consent-");
	await publishNetlifyTrust(home);
	const runtime = createDefaultYardRuntime();
	stores.push(runtime.store as RuntimeLocalEventStore);
	const mock = createMockRemoteBrokerState({
		brokerUri: BROKER,
		trialCleanupProviders: ["netlify"],
		...options,
	});
	const calls: string[] = [];
	const camps: (string | null | undefined)[] = [];
	const clock = { now: NOW };
	let loseResponse = false;
	let deletesTrials = true;
	let refuseSession = false;
	let answer = (
		placed: RemotePlaceResult,
	): RemotePlaceResult | Promise<RemotePlaceResult> => placed;
	const client = (brokerUri: string): RemoteBrokerClient => {
		const inner = createRemoteBrokerClient({
			brokerUri,
			mock,
			discovery: createBrokerDiscoveryClient({
				fixed: new Map([
					[
						BROKER,
						deletesTrials
							? mock.discovery
							: { ...mock.discovery, trialCleanupProviders: [] },
					],
				]),
			}),
		});
		return {
			...inner,
			createAnonymousSession: async (input) => {
				calls.push("session");
				if (refuseSession)
					throw new RemoteBrokerClientError(
						"forbidden",
						"HOBO_ANON_SESSION_FAILED",
						undefined,
						true,
					);
				return inner.createAnonymousSession(input);
			},
			place: async (request) => {
				calls.push("place");
				camps.push(request.camp);
				const placed = await inner.place(request);
				if (loseResponse)
					throw new RemoteBrokerClientError(
						"connection reset",
						"HOBO_REMOTE_PLACE_FAILED",
					);
				return answer(placed);
			},
		};
	};
	const context = { cwd: projectDir, projectDir, identity: null, clients: {} };
	const offer = (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
		const parsed = parseArgv([
			"offer",
			...args,
			"--home",
			home,
			"--cwd",
			projectDir,
		]);
		return createOfferCommand({ runtime, now: () => clock.now, env }).run({
			args: parsed.args,
			flags: parsed.flags,
			context,
			emitProgress: () => {},
		} as never);
	};
	const up = (
		args: readonly string[] = ["--broker", BROKER, "--anonymous"],
		presenter?: CredentialPresenter,
		env: NodeJS.ProcessEnv = {},
		route: BrokerAwareUpCommandDeps = {},
	) => {
		const parsed = parseArgv([
			"up",
			...args,
			"--home",
			home,
			"--cwd",
			projectDir,
		]);
		return createBrokerAwareUpCommand({
			runtime,
			env,
			now: () => clock.now,
			createRemoteClient: client,
			...(presenter && { presenter }),
			startLocalDeployment: async () => {
				calls.push("local");
				throw new Error("unexpected local start");
			},
			...route,
		}).run({
			args: parsed.args,
			flags: parsed.flags,
			context,
			emitProgress: () => {},
		} as never);
	};
	const review = async () => {
		const result = await offer([RECIPE_ID, "--at", String(clock.now)]);
		if (!result.ok) throw new Error(JSON.stringify(result));
		const data = result.data as {
			offerDigest: string;
			review: { acceptCommand: string; declineCommand: string };
		};
		const argv = (command: string) =>
			[...command.matchAll(/'([^']*)'|(\S+)/gu)]
				.map((word) => word[1] ?? word[2] ?? "")
				.slice(2);
		return {
			result,
			digest: data.offerDigest,
			accept: argv(data.review.acceptCommand),
			decline: argv(data.review.declineCommand),
		};
	};
	return {
		runtime,
		projectDir,
		home,
		clock,
		calls,
		camps,
		mock,
		offer,
		up,
		review,
		events: () => readOfferEvents({ home, projectDir }),
		refuseSessions: (refuse: boolean) => {
			refuseSession = refuse;
		},
		answerWith: (change: typeof answer) => {
			answer = change;
		},
		stopDeletingTrials: () => {
			deletesTrials = false;
		},
		loseResponses: (lost: boolean) => {
			loseResponse = lost;
		},
	};
}

async function accepted(options?: BrokerOptions) {
	const world = await scenario(options);
	const review = await world.review();
	const result = await world.offer(review.accept);
	expect(result.message).toContain("accepted");
	expect(result.ok).toBe(true);
	return { ...world, digest: review.digest, accept: review.accept };
}

describe("reviewing an offer", () => {
	it("shows every decision term, prints the same digest twice and records nothing", async () => {
		const world = await scenario();
		const { result, digest } = await world.review();
		expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/u);
		for (const label of [
			`Offer digest: ${digest}`,
			"Issuer key: sha256:",
			"Source: public-source",
			"Destination: site on netlify",
			"Persistence: ephemeral",
			"Access: secret-ref",
			"Estimated spend:",
			"Required consents:",
			"Claim deadline: netlify by",
			"Offer valid until:",
		])
			expect(result.message).toContain(label);
		expect((await world.review()).digest).toBe(digest);
		expect(await world.events()).toEqual([]);
		expect(world.calls).toEqual([]);
	});
});

describe("deploying an accepted offer", () => {
	it("carries the accepted digests to the broker and reports the same decision everywhere", async () => {
		const world = await accepted();
		const result = await world.up();
		expect(result.code).toBe("HOBO_OK");
		expect(result.data).toMatchObject({ offer: { offerDigest: world.digest } });
		const status = await world.offer(["status"]);
		expect(status).toMatchObject({
			status: "accepted",
			data: {
				decision: "accepted",
				offerDigest: world.digest,
				deployment: { target: BROKER },
			},
		});
		const { decisionDigest, deployment } = status.data as {
			decisionDigest: string;
			deployment: { deploymentId: string };
		};
		for (const value of [world.digest, decisionDigest, deployment.deploymentId])
			expect(status.message).toContain(value);
	});

	it("keeps claim tokens, claim URLs and private keys out of the records", async () => {
		const world = await accepted();
		const result = await world.up();
		const { claimToken, claimUrl } = result.data as {
			claimToken: string;
			claimUrl: string;
		};
		const key = await readFile(
			path.join(world.home, "claims/action-key"),
			"utf8",
		);
		const records = JSON.stringify([
			await world.events(),
			await readFile(path.join(world.home, "claims/offer-owner.json"), "utf8"),
			(await world.offer(["status"])).data,
		]);
		expect(records).toContain("offer.DeploymentSettled");
		for (const secret of [claimToken, claimUrl, key.trim()])
			expect(records).not.toContain(secret);
		expect(records).not.toMatch(
			/https?:\/\/[^"]*claim|PRIVATE KEY|Bearer |\bsk-/u,
		);
	});

	it("creates one deployment for a repeated submission", async () => {
		const world = await accepted();
		const first = await world.up();
		const second = await world.up();
		expect((second.data as JsonObject).deploymentId).toBe(
			(first.data as JsonObject).deploymentId,
		);
		expect(world.mock.deploymentCount).toBe(1);
	});

	it("creates one deployment for simultaneous submissions", async () => {
		const world = await accepted();
		const results = await Promise.all([world.up(), world.up()]);
		expect(results.map((result) => result.code)).toEqual([
			"HOBO_OK",
			"HOBO_OK",
		]);
		expect(world.mock.deploymentCount).toBe(1);
	});

	it("recovers the same deployment after a lost response", async () => {
		const world = await accepted();
		world.loseResponses(true);
		expect((await world.up()).code).toBe("HOBO_REMOTE_PLACE_FAILED");
		expect((await world.offer(["status"])).message).toContain("not confirmed");
		world.loseResponses(false);
		expect((await world.up()).code).toBe("HOBO_OK");
		expect(world.mock.deploymentCount).toBe(1);
	});

	it("refuses new terms while an earlier deployment is unconfirmed", async () => {
		const world = await accepted();
		world.loseResponses(true);
		await world.up();
		world.clock.now += MINUTE;
		const next = await world.review();
		expect((await world.offer(next.accept)).code).toBe(
			"HOBO_OFFER_DEPLOYMENT_UNCONFIRMED",
		);
		expect((await world.offer(["withdraw"])).ok).toBe(true);
		expect((await world.offer(next.accept)).ok).toBe(true);
	});

	it("refuses a broker that cannot bind the offer before calling it", async () => {
		const world = await accepted({ supportsOfferBinding: false });
		expect((await world.up()).code).toBe("HOBO_UP_OFFER_BINDING_UNSUPPORTED");
		expect(world.calls).toEqual([]);
	});

	it.each([[[]], [["cloudflare"]]])(
		"refuses a trial on a broker that lists only %j, before calling it",
		async (trialCleanupProviders) => {
			const world = await accepted({ trialCleanupProviders });
			const refused = await world.up();
			expect(refused).toMatchObject({
				ok: false,
				code: "HOBO_UP_OFFER_TRIAL_NOT_REMOVABLE",
				data: { providers: ["netlify"] },
			});
			expect(refused.message).toContain("Nothing was deployed.");
			expect(world.calls).toEqual([]);
			const gate = await authorizeAcceptedOffer({ ...world, nowMs: NOW });
			if (gate.kind !== "authorized") throw new Error(gate.kind);
			expect(gate.offer.refuseTrial("local Yard", undefined)).toMatchObject({
				code: "HOBO_UP_OFFER_TRIAL_NOT_REMOVABLE",
				message: expect.stringContaining("records no trial"),
			});
			expect(
				gate.offer.refuseTrial(BROKER, ["cloudflare", "netlify"]),
			).toBeUndefined();
		},
	);

	it("still recovers a trial that a broker started before it stopped deleting trials", async () => {
		const world = await accepted();
		world.loseResponses(true);
		await world.up();
		world.loseResponses(false);
		world.stopDeletingTrials();
		expect((await world.up()).code).toBe("HOBO_OK");
		expect(world.mock.deploymentCount).toBe(1);
	});

	it("refuses to start a trial offer on every local path", async () => {
		const world = await accepted();
		const routes: BrokerAwareUpCommandDeps[] = [
			{},
			{ ownershipStore: world.runtime.store },
			{
				runtime: undefined,
				offerRuntime: world.runtime,
				approvedContainers: `sha256:${"a".repeat(64)}`,
			},
		];
		for (const route of routes)
			expect(await world.up([], undefined, {}, route)).toMatchObject({
				code: "HOBO_UP_OFFER_TRIAL_NOT_REMOVABLE",
				data: { providers: ["netlify"] },
			});
		expect(world.calls).toEqual([]);
	});
});

describe("comparing planned resources with an accepted offer", () => {
	it("allows the accepted products and refuses any other set", async () => {
		const world = await accepted();
		const gate = await authorizeAcceptedOffer({
			runtime: world.runtime,
			projectDir: world.projectDir,
			home: world.home,
			nowMs: NOW,
		});
		if (gate.kind !== "authorized") throw new Error(gate.kind);
		const site = {
			capability: "site",
			providerId: "netlify",
			productId: NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
		};
		expect(gate.offer.refusePlacement([site])).toBeUndefined();
		expect(
			gate.offer.refusePlacement([
				{ ...site, productId: "netlify.anonymous-static-site" },
			]),
		).toBeUndefined();
		for (const placed of [
			[],
			[site, site],
			[{ ...site, productId: "netlify.other/v1" }],
			[{ ...site, productId: undefined }],
			[{ ...site, providerId: "aws" }],
			[{ ...site, capability: "admin" }],
		])
			expect(gate.offer.refusePlacement(placed)?.code).toBe(
				"HOBO_UP_OFFER_PLACEMENT_CHANGED",
			);
	});
});

describe("changed terms", () => {
	const recipe = (mutation: string) => (dir: string) =>
		writeRecipe(dir, mutation);
	it.each([
		[
			"provider",
			recipe(
				"(r) => ({ ...r, yards: r.yards.map((y) => ({ ...y, yard: otherSite })), placements: r.placements.map((p) => ({ ...p, yard: otherSite })) })",
			),
		],
		[
			"quote validity",
			recipe(
				"(r) => ({ ...r, bootstrap: { ...r.bootstrap, offerTtlMs: r.bootstrap.offerTtlMs + 1 } })",
			),
		],
		[
			"credential custody",
			recipe(
				'(r) => ({ ...r, delivers: { ...r.delivers, credentialCustody: "plaintext" } })',
			),
		],
		[
			"persistence",
			recipe(
				'(r) => ({ ...r, delivers: { ...r.delivers, persistence: "persistent" } })',
			),
		],
		[
			"capability",
			async (dir: string) => {
				await writeRecipe(
					dir,
					'(r) => ({ ...r, placements: r.placements.map((p) => ({ ...p, capabilityRef: "page" })) })',
				);
				await writeBindle(dir, { page: "web" });
			},
		],
		[
			"claim count",
			recipe(
				"(r) => ({ ...r, placements: r.placements.map((p) => ({ ...p, claim: { ...p.claim, actionCount: 2 } })) })",
			),
		],
		[
			"topology",
			recipe(
				'(r) => ({ ...r, placements: r.placements.map((p) => ({ ...p, campId: "other" })) })',
			),
		],
	])("requires a fresh review when the %s changes", async (_name, mutate) => {
		const world = await accepted();
		await mutate(world.projectDir);
		const refusal = await world.up();
		expect(refusal).toMatchObject({
			ok: false,
			code: "HOBO_UP_OFFER_CHANGED",
			data: { offer: { offerDigest: world.digest } },
		});
		expect(refusal.message).toContain(world.digest);
		expect(world.calls).toEqual([]);
		expect(world.mock.deploymentCount).toBe(0);
		await writeRecipe(world.projectDir);
		await writeBindle(world.projectDir);
		expect((await world.up()).code).toBe("HOBO_OK");
	});

	it("requires a fresh review once the offer expires", async () => {
		const world = await accepted();
		world.clock.now += 15 * MINUTE;
		expect((await world.up()).code).toBe("HOBO_UP_OFFER_EXPIRED");
		expect((await world.offer(world.accept)).status).toBe("accepted");
		expect(world.calls).toEqual([]);
		const renewed = await world.review();
		expect(renewed.digest).not.toBe(world.digest);
		expect((await world.offer(renewed.accept)).ok).toBe(true);
		expect((await world.up()).code).toBe("HOBO_OK");
	});
});

describe("who may decide", () => {
	it("refuses an agent and leaves no decision", async () => {
		const world = await scenario();
		const { accept, decline } = await world.review();
		for (const args of [accept, decline, ["withdraw"]])
			expect(
				(await world.offer(args, { HOBO_AGENT_ID: "agent:builder" })).code,
			).toBe("HOBO_OFFER_UNAUTHORIZED");
		expect(await world.events()).toEqual([]);
	});

	it("refuses a different owner key and a deployment it signed", async () => {
		const world = await accepted();
		await writeFile(
			path.join(world.home, "claims/action-key"),
			Buffer.alloc(32, 7).toString("base64"),
		);
		world.clock.now += MINUTE;
		const other = await world.review();
		expect((await world.offer(other.accept)).code).toBe(
			"HOBO_OFFER_UNAUTHORIZED",
		);
		const pin = path.join(world.home, "claims/offer-owner.json");
		await rm(pin);
		pinOfferOwner(world.home, ownerOfferAuthority(world.home));
		expect((await world.up()).code).toBe("HOBO_UP_OFFER_CHANGED");
		await writeFile(
			pin,
			JSON.stringify({ subjectRef: "owner:other", publicKey: "bad" }),
		);
		expect((await world.up()).code).toBe("HOBO_OFFER_OWNER_UNKNOWN");
		expect(world.calls).toEqual([]);
	});

	it.each([
		[
			"another digest",
			(argv: string[]) => argv.with(5, `sha256:${"0".repeat(64)}`),
			"HOBO_OFFER_CHANGED",
		],
		[
			"a missing consent",
			(argv: string[]) => argv.slice(0, 6),
			"HOBO_OFFER_NOT_ACCEPTABLE",
		],
		["no digest", (argv: string[]) => argv.slice(0, 4), "HOBO_OFFER_USAGE"],
	])("does not accept with %s", async (_name, change, code) => {
		const world = await scenario();
		const { accept } = await world.review();
		expect((await world.offer(change(accept))).code).toBe(code);
		expect(await world.events()).toEqual([]);
	});

	it("records a decline of reviewed terms after the product evidence expires", async () => {
		const run = await scenario();
		const { decline } = await run.review();
		run.clock.now = Date.parse("2099-01-01T00:00:00.000Z");
		expect(await run.offer([RECIPE_ID])).toMatchObject({
			code: "HOBO_OFFER_RECIPE_UNAVAILABLE",
		});
		expect(await run.offer(decline)).toMatchObject({ ok: true });
	});

	it("blocks deployment after a decline until the owner withdraws it", async () => {
		const world = await scenario();
		const { decline, digest } = await world.review();
		expect(await world.offer(decline)).toMatchObject({
			status: "declined",
			data: { offerDigest: digest },
		});
		expect((await world.up()).code).toBe("HOBO_UP_OFFER_DECLINED");
		expect(world.calls).toEqual([]);
		await world.offer(["withdraw"]);
		expect((await world.up()).code).toBe("HOBO_OK");
	});
});

describe("the project and owner a decision belongs to", () => {
	it("prints commands that name the project and home", async () => {
		const world = await scenario();
		const { result } = await world.review();
		expect(result.message).toContain(
			`--cwd '${world.projectDir}' --home '${world.home}'`,
		);
	});

	it("keeps local paths out of what an agent is told", async () => {
		const world = await accepted();
		const agent = { HOBO_AGENT_ID: "agent-1" };
		world.clock.now += 20 * MINUTE;
		const refusals = [
			await world.up(undefined, undefined, agent),
			await world.offer(["status"], agent),
			await world.offer(["withdraw"], agent),
		];
		expect(refusals[0]?.code).toBe("HOBO_UP_OFFER_EXPIRED");
		const told = JSON.stringify(refusals);
		expect(told).not.toContain(world.home);
		expect(told).not.toContain(world.projectDir);
	});

	it("keeps projects with the same folder name apart", async () => {
		const world = await accepted();
		const parent = await tempHome("hobo-offer-sibling-");
		const twin = path.join(parent, path.basename(world.projectDir));
		await mkdir(twin);
		expect(
			await readOfferEvents({ home: world.home, projectDir: twin }),
		).toEqual([]);
		expect(await world.events()).toHaveLength(1);
	});

	it("restores a lost owner record when the owner withdraws again", async () => {
		const world = await accepted();
		await world.offer(["withdraw"]);
		await rm(path.join(world.home, "claims/offer-owner.json"));
		expect((await world.up()).code).toBe("HOBO_OFFER_OWNER_UNKNOWN");
		expect((await world.offer(["withdraw"])).ok).toBe(true);
		expect((await world.up()).code).toBe("HOBO_OK");
	});

	it("lets the owner withdraw an expired offer", async () => {
		const world = await accepted();
		world.clock.now += 20 * MINUTE;
		await world.offer(["withdraw"]);
		expect((await world.up()).code).toBe("HOBO_OK");
	});
});

describe("one deployment per accepted offer", () => {
	it("refuses another target after the first request", async () => {
		const world = await accepted();
		world.loseResponses(true);
		await world.up();
		const elsewhere = await world.up([
			"--broker",
			"https://other.example.com",
			"--anonymous",
		]);
		expect(elsewhere.remediation?.join()).toContain(
			`hobo offer withdraw --cwd '${world.projectDir}' --home '${world.home}'`,
		);
		expect(
			await world.up(["--broker", "https://other.example.com", "--anonymous"]),
		).toMatchObject({
			code: "HOBO_UP_OFFER_TARGET_CHANGED",
			data: { deployment: { target: BROKER } },
		});
		expect((await world.up([])).code).toBe("HOBO_UP_OFFER_TARGET_CHANGED");
	});

	it("refuses an earlier revision", async () => {
		const world = await accepted();
		expect((await world.up(["--rollback"])).code).toBe(
			"HOBO_UP_OFFER_REVISION_UNSUPPORTED",
		);
	});

	it("says when a repeated submission deployed nothing new", async () => {
		const world = await accepted();
		expect(await world.up()).toMatchObject({
			data: { existingDeployment: "no" },
		});
		const repeated = await world.up();
		expect(repeated).toMatchObject({ data: { existingDeployment: "yes" } });
		expect(repeated.message).toContain("were not deployed");
	});

	it("keeps the claim token when the broker does not confirm the terms", async () => {
		const world = await accepted();
		world.answerWith((placed) => ({ ...placed, providerIds: ["aws"] }));
		const refused = await world.up();
		expect(refused).toMatchObject({
			code: "HOBO_UP_OFFER_NOT_HONOURED",
			data: { claimToken: expect.stringContaining("claim_") },
		});
		const { deploymentId } = refused.data as { deploymentId: string };
		const sent = world.calls.length;
		expect((await world.up()).code).toBe("HOBO_UP_OFFER_NOT_HONOURED");
		expect(world.calls).toHaveLength(sent);
		expect((await world.offer(["status"])).data).toMatchObject({
			deployment: { deploymentId, outcome: "terms-not-confirmed" },
		});
	});

	it("warns that a recovered deployment may miss later changes", async () => {
		const world = await accepted();
		world.loseResponses(true);
		await world.up();
		world.loseResponses(false);
		const recovered = await world.up();
		expect(recovered).toMatchObject({
			ok: true,
			data: { existingDeployment: "possible" },
		});
		expect(recovered.message).toContain("were not deployed");
	});

	it("remembers the deployment after the offer is withdrawn and accepted again", async () => {
		const world = await accepted();
		await world.up();
		await world.offer(["withdraw"]);
		expect((await world.offer(world.accept)).message).toContain("(confirmed)");
		expect(
			(await world.up(["--broker", "https://other.example.com"])).code,
		).toBe("HOBO_UP_OFFER_TARGET_CHANGED");
	});

	it("refuses a second deployment id for the same offer", async () => {
		const world = await accepted();
		const first = await world.up();
		world.answerWith((placed) => ({ ...placed, deploymentId: "dep-other" }));
		expect(await world.up()).toMatchObject({
			code: "HOBO_UP_OFFER_NOT_HONOURED",
			data: {
				deploymentId: "dep-other",
				earlierDeploymentId: (first.data as { deploymentId: string })
					.deploymentId,
			},
		});
	});

	it("reports the second of two deployments that overlapping requests create", async () => {
		const world = await accepted();
		const bothPlaced = Promise.withResolvers<void>();
		let placed = 0;
		world.answerWith(async (result) => {
			placed += 1;
			const deploymentId = `dep-${placed}`;
			if (placed === 2) bothPlaced.resolve();
			await bothPlaced.promise;
			return { ...result, deploymentId };
		});
		const codes = (await Promise.all([world.up(), world.up()])).map(
			({ code }) => code,
		);
		expect(codes.toSorted()).toEqual(["HOBO_OK", "HOBO_UP_OFFER_NOT_HONOURED"]);
		expect((await world.up()).code).toBe("HOBO_UP_OFFER_NOT_HONOURED");
		expect(placed).toBe(2);
	});

	it("records the deployment before its agent registration, which can fail", async () => {
		const world = await accepted();
		const presenter = createCredentialPresenter();
		const result = await world.up(undefined, {
			...presenter,
			presentAnonymous: (input) => ({
				...presenter.presentAnonymous(input),
				metadata: { protocol: "auth.md", resource: "https://missing.example" },
			}),
		});
		expect(result.ok).toBe(false);
		expect(await world.offer(["status"])).toMatchObject({
			data: {
				deployment: {
					outcome: "confirmed",
					deploymentId: expect.any(String),
				},
			},
		});
	});

	it("asks the broker for the accepted Camp", async () => {
		const world = await scenario();
		await writeRecipe(
			world.projectDir,
			'(r) => ({ ...r, placements: r.placements.map((p) => ({ ...p, campId: "reports" })) })',
		);
		await world.offer((await world.review()).accept);
		expect((await world.up()).code).toBe("HOBO_OK");
		expect(world.camps).toEqual(["reports"]);
	});

	it("refuses a withdrawal dated before the offer", async () => {
		const world = await accepted();
		world.clock.now -= MINUTE;
		expect((await world.offer(["withdraw"])).code).toBe(
			"HOBO_OFFER_CLOCK_BEHIND",
		);
		expect(await world.events()).toHaveLength(1);
	});

	it("refuses a Camp the owner did not accept", async () => {
		const world = await accepted();
		expect(
			(await world.up(["--broker", BROKER, "--anonymous", "--camp", "other"]))
				.code,
		).toBe("HOBO_UP_OFFER_PLACEMENT_CHANGED");
		expect(world.calls).toEqual([]);
	});

	it("keeps the hold until every overlapping request is refused", async () => {
		const world = await accepted();
		const gate = await authorizeAcceptedOffer({ ...world, nowMs: NOW });
		if (gate.kind !== "authorized") throw new Error(gate.kind);
		const [first, second] = await Promise.all([
			gate.offer.requested(BROKER),
			gate.offer.requested(BROKER),
		]);
		await first.refused();
		world.clock.now += MINUTE;
		const next = await world.review();
		expect((await world.offer(next.accept)).code).toBe(
			"HOBO_OFFER_DEPLOYMENT_UNCONFIRMED",
		);
		await second.refused();
		expect((await world.offer(next.accept)).ok).toBe(true);
	});

	it("frees the target when a local run created nothing", async () => {
		const world = await accepted();
		const gate = await authorizeAcceptedOffer({ ...world, nowMs: NOW });
		if (gate.kind !== "authorized") throw new Error(gate.kind);
		await (await gate.offer.requested("local Yard", "local-1")).refused();
		expect((await world.up()).code).toBe("HOBO_OK");
	});

	it("reports an unsafe endpoint as nothing created, before any request", async () => {
		const { discovery } = createMockRemoteBrokerState({ brokerUri: BROKER });
		const sent: string[] = [];
		const client = createRemoteBrokerClient({
			brokerUri: BROKER,
			discovery: createBrokerDiscoveryClient({
				fixed: new Map([
					[
						BROKER,
						{ ...discovery, placeEndpoint: "https://elsewhere.example/place" },
					],
				]),
			}),
			fetchImpl: async (input) => {
				sent.push(String(input));
				return new Response("{}");
			},
		});
		await expect(client.createAnonymousSession()).rejects.toMatchObject({
			code: "HOBO_BROKER_ENDPOINT_UNSAFE",
			nothingCreated: true,
		});
		expect(sent).toEqual([]);
	});

	it("releases the hold when the broker created nothing", async () => {
		const world = await accepted();
		world.refuseSessions(true);
		expect((await world.up()).code).toBe("HOBO_ANON_SESSION_FAILED");
		world.clock.now += MINUTE;
		const next = await world.review();
		expect((await world.offer(next.accept)).ok).toBe(true);
	});
});

describe("recipes with unusual terms", () => {
	const requiring = (consent: string) =>
		`(r) => ({ ...r, bootstrap: { ...r.bootstrap, requiredConsents: [${JSON.stringify(consent)}] } })`;

	it("prints an accept command that keeps spaces in a consent", async () => {
		const world = await scenario();
		await writeRecipe(world.projectDir, requiring("share source"));
		const { accept } = await world.review();
		expect((await world.offer(accept)).message).toContain("accepted");
	});

	it("reviews an offer whose lifetime is beyond the calendar", async () => {
		const world = await scenario();
		await writeRecipe(
			world.projectDir,
			"(r) => ({ ...r, bootstrap: { ...r.bootstrap, offerTtlMs: Number.MAX_SAFE_INTEGER - Date.now() * 2 } })",
		);
		const { result } = await world.review();
		expect(result.message).toContain("Offer valid until: unavailable");
	});

	it("refuses a consent that a command line cannot list", async () => {
		const world = await scenario();
		await writeRecipe(world.projectDir, requiring("share source, logs"));
		expect((await world.offer([RECIPE_ID])).code).toBe(
			"HOBO_OFFER_CONSENT_UNSUPPORTED",
		);
	});
});

describe("offers the Bindle cannot fully describe", () => {
	it("names the resources instead of leaving them out", async () => {
		const world = await scenario();
		await writeBindle(world.projectDir, { site: "web", nightly: "schedule" });
		const refusal = await world.offer([RECIPE_ID]);
		expect(refusal.code).toBe("HOBO_OFFER_RESOURCES_UNCOVERED");
		expect(refusal.message).toContain("nightly (schedule)");
	});
});

describe("the composed CLI", () => {
	async function shipped(
		ownerAbsent: boolean,
		approvedContainers?: `sha256:${string}`,
	) {
		const world = await scenario();
		const cli = createComposedHoboCli({
			yardRuntime: world.runtime,
			requireRealExecution: true,
			ownerAbsent,
			...(approvedContainers && { approvedContainers }),
		});
		const run = async (args: readonly string[]) =>
			JSON.parse(
				(
					await cli.run([...args, "--json"], {
						cwd: world.projectDir,
					})
				).stdout,
			);
		const runbook = async (args: readonly string[]) => {
			const file = path.join(world.projectDir, "runbook.json");
			await writeFile(
				file,
				JSON.stringify({ name: "decide", steps: [{ verb: "offer", args }] }),
			);
			return run(["runbook", file]);
		};
		return { ...world, run, runbook };
	}

	it("never decides from a runbook", async () => {
		const world = await shipped(false);
		const { decline } = await world.review();
		await world.runbook(decline);
		expect(await world.events()).toHaveLength(0);
	});

	it("stops a declined deployment without cloud credentials", async () => {
		const world = await shipped(false);
		const { decline } = await world.review();
		await world.offer(decline);
		expect(
			await world.run([
				"up",
				"--broker",
				BROKER,
				"--anonymous",
				"--home",
				world.home,
			]),
		).toMatchObject({ ok: false, code: "HOBO_UP_OFFER_DECLINED" });
	});

	it("holds approved local containers to the owner's offer decision", async () => {
		const world = await shipped(false, `sha256:${"0".repeat(64)}`);
		const { decline } = await world.review();
		const up = () => world.run(["up", "--home", world.home]);
		expect((await up()).code).toBe("HOBO_LOCAL_APPROVAL_CHANGED");
		await world.offer(decline);
		expect((await up()).code).toBe("HOBO_UP_OFFER_DECLINED");
	});

	it("holds an agent's approved local containers to the offer declined in its session's home", async () => {
		const world = await shipped(true, `sha256:${"0".repeat(64)}`);
		const { decline } = await world.review();
		const otherHome = await tempHome("hobo-home-other-");
		const up = () => world.run(["up", "--home", otherHome]);
		vi.stubEnv("HOBO_HOME", world.home);
		expect((await up()).code).toBe("HOBO_LOCAL_APPROVAL_CHANGED");
		await world.offer(decline);
		expect((await up()).code).toBe("HOBO_UP_OFFER_DECLINED");
	});

	it("shows a decision to an agent but never lets it decide", async () => {
		const world = await shipped(true);
		const { accept, decline } = await world.review();
		await world.offer(decline);
		expect(
			await world.run(["offer", "status", "--home", world.home]),
		).toMatchObject({
			data: { decision: "declined" },
		});
		await world.runbook(accept);
		for (const args of [accept, decline, ["withdraw", "--home", world.home]])
			expect((await world.run(["offer", ...args])).code).toBe(
				"HOBO_OFFER_UNAUTHORIZED",
			);
		expect(await world.events()).toHaveLength(1);
	});

	it("previews an offer for an agent without creating an owner key", async () => {
		const world = await shipped(true);
		const preview = await world.run([
			"offer",
			RECIPE_ID,
			"--at",
			String(NOW),
			"--home",
			world.home,
		]);
		expect(preview).toMatchObject({ ok: true, status: "previewed" });
		expect(preview.data).not.toHaveProperty("offerDigest");
		expect(preview.data.offer).not.toHaveProperty("signature");
		const shown = JSON.stringify([preview.message, preview.data]);
		expect(shown).not.toContain(world.projectDir);
		expect(shown).not.toContain(world.home);
		expect(preview.message).toContain("Cost after the trial: unknown.");
		await mkdir(path.join(world.projectDir, "hobo.costs.json"));
		const unreadable = await world.run([
			"offer",
			RECIPE_ID,
			"--at",
			String(NOW),
			"--home",
			world.home,
		]);
		expect(unreadable.code).toBe("HOBO_OFFER_COSTS_INVALID");
		expect(unreadable.message).not.toContain(world.projectDir);
		expect(existsSync(path.join(world.home, "claims/action-key"))).toBe(false);
	});

	it("gives an agent a review command that shows the owner the same terms digest", async () => {
		const world = await shipped(true);
		const preview = await world.run([
			"offer",
			RECIPE_ID,
			"--at",
			String(NOW),
			"--home",
			world.home,
		]);
		const { ownerCommand } = preview.data.review as { ownerCommand: string };
		world.clock.now += MINUTE;
		const owned = await world.offer(
			ownerCommand.replaceAll("'", "").split(" ").slice(2),
		);
		const { termsDigest } = owned.data as { termsDigest: string };
		expect(termsDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
		expect(preview.data.termsDigest).toBe(termsDigest);
	});
});
