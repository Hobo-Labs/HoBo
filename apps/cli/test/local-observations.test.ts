import { create } from "@bufbuild/protobuf";
import { PromotionRecordSchema, PromotionState } from "@hobo/cd-core";
import { createHoboCli } from "@hobo/commands";
import { createHoboMcpServer } from "@hobo/mcp";
import { expect, it, vi } from "vitest";
import {
	type LocalDeploymentReceipt,
	LocalDeploymentReceiptSchema,
} from "../src/_generated/composition_pb.js";
import {
	createDeploymentRecords,
	type DeploymentRecordSources,
} from "../src/deployment-records.js";
import {
	createLocalObservationProjections,
	type LocalObservationHost,
	localMonitoringAuth,
	monitorTargetOf,
} from "../src/local-observations.js";
import { handleMcpMessage, localOperatorAuth } from "../src/mcp-stdio.js";

const projectDir = "/work/shop";
const receipt = create(LocalDeploymentReceiptSchema, {
	leaseId: "lease-1",
	pid: 4242,
	primaryUrl: "http://127.0.0.1:4100/",
});
const promotions = [
	[PromotionState.FAILED, "2026-12-17T10:02:00Z", "p-2"],
	[PromotionState.PROMOTED, "2026-12-17T10:01:00Z", "p-1"],
	[PromotionState.ROLLING_OUT, "2026-12-17T10:03:00Z", "p-3"],
	[PromotionState.PROMOTED, "not a time", "p-4"],
] as const;

interface Sources {
	readonly yard?: DeploymentRecordSources["yard"];
	readonly deployment?: () => Promise<LocalDeploymentReceipt | undefined>;
	readonly condition?: DeploymentRecordSources["condition"];
	readonly promotions?: DeploymentRecordSources["promotions"];
}

function host(overrides: Sources = {}) {
	return createLocalObservationProjections(hostDeps(overrides));
}

function hostDeps(overrides: Sources = {}): LocalObservationHost {
	return {
		projectDir,
		deploymentId: "shop",
		now: () => 1_800_000_000_000,
		records: createDeploymentRecords({
			yard: overrides.yard ?? (async () => undefined),
			local: overrides.deployment ?? (async () => receipt),
			condition:
				overrides.condition ??
				(async ({ pid }) => ({ state: pid === 4242 ? "running" : "stopped" })),
			promotions:
				overrides.promotions ??
				(async () =>
					promotions.map(([state, requestedAt, promotionId]) =>
						create(PromotionRecordSchema, {
							state,
							requestedAt,
							promotionId,
							buildId: `f-${promotionId}`,
						}),
					)),
		}),
	};
}

function request(after = 0, limit = 25) {
	return {
		principal: { kind: "user", id: "local-operator" },
		grantVersion: "v",
		tenant: "local",
		subject: "local-operator",
		camp: "local",
		cwd: projectDir,
		after,
		limit,
		signal: new AbortController().signal,
	};
}

it("reports the local lease's liveness, and no row without a deployment", async () => {
	const health = host()["monitoring-health"];
	expect(await health?.(request())).toEqual({
		rows: [
			expect.objectContaining({
				seq: 1,
				state: "healthy",
				metric: "health",
				observedAtMs: 1_800_000_000_000,
			}),
		],
		more: false,
	});
	const stopped = host({
		condition: async () => ({ state: "quarantined", reason: "", commands: [] }),
	})["monitoring-health"];
	expect((await stopped?.(request()))?.rows[0]?.state).toBe("unhealthy");
	const none = host({ deployment: async () => undefined })["monitoring-health"];
	expect(await none?.(request())).toEqual({ rows: [], more: false });
});

it("reads health without opening the Yard or CD journal and surfaces a local failure", async () => {
	const journal = vi.fn(async () => {
		throw new Error("journal locked");
	});
	const sources = { yard: journal, promotions: journal };
	const health = host(sources)["monitoring-health"];
	expect((await health?.(request()))?.rows[0]?.state).toBe("healthy");
	const unreadable = host({
		...sources,
		deployment: async () => {
			throw new Error("unreadable lease");
		},
	});
	await expect(unreadable["monitoring-health"]?.(request())).rejects.toThrow(
		"unreadable lease",
	);
	expect(journal).not.toHaveBeenCalled();
});

it("orders releases by request time, pages them and keeps only failures as incidents", async () => {
	const projections = host();
	const releases = await projections["monitoring-releases"]?.(request(0, 2));
	expect(releases?.rows.map((row) => row.state)).toEqual(["healthy", "failed"]);
	expect(releases?.more).toBe(true);
	const rest = await projections["monitoring-releases"]?.(request(2, 2));
	expect(rest).toEqual({
		rows: [expect.objectContaining({ seq: 3, state: "running" })],
		more: false,
	});
	const incidents = await projections["monitoring-incidents"]?.(request());
	expect(incidents?.rows).toEqual([
		expect.objectContaining({ state: "failed", severity: "error" }),
	]);
});

it("lists the running local lease among the deployments by its start time", async () => {
	const started = create(LocalDeploymentReceiptSchema, {
		...receipt,
		startedAt: "2026-12-17T10:02:30Z",
	});
	const releases = await host({ deployment: async () => started })[
		"monitoring-releases"
	]?.(request());
	expect(releases?.rows.map((row) => [row.seq, row.state])).toEqual([
		[1, "healthy"],
		[2, "failed"],
		[3, "healthy"],
		[4, "running"],
	]);
	expect(releases?.rows[2]).toMatchObject({
		metric: "deployment",
		observedAtMs: Date.parse("2026-12-17T10:02:30Z"),
	});
	const stopped = await host({
		deployment: async () => started,
		condition: async () => ({ state: "stopped" }),
	})["monitoring-releases"]?.(request());
	expect(stopped?.rows[2]?.state).toBe("unhealthy");
	const incidents = await host({ deployment: async () => started })[
		"monitoring-incidents"
	]?.(request());
	expect(incidents?.rows).toHaveLength(1);
});

function yardHistory(
	status: "deployed" | "rejected",
	lifecycle: "provisioned" | "destroyed",
): DeploymentRecordSources["yard"] {
	return async (deploymentId) => ({
		recordedAt: "2026-12-17T10:00:30Z",
		view: {
			deploymentId,
			status,
			decisions: [],
			resources: { service: lifecycle },
		},
		topology: undefined,
	});
}

it("lists a Yard deployment among the releases and a rejected one as an incident", async () => {
	const none = {
		promotions: async () => [],
		deployment: async () => undefined,
	};
	const deployed = await host({
		...none,
		yard: yardHistory("deployed", "provisioned"),
	})["monitoring-releases"]?.(request());
	expect(deployed?.rows).toEqual([
		expect.objectContaining({
			seq: 1,
			state: "healthy",
			metric: "deployment",
			observedAtMs: Date.parse("2026-12-17T10:00:30Z"),
		}),
	]);
	const destroyed = await host({
		...none,
		yard: yardHistory("deployed", "destroyed"),
	})["monitoring-releases"]?.(request());
	expect(destroyed?.rows[0]?.state).toBe("resolved");
	const rejected = host({
		...none,
		yard: yardHistory("rejected", "provisioned"),
	});
	expect((await rejected["monitoring-incidents"]?.(request()))?.rows).toEqual([
		expect.objectContaining({ state: "failed", severity: "error" }),
	]);
	expect((await rejected["monitoring-health"]?.(request()))?.rows).toEqual([]);
});

it("refuses reads for another project and surfaces an unavailable journal", async () => {
	const projections = host({
		promotions: async () => {
			throw new Error("journal locked");
		},
	});
	await expect(
		projections["monitoring-health"]?.({ ...request(), cwd: "/elsewhere" }),
	).rejects.toThrow("outside the monitored project");
	await expect(projections["monitoring-releases"]?.(request())).rejects.toThrow(
		"journal locked",
	);
	expect(() =>
		createLocalObservationProjections({ ...hostDeps(), projectDir: "shop" }),
	).toThrow("absolute");
});

it("serves only read-only monitoring tools to the monitor grant", async () => {
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: host(),
	});
	const auth = localMonitoringAuth(localOperatorAuth({}), {
		cwd: projectDir,
		camp: "local",
	});
	const listed = await handleMcpMessage(
		server,
		auth,
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	);
	const named = (name: string) => expect.objectContaining({ name });
	expect(listed?.result).toEqual({
		tools: [
			named("cd"),
			named("monitoring-health"),
			named("monitoring-releases"),
			named("monitoring-incidents"),
		],
	});
});

it("parses the monitor target from the server's arguments", () => {
	expect(monitorTargetOf(["node", "hobo-mcp"])).toBeUndefined();
	expect(monitorTargetOf(["--monitor", projectDir])).toEqual({
		cwd: projectDir,
		camp: "local",
	});
	expect(monitorTargetOf(["--monitor", projectDir, "--camp", "prod"])).toEqual({
		cwd: projectDir,
		camp: "prod",
	});
	const signals = `${projectDir}/signals.json`;
	const monitored = ["--monitor", projectDir];
	expect(
		monitorTargetOf([...monitored, "--signals", signals, "--listen", "0"]),
	).toEqual({ cwd: projectDir, camp: "local", signals, listen: 0 });
	expect(() => monitorTargetOf(["--signals", signals])).toThrow("--monitor");
	expect(() =>
		monitorTargetOf([...monitored, "--signals", "signals.json"]),
	).toThrow("absolute");
	for (const port of ["", "65536", "-1"])
		expect(() => monitorTargetOf([...monitored, "--listen", port])).toThrow(
			"port",
		);
	expect(() => monitorTargetOf(["--monitor"])).toThrow("absolute");
	expect(() => monitorTargetOf(["--monitor", projectDir, "--camp"])).toThrow(
		"Camp",
	);
});
