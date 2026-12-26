import { expect, it } from "vitest";
import pact from "../contracts/pacts/trails-boundary.pact.json" with {
	type: "json",
};
import {
	createContractAssertedTrailFixtures,
	identityContinuousTrail,
	TrailRunner,
} from "../src/index.js";

type Interaction = (typeof pact.interactions)[number];

const DUAL_ORACLE_NOT_READY = "the dual oracle is not ready";

function answer({ request, providerStates }: Interaction) {
	const { identity, runner: ready } = createContractAssertedTrailFixtures();
	const runner = providerStates?.some(
		({ name }) => name === DUAL_ORACLE_NOT_READY,
	)
		? new TrailRunner({
				tenant: "tenant-dev",
				target: "local-dev",
				dualOracleReady: false,
			})
		: ready;
	const trail = identityContinuousTrail();
	switch (`${request.method} ${request.path}`) {
		case "POST /trails/can-trail": {
			expect(request.body?.trailId).toBe(trail.id);
			const plan = runner.plan(trail);
			expect(plan.dryRun).toBe(request.body?.dryRun);
			return { status: 200, body: plan.canTrail };
		}
		case "GET /trails/status":
			runner.plan(trail);
			return {
				status: 200,
				body: {
					run: runner.service.snapshot(),
					identity: {
						trailId: identity.trail.id,
						bindleConfigRequired: identity.bindleConfigRequired,
						continuousDefault: identity.canMigrate.evidence.continuousDefault,
						dualOracleOk: identity.fixtures.dualOracleOk,
					},
				},
			};
		default:
			throw new Error(`unrecorded request ${request.method} ${request.path}`);
	}
}

it.each(pact.interactions)("$description", (interaction) => {
	expect(answer(interaction)).toMatchObject(interaction.response);
});
