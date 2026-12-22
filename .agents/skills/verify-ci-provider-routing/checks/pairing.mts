import assert from "node:assert/strict";
import { providerPairing } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-pairing.ts";
const origin = "https://relay.example";
for (const start of [0, 119999, 120000])
	for (const wait of [0, 1, 120000]) {
		let clock = 0;
		const handle = providerPairing(
			origin,
			async () => {
				clock += wait;
				return {
					accountId: "one",
					installationIds: [1],
					scopes: ["policy:read"],
				};
			},
			() => clock,
		);
		const login = await handle(
			new Request(origin + "/ci/providers/login", {
				method: "POST",
				headers: { origin, "x-hobo-owner-control": "1" },
			}),
		);
		assert(login instanceof Response);
		const { code } = await login.json();
		clock = start;
		const approve = () =>
			handle(
				new Request(origin + "/ci/providers/pair", {
					method: "POST",
					headers: { authorization: "Bearer test", "x-hobo-pair": code },
				}),
			);
		const result = await approve();
		assert(result instanceof Response);
		assert.equal(
			result.status,
			start + wait < 120000 ? 204 : 410,
			"approval time " + (start + wait),
		);
		const replay = await approve();
		assert(replay instanceof Response);
		assert.equal(replay.status, 410);
	}
console.log(
	"PASS one-use pairing at authentication completion across nine clock schedules",
);
