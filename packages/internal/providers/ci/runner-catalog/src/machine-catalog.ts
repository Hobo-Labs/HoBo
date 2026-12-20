import type { MachineCatalog, MachineFlavor } from "@hobo/ci-core/runner-order";

function linux(
	label: string,
	vcpus: number,
	memoryGb: number,
	arch: "arm64" | "x64" = "x64",
	explicitOnly = false,
): MachineFlavor {
	return {
		label,
		capacity: { vcpus, memoryGb, arch, os: "linux" },
		explicitOnly,
	};
}
const standard = [2, 4, 8, 16, 32];
const arm = ["x64", "arm64"] as const;

export const githubMachineTypes: MachineCatalog = (
	provider,
	isPrivate,
	runId,
) => {
	switch (provider) {
		case "jog":
			return standard.flatMap((n) =>
				["jog", "jog-max"].flatMap((prefix) => [
					...(n === 2
						? [linux(prefix, n, 4 * n, "x64", prefix === "jog-max")]
						: []),
					linux(`${prefix}-${n}vcpu`, n, 4 * n, "x64", prefix === "jog-max"),
				]),
			);
		case "blacksmith":
			return standard.flatMap((n) =>
				arm.map((arch) =>
					linux(
						"blacksmith-" +
							n +
							"vcpu-ubuntu-2404" +
							(arch === "arm64" ? "-arm" : ""),
						n,
						(arch === "arm64" ? 3 : 4) * n,
						arch,
					),
				),
			);
		case "depot":
			return [...standard, 64].flatMap((n) =>
				arm.map((arch) =>
					linux(
						"depot-ubuntu-24.04" +
							(arch === "arm64" ? "-arm" : "") +
							(n === 2 ? "" : `-${n}`),
						n,
						4 * n,
						arch,
					),
				),
			);
		case "warpbuild":
			return standard.map((n) => linux(`warp-ubuntu-2404-x64-${n}x`, n, 4 * n));
		case "github": {
			const n = isPrivate ? 2 : 4;
			return [
				"ubuntu-24.04",
				"ubuntu-latest",
				"ubuntu-22.04",
				"ubuntu-24.04-arm",
				"ubuntu-22.04-arm",
			].map((label) =>
				linux(label, n, 4 * n, label.endsWith("-arm") ? "arm64" : "x64"),
			);
		}
		case "namespace":
			return standard.map((n) =>
				linux(`nscloud-ubuntu-24.04-amd64-${n}x${2 * n}`, n, 2 * n),
			);
		case "boat":
			return [{ label: "boat", capacity: { vcpus: 4, memoryGb: 8 } }];
		case "runs-on":
			return [...standard, 48, 64].map((vcpus) => ({
				label: `runs-on=${runId}/runner=${vcpus}cpu-linux-x64`,
				capacity: { vcpus, arch: "x64", os: "linux" },
			}));
		case "ubicloud":
			return [2, 4, 8, 16, 30].map((vcpus) => ({
				label: `ubicloud-standard-${vcpus}`,
				capacity: { vcpus },
			}));
		default:
			return [];
	}
};
