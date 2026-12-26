import { readFileSync } from "node:fs";
import { parsePactDocument, verifyPact } from "@hobo/testing-contract-harness";
import { afterAll, expect, it } from "vitest";
import {
	createRivetRuntimeHost,
	RivetLeaseConflictError,
} from "../src/index.js";

const pact = parsePactDocument(
	JSON.parse(
		readFileSync(
			new URL("../contracts/runtime-rivet-boundary.pact.json", import.meta.url),
			"utf8",
		),
	),
);

const { actors, journal } = createRivetRuntimeHost({
	tenantId: "acme",
	campId: "prod",
	journalPath: ":memory:",
});
afterAll(() => journal.close());

type Options = Parameters<typeof createRivetRuntimeHost>[0];
type ActorCommand = Parameters<typeof actors.accept>[0];

async function ensure(identity: Pick<Options, "tenantId" | "campId" | "mode">) {
	const runtime = createRivetRuntimeHost({
		...identity,
		journalPath: ":memory:",
	});
	try {
		return await runtime.host.ensure({ hoboHome: "", env: {} });
	} finally {
		runtime.journal.close();
	}
}

function acquire(key: string, holderId: string) {
	try {
		const lease = actors.acquire(key, { holderId });
		return {
			status: 200,
			body: { ...lease, fenceToken: lease.fenceToken.toString() },
		};
	} catch (cause) {
		if (!(cause instanceof RivetLeaseConflictError)) throw cause;
		return { status: 409, body: { name: cause.name } };
	}
}

it("the real Rivet runtime host answers every recorded interaction", async () => {
	const report = await verifyPact(pact, {
		name: "RuntimeRivetBoundary",
		async handle({ method, path, body }) {
			switch (`${method} ${path}`) {
				case "POST /runtime-host/ensure":
					return { status: 200, body: await ensure(body as Options) };
				case "POST /actors/acquire": {
					const { key, holderId } = body as { key: string; holderId: string };
					return acquire(key, holderId);
				}
				case "POST /actors/command":
					return { status: 200, body: actors.accept(body as ActorCommand) };
				default:
					throw new Error(`no route for ${method} ${path}`);
			}
		},
	});
	expect(report.failures).toEqual([]);
});
