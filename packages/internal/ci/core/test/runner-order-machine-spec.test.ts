import { describe, expect, it, vi } from "vitest";
import {
	githubMachineTypes,
	parseRunnerOrder,
} from "../../../providers/ci/gh-actions/src/runner-order-catalog.js";
import {
	MachineDiscovery,
	MachineRequirementSchema,
	machineForJob,
	machineVerdict,
	nativeMachineLabel,
} from "../src/runner-order/index.js";

describe("machine requirements", () => {
	it.each([
		["jog", "x64", "jog-4vcpu"],
		["jog", "arm64", undefined],
		["blacksmith", "arm64", "blacksmith-8vcpu-ubuntu-2404-arm"],
		["depot", "arm64", "depot-ubuntu-24.04-arm-4"],
		["warpbuild", "x64", "warp-ubuntu-2404-x64-4x"],
		["github", "x64", undefined],
		["namespace", "x64", "nscloud-ubuntu-24.04-amd64-8x16"],
	])("maps %s %s to %s", (provider, arch, label) => {
		expect(
			nativeMachineLabel(githubMachineTypes(provider ?? "", true, "11"), {
				vcpus: 4,
				memoryGb: 16,
				os: "linux",
				arch,
			}),
		).toBe(label);
	});
	it("keeps job overrides local and immutable", () => {
		const order = parseRunnerOrder(
			JSON.stringify({
				steps: [{ key: "github" }],
				machine: { vcpus: 2 },
				jobMachines: { build: { vcpus: 8, memoryGb: 32 } },
			}),
		);
		expect(machineForJob(order, "build")?.vcpus).toBe(8);
		expect(machineForJob(order, "test")?.vcpus).toBe(2);
		expect(Object.isFrozen(order.jobMachines.build)).toBe(true);
		expect(
			nativeMachineLabel(githubMachineTypes("github", false, "1"), {
				vcpus: 4,
			}),
		).toBe("ubuntu-24.04");
		for (const machine of [
			{},
			{ vcpus: 0 },
			{ gpu: "yes" },
			{ memoryGb: -1 },
			{ arch: "arm" },
			{ os: "freebsd" },
			{ vcpus: 2, unknown: "allow" },
		]) {
			expect(MachineRequirementSchema.safeParse(machine).success).toBe(false);
			expect(() =>
				parseRunnerOrder(
					JSON.stringify({ steps: [{ key: "fleet" }], machine }),
				),
			).toThrow();
		}
	});
	it("rotates past unavailable and undersized hosts, spending at most one probe per decision", async () => {
		const targets = ["silent", "small", "large"].map((label) => ({
			provider: "custom",
			repository: "org/a",
			label,
		}));
		const probe = vi.fn(async ({ label }: { label: string }) =>
			label === "silent"
				? undefined
				: {
						vcpus: label === "small" ? 2 : 8,
						memoryGb: 16,
						os: "linux" as const,
						arch: "x64" as const,
					},
		);
		const discovery = new MachineDiscovery(probe);
		expect(await discovery.discover(targets, 100)).toEqual([]);
		expect(await discovery.discover(targets, 200)).toMatchObject([
			{ label: "small" },
		]);
		expect(await discovery.discover(targets, 90000)).toMatchObject([
			{ label: "small" },
			{ label: "large" },
		]);
		expect(probe.mock.calls.map(([target]) => target.label)).toEqual([
			"silent",
			"small",
			"large",
		]);
		expect(await discovery.discover(targets, 91000)).toMatchObject([
			{ label: "small" },
			{ label: "large" },
		]);
		expect(probe).toHaveBeenCalledTimes(4);
	});
	it("bounds probe time, throttles failures and never confuses repositories", async () => {
		const target = { provider: "custom", repository: "org/a", label: "forge" };
		const timeout = vi.fn(async () => new Promise<never>(() => {}));
		const failed = new MachineDiscovery(timeout, 5);
		expect(await failed.learn(target, 100)).toBeUndefined();
		expect(await failed.learn(target, 200)).toBeUndefined();
		expect(timeout).toHaveBeenCalledTimes(1);
		const probe = vi.fn(async () => ({
			vcpus: 8,
			memoryGb: 32,
			os: "linux" as const,
			arch: "x64" as const,
		}));
		const discovery = new MachineDiscovery(probe);
		const row = await discovery.learn(target, 100);
		if (!row) throw new Error("missing observation");
		expect(await discovery.learn(target, 200)).toBe(row);
		expect(probe).toHaveBeenCalledTimes(1);
		const inventory = { observations: [row], nowMs: 200 };
		expect(machineVerdict({ vcpus: 8 }, target, [], inventory)).toBe("fit");
		expect(
			machineVerdict(
				{ vcpus: 8 },
				{ ...target, repository: "org/b" },
				[],
				inventory,
			),
		).toBe("unknown");
		expect(
			machineVerdict({ vcpus: 8 }, target, [], {
				...inventory,
				nowMs: 3600100,
			}),
		).toBe("unknown");
		expect(
			machineVerdict(
				{ vcpus: 8 },
				target,
				[{ label: "forge", capacity: { vcpus: 4 } }],
				inventory,
			),
		).toBe("mismatch");
	});
});
