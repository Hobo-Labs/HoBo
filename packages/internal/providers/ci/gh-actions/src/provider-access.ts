import type { RunnerIntegrationProvider } from "./runner-integrations.js";

export const ROUTE_PATH = "/ci/providers/route";
export { providerAccess } from "@hobo/ci-runner-catalog/runner-order";
export const platformLabels = {
	warpbuild: {
		"linux-x64": ["2204", "2404", "2604", "latest"].flatMap((version) =>
			[2, 4, 8, 16].map((n) => `warp-ubuntu-${version}-x64-${n}x-xfast`),
		),
		"linux-arm64": [
			...["2404", "2604", "latest"].flatMap((version) =>
				[2, 4, 8, 16, 32].map((n) => `warp-ubuntu-${version}-arm64-${n}x`),
			),
			"warp-ubuntu-2604-arm64-6x-xfast",
			"warp-ubuntu-2604-arm64-12x-xfast",
		],
		"windows-x64": ["2022", "2025", "2025-vs2026", "latest"].flatMap(
			(version) =>
				[4, 8, 16, 32].map((n) => `warp-windows-${version}-x64-${n}x`),
		),
		"macos-arm64": [
			"warp-macos-14-arm64-6x",
			...["15", "26", "latest"].flatMap((version) =>
				[6, 12].map((n) => `warp-macos-${version}-arm64-${n}x`),
			),
		],
	},
	groundbox: {
		"linux-x64": [
			"groundbox-flex",
			...[2, 4, 8, 16].map((n) => `groundbox-flex-${n}vcpu`),
		],
		"linux-arm64": [
			"groundbox-arm",
			...[2, 4, 8, 16].flatMap((n) => [
				`groundbox-${n}vcpu-arm`,
				`groundbox-${n}vcpu-ubuntu-2404-arm`,
			]),
		],
		"windows-x64": [
			"groundbox-windows",
			...[2, 4, 8, 16].map((n) => `groundbox-windows-${n}vcpu`),
		],
		"macos-arm64": ["groundbox-macos"],
	},
	instabox: { "macos-arm64": ["instabox-macos", "instabox-macos-large"] },
	avrea: {
		"linux-arm64": [1, 2, 4, 8, 16].flatMap((n) => {
			const label = `avrea-ubuntu-24.04-arm-${n}-vcpu`;
			return n === 4 || n === 8 ? [label, `${label}-${n * 2}gb`] : [label];
		}),
		"windows-x64": [2, 4, 8, 16].map((n) => `avrea-windows-2025-${n}-vcpu`),
		"macos-arm64": [
			"avrea-macos-26-8-vcpu",
			"avrea-macos-26-16-vcpu",
			"avrea-macos-27-8-vcpu",
			"avrea-macos-27-16-vcpu",
		],
	},
	luxor: {
		"macos-arm64": ["mini", "half", "full", "xlarge"].map(
			(n) => `luxor-macos-26-${n}`,
		),
	},
	tuist: { "macos-arm64": ["tuist-macos"] },
} satisfies Partial<
	Record<RunnerIntegrationProvider, Record<string, string[]>>
>;
export function extraPlatforms(
	provider: RunnerIntegrationProvider,
): Record<string, string[]> {
	return (
		Object.entries(platformLabels).find(([key]) => key === provider)?.[1] ?? {}
	);
}
const choices = {
	boat: ["boat-small", "boat-large", "boat-xlarge"],
	celesto: [
		"celesto-micro",
		"celesto-small",
		"celesto-memory",
		"celesto-large",
		"celesto-xl",
	],
	instabox: ["instabox-small"],
	homemade: ["homemade-nano"],
	jog: [
		"jog-2vcpu",
		"jog-max",
		...[2, 4, 8, 16, 32].map((n) => `jog-max-${n}vcpu`),
	],
	groundbox: [
		"groundbox",
		...[2, 4, 8, 16].map((n) => `groundbox-${n}vcpu-ubuntu-2404`),
	],
	checklane: [
		"checklane",
		...[2, 4, 8, 16].map((n) => `checklane-${n}vcpu-ubuntu-2404`),
	],
	avrea: [
		"avrea-ubuntu-24.04-1-vcpu",
		"avrea-ubuntu-24.04-4-vcpu-8gb",
		"avrea-ubuntu-24.04-8-vcpu-16gb",
	],
	ubicloud: ["ubicloud"],
	starsling: [2, 4, 8, 16, 32].map((n) => `starsling-ubuntu-26.04-${n}`),
} satisfies Partial<Record<RunnerIntegrationProvider, string[]>>;
export const labelChoices = (key: RunnerIntegrationProvider) =>
	Object.entries(choices).find(([name]) => name === key)?.[1] ?? [];
