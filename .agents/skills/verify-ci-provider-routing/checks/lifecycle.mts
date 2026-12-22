import assert from "node:assert/strict";
import {
	parseProviderSettings,
	updateProviderSettings,
} from "../../../../packages/internal/providers/ci/gh-actions/src/provider-settings.ts";
import { buildRunnerIntegration } from "../../../../packages/internal/providers/ci/gh-actions/src/runner-integrations.ts";
import { selectProvider } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-routing.ts";

const entries = [
	buildRunnerIntegration("boat", { id: "first", runsOn: ["boat-small"] }),
	buildRunnerIntegration("boat", { id: "second", runsOn: ["boat-large"] }),
	buildRunnerIntegration("depot"),
];
const settings = parseProviderSettings();
const queue = new Set([JSON.stringify(settings)]);
let transitions = 0;
for (const stored of queue) {
	const current = parseProviderSettings(stored);
	const edits = [
		...["boat", "depot"].map((disconnect) => ({ disconnect })),
		...entries.flatMap((entry, index) =>
			["unassigned", "paused", "private", "public"].map((mode) => ({
				integration: { ...entry, enabled: mode !== "paused" },
				routing:
					mode === "unassigned"
						? null
						: {
								repositoryIds: [101],
								priority: index + 1,
								publicRepositories: mode === "public",
							},
			})),
		),
	];
	for (const edit of edits) {
		const updated = updateProviderSettings(current, JSON.stringify(edit));
		const serialized = JSON.stringify(updated);
		queue.add(serialized);
		transitions++;
		const removed = "disconnect" in edit ? edit.disconnect : undefined;
		for (const entry of entries) {
			const was = current.integrations.find((x) => x.id === entry.id);
			const before = current.routing.find((x) => x.id === entry.id);
			const after = updated.integrations.find((x) => x.id === entry.id);
			const rules = updated.routing.filter((x) => x.id === entry.id);
			if ("integration" in edit && entry.id === edit.integration.id) {
				assert.deepEqual(after, edit.integration);
				assert.equal(updated.disconnected.includes(entry.provider), false);
				assert.equal(rules.length, Number(!!edit.routing));
				assert.equal(
					rules[0]?.publicRepositories,
					edit.routing?.publicRepositories,
				);
			} else if (removed === entry.provider) {
				assert.equal(after, undefined);
				assert.equal(rules.length, 0);
				assert(updated.disconnected.includes(removed));
			} else {
				assert.deepEqual(after, was);
				assert.deepEqual(rules, before ? [before] : []);
			}
		}
	}
	for (const hidden of [true, false]) {
		const expected = entries.find(
			(entry) =>
				current.integrations.some((x) => x.id === entry.id && x.enabled) &&
				current.routing.some(
					(p) => p.id === entry.id && (hidden || p.publicRepositories),
				),
		);
		const result = selectProvider(
			current,
			{
				id: 1,
				repository: {
					id: 101,
					private: hidden,
					owner: { type: "Organization" },
				},
			},
			"org/repo",
			new URLSearchParams(),
		);
		assert.equal(result?.runner, expected?.runsOn[0]);
	}
}
console.log(
	"PASS",
	queue.size,
	"reachable serialized settings states,",
	transitions,
	"transitions",
);
