import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	CapabilityMatrixError,
	type CapabilityMatrixInput,
	generateCapabilityMatrix,
	parseCapabilityMatrix,
	validateCapabilityMatrix,
} from "../src/index.js";
import {
	BRIDGE,
	DAY,
	definition,
	EXPIRING,
	implementation,
	matrixInput,
	NEON,
	NOW,
	trustEvidenceFor,
	UNPROVEN,
} from "./fixtures.js";

const pact = JSON.parse(
	readFileSync(
		new URL(
			"../contracts/pacts/capability-matrix-report.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);

const postgresOnPaas = (
	id: string,
	providerId: string,
	realization: "native" | "pack" | "bridge",
	sponsorExposureMinorUnits = 0,
) =>
	definition({
		id,
		providerId,
		implementsProfiles: [implementation("data.postgres/v1", realization)],
		runtimeModels: ["paas"],
		sponsorExposureMinorUnits,
	});

const sponsored = postgresOnPaas(
	"sponsored.postgres/v1",
	"sponsor-partner",
	"native",
	500,
);
const definitions = [
	NEON,
	postgresOnPaas("hobo.pack-postgres/v1", "hobo-packs", "pack"),
	postgresOnPaas(BRIDGE.id, BRIDGE.providerId, "bridge"),
	postgresOnPaas("hobo.operated-postgres/v1", "hobo-substrate", "native"),
	sponsored,
	definition({
		id: "bridge.queue-over-topic/v1",
		providerId: "bridge-partner",
		implementsProfiles: [implementation("queue.fifo/v1", "bridge")],
		runtimeModels: ["wasm"],
	}),
	EXPIRING,
	UNPROVEN,
];
const catalog = matrixInput({
	definitions,
	trustEvidence: trustEvidenceFor(
		definitions.map((entry) => ({
			definition: entry,
			expiresAt: NOW + (entry === EXPIRING ? 2 : 30) * DAY,
			sponsorBacked: entry === sponsored,
		})),
	),
});

type Request = {
	method: string;
	path: string;
	body: Parameters<typeof parseCapabilityMatrix>[0] & {
		evaluatedAtMs: number;
		definitions: CapabilityMatrixInput["definitions"];
	};
};

function answer({ method, path, body }: Request) {
	const { pathname, searchParams } = new URL(path, "http://matrix.invalid");
	const nowMs = Number(searchParams.get("evaluatedAtMs") ?? NOW);
	const [, , resource, ...key] = pathname.split("/");
	switch (`${method} ${resource ?? ""}`) {
		case "POST ":
			return {
				status: 200,
				body: generateCapabilityMatrix({
					...catalog,
					definitions: body.definitions,
					nowMs: body.evaluatedAtMs,
				}),
			};
		case "GET cells": {
			const cell = generateCapabilityMatrix({ ...catalog, nowMs }).cells.find(
				(candidate) => candidate.key === key.join("/"),
			);
			return { status: cell === undefined ? 404 : 200, body: cell };
		}
		case "GET validation":
			return {
				status: 200,
				body: validateCapabilityMatrix(
					generateCapabilityMatrix({ ...catalog, nowMs }),
				),
			};
		case "POST parse":
			try {
				return { status: 200, body: parseCapabilityMatrix(body) };
			} catch (cause) {
				if (!(cause instanceof CapabilityMatrixError)) throw cause;
				return { status: 422, body: { code: cause.code, path: cause.path } };
			}
		default:
			throw new Error(`no route for ${method} ${path}`);
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toMatchObject(response);
});
