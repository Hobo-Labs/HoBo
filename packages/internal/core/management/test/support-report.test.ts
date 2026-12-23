import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	applicationAlerts,
	applicationStatus,
	SupportReports,
} from "../src/operations.js";
import { healthy, now } from "./support/application.js";

const day = 86_400_000;
const seeds = [
	"ghp_fakeCredential",
	"owner@example.org",
	"private-chat",
	"file-contents",
	"studio",
	"assistant",
];
const observed = {
	...healthy,
	name: "ghp_fakeCredential",
	revision: "owner@example.org",
	reachability: "unexpected-response" as const,
	backup: "failed" as const,
	services: [
		{
			name: "private-chat",
			state: "unhealthy" as const,
			dependsOn: [],
			recovery: "file-contents",
		},
	],
	logs: [
		{
			atMs: now,
			service: "private-chat",
			level: "error" as const,
			code: "file-contents",
		},
	],
	guides: [{ label: "private-chat", url: healthy.address }],
	stoppedCharges: [{ item: "file-contents", currency: "USD" }],
};
const status = applicationStatus(observed, now);
const alerts = applicationAlerts([observed], now);
const session = (
	allowed: () => boolean = () => true,
	scope = healthy.scope,
) => ({
	scope,
	authorize: async () => allowed(),
});

beforeEach(() => {
	vi.useFakeTimers({ now });
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("previews exactly what the owner can read, without seeded private values or any request", async () => {
	const request = vi.fn();
	vi.stubGlobal("fetch", request);
	const reports = new SupportReports();
	const report = await reports.preview(session(), status, alerts);
	if (!report) throw Error("missing report");
	expect(await reports.read(session(), report.reportId)).toEqual(report);
	expect(report).toMatchObject({
		state: "degraded",
		reachability: "unexpected-response",
		deleteAfterMs: now + day,
		faults: status.faults.map(({ reason, correlationId }) => ({
			reason,
			correlationId,
		})),
		alerts: [{ condition: "reachability" }, { condition: "backup" }],
	});
	expect(report).not.toHaveProperty("revision");
	for (const seed of seeds) expect(JSON.stringify(report)).not.toContain(seed);
	expect(request).not.toHaveBeenCalled();
	const versioned = await reports.preview(
		session(),
		applicationStatus(healthy, now),
		[],
	);
	expect(versioned?.revision).toBe(healthy.revision);
	expect(await reports.read(session(), report.reportId)).toBeUndefined();
});

it("refuses a second owner, another deployment and an owner who lost access", async () => {
	const reports = new SupportReports();
	let allowed = true;
	const owner = session(() => allowed);
	const report = await reports.preview(owner, status, alerts);
	if (!report) throw Error("missing report");
	const { reportId } = report;
	const second = session(() => false);
	const elsewhere = session(() => true, { ...healthy.scope, tenant: "other" });
	for (const intruder of [second, elsewhere]) {
		expect(await reports.preview(intruder, status, alerts)).toBeUndefined();
		expect(await reports.read(intruder, reportId)).toBeUndefined();
		expect(await reports.cancel(intruder, reportId)).toBe(false);
	}
	expect(await reports.read(owner, reportId)).toEqual(report);
	allowed = false;
	expect(await reports.read(owner, reportId)).toBeUndefined();
	expect(await reports.cancel(owner, reportId)).toBe(false);
	const broken = {
		scope: healthy.scope,
		authorize: async () => {
			throw Error("session store unavailable");
		},
	};
	expect(await reports.read(broken, reportId)).toBeUndefined();
});

it("erases a report on cancellation and at its retention deadline", async () => {
	const reports = new SupportReports();
	const first = await reports.preview(session(), status, alerts);
	if (!first) throw Error("missing report");
	expect(await reports.cancel(session(), "0".repeat(24))).toBe(false);
	expect(await reports.cancel(session(), first.reportId)).toBe(true);
	expect(await reports.read(session(), first.reportId)).toBeUndefined();
	expect(vi.getTimerCount()).toBe(0);
	const second = await reports.preview(session(), status, alerts);
	if (!second) throw Error("missing report");
	vi.advanceTimersByTime(day - 1);
	expect(await reports.read(session(), second.reportId)).toEqual(second);
	vi.setSystemTime(second.deleteAfterMs);
	expect(await reports.read(session(), second.reportId)).toBeUndefined();
	await reports.preview(session(), status, alerts);
	vi.advanceTimersByTime(day);
	expect(vi.getTimerCount()).toBe(0);
});
