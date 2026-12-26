import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import pact from "../contracts/pacts/management-surface.pact.json" with {
	type: "json",
};
import {
	connectionCreate,
	createManagementContext,
	projectCredentialAudit,
	projectDeploymentView,
	projectYardSnapshot,
	stationInit,
} from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "hobo-management-pact-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Request = Readonly<{
	path: string;
	body?: Readonly<{
		name?: string;
		tenant?: string;
		provider?: string;
		stationId?: string;
		alias?: string;
	}>;
	query?: Readonly<{ stationId: string }>;
}>;

function answers(request: Request) {
	const ctx = createManagementContext({
		hoboHome: mkdtempSync(join(root, "home-")),
	});
	const { body, query } = request;
	const connect = (input = body) =>
		connectionCreate(ctx, { ...input, provider: input?.provider ?? "" });
	const states = new Map([
		[
			"the station station:local exists",
			() => stationInit(ctx, { name: "local" }),
		],
		["the connection conn-1 exists", () => connect({ provider: "asana" })],
	]);
	const calls = new Map([
		["/management/station/init", async () => stationInit(ctx, body)],
		["/management/yard/snapshot", async () => projectYardSnapshot(ctx, query)],
		["/management/connection/create", async () => connect()],
		["/management/deployments/view", () => projectDeploymentView(ctx)],
		["/management/audit/credentials", () => projectCredentialAudit(ctx)],
	]);
	return {
		given: (state: string) => states.get(state)?.(),
		call: calls.get(request.path),
	};
}

it.each(pact.interactions)(
	"$description",
	async ({ providerStates, request, response }) => {
		const { given, call } = answers(request);
		for (const { name } of providerStates) expect(given(name)?.ok).toBe(true);
		const answer = JSON.stringify(await call?.());
		expect(
			JSON.parse(answer.replace(/conn_[0-9a-f]{16}/gu, "conn-1")),
		).toMatchObject(response.body);
	},
);
