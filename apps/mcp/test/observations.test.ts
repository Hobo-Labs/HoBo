import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { parseObservationPage } from "../src/_generated/cue/mcp_observations/parse.js";
import { restrictMonitoring } from "../src/monitoring.js";
import type { ObservationProjection } from "../src/observations.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

const source = "governance-drift";
const row = {
	seq: 1,
	evidence: "a".repeat(64),
	observedAtMs: 1000,
	state: "healthy",
} as const;
function setup(projection: ObservationProjection) {
	const clock = vi.fn(() => 1000);
	const isCurrent = vi.fn(() => true);
	const run = vi.fn(async () => ({ exitCode: 0, stdout: "{}", stderr: "" }));
	const server = createHoboMcpServer({
		cli: { ...createHoboCli(), run },
		clock,
		projections: { [source]: projection },
	});
	const grant = authGranting([
		"deploy",
		"governance-audit",
		"governance-budget",
		source,
	]);
	const auth = restrictMonitoring(grant, {
		profile: "governance-observer",
		cwd: "/yard",
		camp: "prod",
		isCurrent,
	});
	return { server, auth, grant, clock, isCurrent, run };
}
it("lists only granted installed sources and binds cursors to the grant, source and expiry", async () => {
	const read = vi.fn<ObservationProjection>(async ({ after }) => ({
		rows: [{ ...row, seq: after + 1 }],
		more: after === 0,
	}));
	const { server, auth, grant, clock, run } = setup(read);
	expect(server.authorizedTools(auth)).toEqual([
		"deploy",
		source,
		"governance-audit",
	]);
	expect(server.listTools().some((t) => t.name === source)).toBe(false);
	expect((await server.callTool(source, {}, grant)).ok).toBe(false);
	const first = parseObservationPage(
		(await server.callTool(source, {}, auth)).output,
	);
	expect(first.complete).toBe(false);
	expect(read).toHaveBeenCalledWith(
		expect.objectContaining({
			camp: "prod",
			cwd: "/yard",
			tenant: "acme",
			subject: auth.subject,
			limit: 25,
			after: 0,
		}),
	);
	const cursor = first.cursor ?? "";
	const args = [cursor];
	const next = parseObservationPage(
		(await server.callTool(source, { args }, auth)).output,
	);
	expect(next.complete).toBe(true);
	expect(next.rows?.[0]?.seq).toBe(2);
	expect(
		(await server.callTool(source, { args: [cursor.replace(/^1/, "2")] }, auth))
			.code,
	).toBe("MCP_CURSOR_INVALID");
	expect((await server.callTool("governance-audit", { args }, auth)).ok).toBe(
		false,
	);
	expect((await server.callTool(source, { args }, setup(read).auth)).ok).toBe(
		false,
	);
	clock.mockReturnValue(61000);
	expect((await server.callTool(source, { args }, auth)).code).toBe(
		"MCP_CURSOR_INVALID",
	);
	expect(run).not.toHaveBeenCalled();
	expect(read).toHaveBeenCalledTimes(2);
});
it("projects only decisions for this grant and omits identifiers and raw payloads", async () => {
	const { server, auth } = setup(async () => ({ rows: [], more: false }));
	await server.callTool("deploy", { args: ["rollback", "private"] }, auth);
	await server.callTool("deploy", { args: ["status"] }, auth);
	const result = await server.callTool("governance-audit", {}, auth);
	const page = parseObservationPage(result.output);
	expect(page.rows?.map((r) => r.state)).toEqual(["denied", "allowed"]);
	expect(JSON.stringify(page)).not.toContain(auth.subject);
	expect(JSON.stringify(page)).not.toContain("private");
	const other = setup(async () => ({ rows: [], more: false })).auth;
	expect(
		parseObservationPage(
			(await server.callTool("governance-audit", {}, other)).output,
		).rows,
	).toEqual([]);
});
it("rejects invalid, over-budget and unscoped projections", async () => {
	for (const rows of [
		[{ ...row, actor: "private" }],
		[row, row],
		Array.from({ length: 26 }, (_, index) => ({ ...row, seq: index + 1 })),
	]) {
		const { server, auth } = setup(async () => ({ rows, more: false }));
		expect((await server.callTool(source, {}, auth)).code).toBe(
			"MCP_INVALID_PROJECTION",
		);
		expect((await server.callTool(source, { cwd: "/other" }, auth)).ok).toBe(
			false,
		);
	}
});
it("honors cancellation and rechecks authorization after projection", async () => {
	const cancel = new AbortController();
	const { server, auth, isCurrent } = setup(async () => {
		cancel.abort();
		isCurrent.mockReturnValue(false);
		return { rows: [row], more: false };
	});
	expect(
		(await server.callTool(source, {}, auth, { signal: cancel.signal })).ok,
	).toBe(false);
	expect(server.listTools(auth)).toEqual([]);
});
it("limits reads per principal", async () => {
	const { server, auth } = setup(async () => ({ rows: [], more: false }));
	for (let i = 0; i < 10; i++)
		expect((await server.callTool(source, {}, auth)).ok).toBe(true);
	expect((await server.callTool(source, {}, auth)).code).toBe(
		"MCP_RATE_LIMITED",
	);
});
