import { readFileSync } from "node:fs";
import type { EventEnvelope } from "@hobo/core";
import { parsePactDocument, verifyPact } from "@hobo/testing-contract-harness";
import { expect, it } from "vitest";
import {
	createStatusPageProjection,
	parseStatusScope,
	publishStatusPage,
	statusEnvelope,
} from "../src/index.js";

const pact = parsePactDocument(
	JSON.parse(
		readFileSync(
			new URL(
				"../contracts/pacts/status-page-projection.pact.json",
				import.meta.url,
			),
			"utf8",
		),
	),
);

type FoldRequest = {
	events: readonly Required<
		Pick<EventEnvelope, "type" | "streamId" | "seq" | "ts" | "project" | "data">
	>[];
};
type PublishRequest = {
	scope: Parameters<typeof parseStatusScope>[0];
	evaluatedAt: string;
	componentAllowlist: string[];
};

function publish(
	row: Parameters<typeof publishStatusPage>[0],
	{ scope, evaluatedAt, componentAllowlist }: PublishRequest,
) {
	const evaluate = { scope: parseStatusScope(scope), evaluatedAt };
	try {
		const { publishedEvent } = publishStatusPage(row, {
			componentAllowlist,
			evaluate,
		});
		return { status: 200, body: publishedEvent };
	} catch (cause) {
		if (!(cause instanceof TypeError)) throw cause;
		return { status: 400, body: { name: cause.name, message: cause.message } };
	}
}

it("the real projection and publish gate answer every recorded interaction", async () => {
	let rows: ReturnType<
		ReturnType<typeof createStatusPageProjection>["fold"]
	>["rows"] = {};
	const report = await verifyPact(pact, {
		name: "StatusPageProjection",
		handle({ method, path, body }) {
			switch (`${method} ${path}`) {
				case "POST /projections/status-page/fold": {
					const { events } = body as FoldRequest;
					({ rows } = createStatusPageProjection().fold(
						events.map(({ type, data, ...options }) =>
							statusEnvelope(type, data, options),
						),
					));
					return { status: 200, body: Object.values(rows)[0] };
				}
				case "POST /status-pages/project:shop/publish":
					return publish(rows["project:shop"], body as PublishRequest);
				default:
					throw new Error(`no route for ${method} ${path}`);
			}
		},
	});
	expect(report.failures).toEqual([]);
});
