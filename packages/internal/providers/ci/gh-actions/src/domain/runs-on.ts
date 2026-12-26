import {
	githubMachineTypes,
	JOG_LABEL,
	RUNNER_PROVIDER_CATALOG,
	runnerLabelForSize,
} from "@hobo/ci-runner-catalog/runner-order";
import { bridgeRequest } from "../provider-contracts.js";
import {
	GH_AUTO_SIZES,
	GH_HOSTED_PROVIDERS,
	GH_STEP_KEYS,
	type GhAutoSize,
	type GhHostedProviderKey,
	GhRunnerLabel,
	type GhStepCandidate,
	type GhStepKey,
} from "./ids.js";

export const GH_RELAY_CHECK_LABELS = ["hobo-relay", "relayrunner"] as const;
export const GH_FLEET_SHORTHAND_LABELS = ["hobo-trunk", "hobo-box"] as const;

const GITHUB_HOSTED_LABELS: ReadonlySet<string> = new Set([
	"ubuntu-latest",
	"ubuntu-24.04",
	"ubuntu-22.04",
	"ubuntu-24.04-arm",
	"ubuntu-22.04-arm",
	"windows-latest",
	"windows-2025",
	"windows-2022",
	"windows-11-arm",
	"macos-latest",
	"macos-15",
	"macos-15-intel",
	"macos-14",
	"macos-13",
]);

const RUNS_ON_PROVIDER_LABEL = /^runs-on=\d+\/runner=\d+cpu-linux-x64$/u;

const RUNNER_LABEL_FORBIDDEN = /[/,=]/u;

export function isGhHostedProviderKey(
	key: GhStepKey,
): key is GhHostedProviderKey {
	return GH_HOSTED_PROVIDERS.some((provider) => provider === key);
}

export function parseGhStepKey(text: string): GhStepKey | undefined {
	const lowered = text.trim().toLowerCase();
	return GH_STEP_KEYS.find((key) => key === lowered);
}

export function parseGhAutoSize(
	value: string | number,
): GhAutoSize | undefined {
	const numeric = Number(value);
	return GH_AUTO_SIZES.find((size) => size === numeric);
}

export function isGhGithubHostedLabel(label: string): boolean {
	return GITHUB_HOSTED_LABELS.has(label.trim().toLowerCase());
}

export function isGhRunnerLabelToken(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return false;
	if (trimmed.toLowerCase().startsWith("runs-on=")) {
		return RUNS_ON_PROVIDER_LABEL.test(trimmed.toLowerCase());
	}
	return !RUNNER_LABEL_FORBIDDEN.test(trimmed);
}

const EXPLICIT_PROVIDER_LABELS = {
	namespace: /^namespace-profile-[a-z0-9_.-]+$/u,
	warpbuild: /^warp-ubuntu-latest-x64-(2|4|8|16|32)x$/u,
	ubicloud: /^ubicloud$/u,
	starsling: /^starsling-ubuntu-(22|24)\.04(-[0-9]+)?$/u,
	monkci: /^monkci-ubuntu-latest$/u,
	runloft: /^runloft-[a-z0-9_.-]+$/u,
	celesto: /^celesto(-[a-z0-9_.-]+)?$/u,
	instabox: /^instabox-(small|macos(-large)?)$/u,
	groundbox:
		/^groundbox(-(arm|macos|windows|windows-(2|4|8|16)vcpu|flex-[a-z0-9_.-]+|(2|4|8|16)vcpu(-arm)?(-ubuntu-2404)?))?$/u,
	checklane: /^checklane(-(2|4|8|16)vcpu)?$/u,
	avrea:
		/^avrea-((ubuntu-24\.04(-arm)?|windows-2025)-[0-9]+-vcpu(-[0-9]+gb)?|macos-26-8-vcpu)$/u,
	luxor: /^luxor-macos-26-[a-z0-9-]+$/u,
	homemade: /^homemade-nano$/u,
	tuist: /^tuist-[a-z0-9_.-]+$/u,
} satisfies Partial<Record<GhHostedProviderKey, RegExp>>;

export function isGhProviderLabel(
	provider: GhHostedProviderKey,
	label: string,
): boolean {
	const lower = label.trim().toLowerCase();
	if (provider === "jog") return JOG_LABEL.test(lower);
	if (githubMachineTypes(provider, true, "1").some((f) => f.label === lower))
		return true;
	if (provider === "runs-on") return RUNS_ON_PROVIDER_LABEL.test(lower);
	if (
		provider in EXPLICIT_PROVIDER_LABELS &&
		Object.entries(EXPLICIT_PROVIDER_LABELS).some(
			([key, pattern]) => key === provider && pattern.test(lower),
		)
	)
		return true;
	return (
		RUNNER_PROVIDER_CATALOG.get(provider)?.sizes.some(
			(size) => size.label === lower,
		) ?? false
	);
}

export function resolveGhAutoLabel(
	step: GhStepKey,
	vcpus: GhAutoSize,
	runId: number,
): GhRunnerLabel | undefined {
	if (step === "github") return GhRunnerLabel.make("ubuntu-24.04");
	if (step === "fleet" || step === "machine") return undefined;
	const label = runnerLabelForSize(step, vcpus, runId);
	if (label) return GhRunnerLabel.make(label);
	if (step === "boat") return GhRunnerLabel.make("boat");
	if (step === "ubicloud" && vcpus === 32)
		return GhRunnerLabel.make("ubicloud-standard-30");
	return undefined;
}

export type ParsedGhRunsOn =
	| Readonly<{
			ok: true;
			kind: "relay-check" | "manifest";
			label: GhRunnerLabel;
	  }>
	| Readonly<{
			ok: true;
			kind: "fleet";
			label: GhRunnerLabel;
			candidates: readonly GhStepCandidate[];
	  }>
	| Readonly<{
			ok: true;
			kind: "route";
			first: GhStepKey | null;
			size: GhAutoSize | null;
			candidates: readonly GhStepCandidate[];
	  }>
	| Readonly<{
			ok: false;
			reason: string;
	  }>;

function splitStructuredSegments(spec: string): readonly string[] {
	const raw = spec.split("/");
	const merged: string[] = [];
	for (const part of raw) {
		const trimmed = part.trim();
		if (trimmed === "") continue;
		const previous = merged.at(-1);
		if (
			previous?.toLowerCase().startsWith("runs-on=runs-on=") &&
			!parseLeadingKey(trimmed)
		) {
			merged[merged.length - 1] = `${previous}/${trimmed}`;
			continue;
		}
		merged.push(trimmed);
	}
	return merged;
}

function parseLeadingKey(segment: string): string | undefined {
	const eq = segment.indexOf("=");
	if (eq <= 0) return undefined;
	const key = segment.slice(0, eq).trim().toLowerCase();
	if (key === "first" || key === "size") return key;
	return parseGhStepKey(key);
}

function splitLabelList(raw: string): readonly GhRunnerLabel[] | undefined {
	const labels: GhRunnerLabel[] = [];
	for (const part of raw.split(",")) {
		const trimmed = part.trim();
		if (trimmed === "") continue;
		if (!isGhRunnerLabelToken(trimmed)) return undefined;
		labels.push(GhRunnerLabel.make(trimmed));
	}
	return labels;
}

export function parseGhRelayInputs(
	inputs: Readonly<Record<string, string>>,
): ParsedGhRunsOn {
	let first: GhStepKey | null = null;
	let size: GhAutoSize | null = null;
	const candidates: GhStepCandidate[] = [];
	const seenSteps = new Set<GhStepKey>();

	for (const [rawKey, rawValue] of Object.entries(inputs)) {
		const key = rawKey.trim().toLowerCase();
		const value = rawValue.trim();
		if (value === "") continue;
		if (value.includes("${{")) {
			return {
				ok: false,
				reason: `Relay input "${key}" contains an unevaluated expression.`,
			};
		}
		if (key === "first") {
			const step = parseGhStepKey(value);
			if (!step) {
				return {
					ok: false,
					reason: `Unknown runner type "${value}" in "first".`,
				};
			}
			first = step;
			continue;
		}
		if (key === "size") {
			const parsedSize = parseGhAutoSize(value);
			if (parsedSize === undefined) {
				return {
					ok: false,
					reason: `Unsupported runner size "${value}"; use one of ${GH_AUTO_SIZES.join(", ")}.`,
				};
			}
			size = parsedSize;
			continue;
		}
		const step = parseGhStepKey(key);
		if (!step) {
			return {
				ok: false,
				reason: `Unknown relay runner key "${rawKey}".`,
			};
		}
		if (seenSteps.has(step)) {
			return {
				ok: false,
				reason: `Duplicate runner key "${step}" in route specification.`,
			};
		}
		seenSteps.add(step);
		const labels = splitLabelList(value);
		if (labels === undefined) {
			return {
				ok: false,
				reason: `Runner key "${step}" declares a label containing a runs-on separator.`,
			};
		}
		if (labels.length === 0) {
			return {
				ok: false,
				reason: `Runner key "${step}" must declare at least one label.`,
			};
		}
		candidates.push({ step, labels });
	}

	if (candidates.length === 0) {
		return {
			ok: false,
			reason: "Route specification must declare at least one runner candidate.",
		};
	}

	return {
		ok: true,
		kind: "route",
		first,
		size,
		candidates,
	};
}

export function parseGhRunsOn(raw: string | readonly string[]): ParsedGhRunsOn {
	const items = (Array.isArray(raw) ? raw : [raw])
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);

	if (items.length === 0) {
		return { ok: false, reason: "runs-on must contain at least one label." };
	}

	if (items.length === 1) {
		const single = items[0] ?? "";
		const lower = single.toLowerCase();
		if (GH_RELAY_CHECK_LABELS.some((label) => label === lower)) {
			return {
				ok: true,
				kind: "relay-check",
				label: GhRunnerLabel.make(single),
			};
		}
		if (lower === "hobo")
			return { ok: true, kind: "manifest", label: GhRunnerLabel.make(lower) };
		if (GH_FLEET_SHORTHAND_LABELS.some((label) => label === lower)) {
			const label = GhRunnerLabel.make(single);
			return {
				ok: true,
				kind: "fleet",
				label,
				candidates: [{ step: "fleet", labels: [label] }],
			};
		}
		const request = bridgeRequest([lower]);
		if (request && request.provider !== "custom")
			return parseGhRelayInputs({
				[request.provider]: request.target ?? "auto",
			});
		if (lower.startsWith("hobo/") || lower.startsWith("relay/")) {
			const rest = single.slice(single.indexOf("/") + 1);
			return parseStructuredTokens(splitStructuredSegments(rest));
		}
		return {
			ok: false,
			reason: `Label "${single}" is not a HoBo relay or structured runs-on specification.`,
		};
	}

	const firstItem = (items[0] ?? "").toLowerCase();
	if (
		firstItem === "hobo" ||
		firstItem === "hobo-relay" ||
		firstItem === "relay" ||
		firstItem.startsWith("hobo/") ||
		firstItem.startsWith("relay/")
	) {
		const tokens: string[] = [];
		for (const item of items) {
			const lower = item.toLowerCase();
			if (lower === "hobo" || lower === "hobo-relay" || lower === "relay") {
				continue;
			}
			if (lower.startsWith("hobo/") || lower.startsWith("relay/")) {
				tokens.push(
					...splitStructuredSegments(item.slice(item.indexOf("/") + 1)),
				);
				continue;
			}
			tokens.push(item);
		}
		return parseStructuredTokens(tokens);
	}

	return {
		ok: false,
		reason: `runs-on labels [${items.join(", ")}] do not start with a HoBo relay prefix.`,
	};
}

function parseStructuredTokens(tokens: readonly string[]): ParsedGhRunsOn {
	if (tokens.length === 0) {
		return {
			ok: false,
			reason: "Structured runs-on specification has no runner clauses.",
		};
	}
	const record: Record<string, string> = {};
	for (const token of tokens) {
		const eq = token.indexOf("=");
		if (eq <= 0 || eq === token.length - 1) {
			return {
				ok: false,
				reason: `Invalid structured runs-on clause "${token}"; expected key=value.`,
			};
		}
		const key = token.slice(0, eq).trim().toLowerCase();
		const value = token.slice(eq + 1).trim();
		if (Object.hasOwn(record, key)) {
			return {
				ok: false,
				reason: `Duplicate runner key "${key}" in runs-on specification.`,
			};
		}
		record[key] = value;
	}
	return parseGhRelayInputs(record);
}

export function formatGhRunsOn(spec: {
	readonly first?: GhStepKey | null;
	readonly size?: GhAutoSize | null;
	readonly candidates: readonly GhStepCandidate[];
}): GhRunnerLabel {
	const clauses: string[] = ["hobo"];
	if (spec.first !== undefined && spec.first !== null) {
		clauses.push(`first=${spec.first}`);
	}
	if (spec.size !== undefined && spec.size !== null) {
		clauses.push(`size=${spec.size}`);
	}
	for (const candidate of spec.candidates) {
		clauses.push(`${candidate.step}=${candidate.labels.join(",")}`);
	}
	return GhRunnerLabel.make(clauses.join("/"));
}
