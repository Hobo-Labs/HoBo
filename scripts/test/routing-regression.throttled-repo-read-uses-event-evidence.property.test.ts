import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { isPublicCaller } from "../ci/route-runner.mts";
import { SEED } from "./support/routing-regressions.ts";

it("#3501: a throttled repository read falls back to the event's own repository evidence instead of failing the route", async () => {
	const repository = {
		full_name: "Hobo-Labs/HoBo",
		id: 1274791462,
		owner: { id: 344805935 },
		disabled: false,
		archived: false,
	};
	const env = {
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		GITHUB_REPOSITORY_ID: "1274791462",
		GITHUB_REPOSITORY_OWNER_ID: "344805935",
		GITHUB_TOKEN: "token",
	};
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(403, 429),
			fc.boolean(),
			async (status, isPublic) => {
				const payload = {
					repository: {
						...repository,
						private: !isPublic,
						visibility: isPublic ? "public" : "private",
					},
				};
				const verdict = await isPublicCaller(
					env,
					async () => new Response(null, { status }),
					payload,
				);
				assert.equal(verdict, isPublic);
			},
		),
		{ seed: SEED + 28, numRuns: 20 },
	);
	assert.equal(
		await isPublicCaller(env, async () => new Response(null, { status: 500 }), {
			repository: { ...repository, private: false, visibility: "public" },
		}),
		false,
	);
});
