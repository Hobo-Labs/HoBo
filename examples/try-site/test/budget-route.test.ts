import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { defineStation } from "@hobo/stations/yard";
import { AlchemyContext } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { beforeAll, expect, it } from "vitest";
import { routeCheckout } from "../budget-route.js";
import { checkoutApplication } from "../checkout/application.js";
import {
	CheckoutCleanupError,
	checkoutStack,
	withCheckoutDeployments,
} from "../checkout-deployment.js";
import { TeamService, teamCheckout, teamYard } from "./fixtures/team-yard.js";

beforeAll(async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-checkout-auth-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = directory;
	return async () => {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		await rm(directory, { recursive: true, force: true });
	};
});

it("deploys the checkout Bindle through a team Yard, stops forwarding over budget, and releases its endpoint", async () => {
	await import("../checkout/cloudflare-worker.js");
	const requests: string[] = [];
	const team = teamYard(checkoutApplication, (request) =>
		requests.push(`${request.method} ${new URL(request.url).pathname}`),
	);
	const station = defineStation("checkout", { yards: [team] });
	const endpoint = await withCheckoutDeployments(
		station.yards,
		async (deployments) => {
			const [deployment] = deployments;
			if (!deployment) throw new Error("Missing checkout deployment");
			expect(deployment.yard).toBe(team);
			expect(deployment.resourceType).toBe(TeamService.Type);
			const log: string[] = [];
			await routeCheckout(deployments, (line) => log.push(line));
			expect(requests).toEqual([
				"HEAD /checkout",
				"GET /checkout",
				"GET /checkout",
			]);
			expect(log.filter((line) => line.includes("Upstream"))).toEqual([
				`  Upstream ${deployment.endpoint.href}`,
				`  Upstream ${deployment.endpoint.href}`,
			]);
			expect(log.filter((line) => line.includes("GET /checkout"))).toEqual([
				`  GET /checkout -> 200 Hello from ${deployment.endpoint.host}!`,
				`  GET /checkout -> 200 Hello from ${deployment.endpoint.host}!`,
				"  GET /checkout -> 503 budget-exhausted",
			]);
			return deployment.endpoint;
		},
	);
	await expect(fetch(endpoint)).rejects.toThrow();
});

it("can retry destruction using the private state and stage from a failed teardown", async () => {
	let attempts = 0;
	const yard = configureYard({
		name: "Interrupted",
		mappings: teamCheckout.mappings,
		providers: () =>
			Provider.succeed(TeamService, {
				reconcile: () => Effect.succeed({ url: "http://127.0.0.1" }),
				delete: () =>
					++attempts === 1
						? Effect.die(new Error("local deletion interrupted"))
						: Effect.void,
			}),
	});
	const result = await withCheckoutDeployments(
		[yard],
		async () => undefined,
	).catch((error: Error) => error);
	if (!(result instanceof CheckoutCleanupError))
		throw new Error("Expected a cleanup error with recovery state");
	try {
		expect(result.stage).toMatch(/^demo-/u);
		expect(result.message).toContain(result.stateDirectory);
		expect(result.message).toContain(result.stage);
		expect(await readdir(result.stateDirectory)).toContain("state");
		expect((await stat(result.stateDirectory)).mode & 0o077).toBe(0);
		await Effect.runPromise(
			Effect.gen(function* () {
				const removal = yield* Alchemist.plan({
					stack: checkoutStack(yard),
					operation: "destroy",
					stage: result.stage,
					dev: true,
				});
				yield* Alchemist.apply(removal);
			}).pipe(
				Effect.scoped,
				Effect.provideService(AlchemyContext, {
					dotAlchemy: result.stateDirectory,
					dev: true,
					adopt: false,
					updateStateStore: false,
				}),
				Effect.provide(Alchemist.layer()),
			),
		);
		expect(attempts).toBe(2);
	} finally {
		await rm(result.stateDirectory, { recursive: true, force: true });
	}
});
