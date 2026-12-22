import { compareSemver, semver } from "@hobo/core/order";
import type { PackVersion } from "./manifest.js";

export interface UpgradeCandidate {
	readonly packVersion: PackVersion;
	readonly profileIds: readonly string[];
	readonly verified: boolean;
}

export interface PackUpgradeInput {
	readonly packId: string;
	readonly installed: UpgradeCandidate;
	readonly available: readonly UpgradeCandidate[];
	readonly acceptMajor?: number;
}

export type PackUpgradeReason =
	| "newer-in-major"
	| "major-boundary"
	| "major-accepted"
	| "unverified-target"
	| "profile-dropped";

export type PackUpgradeAction = "hold" | "upgrade" | "blocked";

export interface PackUpgradeVerdict {
	readonly packId: string;
	readonly action: PackUpgradeAction;
	readonly installed: UpgradeCandidate;
	readonly target?: UpgradeCandidate;
	readonly reasons: readonly PackUpgradeReason[];
	readonly availableMajors: readonly number[];
	readonly droppedProfiles: readonly string[];
}

function majorOf(version: PackVersion): bigint {
	return BigInt(version.slice(0, version.indexOf(".")));
}

function requestedMajor(major: number | undefined): bigint | undefined {
	return major !== undefined && Number.isInteger(major)
		? BigInt(major)
		: undefined;
}

export function latestSatisfying(
	versions: readonly PackVersion[],
	major: number,
): PackVersion | undefined {
	const requested = requestedMajor(major);
	if (requested === undefined) return undefined;
	let best: PackVersion | undefined;
	for (const version of versions) {
		if (majorOf(version) !== requested) continue;
		if (best === undefined || compareSemver(semver(version), semver(best)) > 0)
			best = version;
	}
	return best;
}

function highestIn(
	candidates: readonly UpgradeCandidate[],
	major: bigint,
): UpgradeCandidate | undefined {
	let best: UpgradeCandidate | undefined;
	for (const candidate of candidates) {
		if (majorOf(candidate.packVersion) !== major) continue;
		if (
			best === undefined ||
			compareSemver(semver(candidate.packVersion), semver(best.packVersion)) > 0
		)
			best = candidate;
	}
	return best;
}

export function planPackUpgrade(input: PackUpgradeInput): PackUpgradeVerdict {
	const installedMajor = majorOf(input.installed.packVersion);
	const reasons: PackUpgradeReason[] = [];

	const higherMajors = new Set(
		input.available
			.map((candidate) => majorOf(candidate.packVersion))
			.filter((major) => major > installedMajor),
	);
	const availableMajors = [...higherMajors]
		.flatMap((major) => {
			const numeric = Number(major);
			return requestedMajor(numeric) === major ? [numeric] : [];
		})
		.sort((a, b) => a - b);

	const inMajor = highestIn(input.available, installedMajor);
	let target =
		inMajor !== undefined &&
		compareSemver(
			semver(inMajor.packVersion),
			semver(input.installed.packVersion),
		) > 0
			? inMajor
			: undefined;
	if (target !== undefined) reasons.push("newer-in-major");

	if (higherMajors.size > 0) {
		const requested = requestedMajor(input.acceptMajor);
		const accepted =
			requested !== undefined && higherMajors.has(requested)
				? highestIn(input.available, requested)
				: undefined;
		if (accepted !== undefined) {
			target = accepted;
			reasons.length = 0;
			reasons.push("major-accepted");
		} else {
			reasons.push("major-boundary");
		}
	}

	if (target === undefined) {
		return {
			packId: input.packId,
			action: "hold",
			installed: input.installed,
			reasons: reasons.sort(),
			availableMajors,
			droppedProfiles: [],
		};
	}

	const targetProfiles = new Set(target.profileIds);
	const droppedProfiles = input.installed.profileIds
		.filter((profileId) => !targetProfiles.has(profileId))
		.sort();

	if (!target.verified) reasons.push("unverified-target");
	if (droppedProfiles.length > 0) reasons.push("profile-dropped");

	const blocked = !target.verified || droppedProfiles.length > 0;

	return {
		packId: input.packId,
		action: blocked ? "blocked" : "upgrade",
		installed: input.installed,
		target,
		reasons: reasons.sort(),
		availableMajors,
		droppedProfiles,
	};
}
