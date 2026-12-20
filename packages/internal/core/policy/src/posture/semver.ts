import { type Semver, semver } from "@hobo/core/order";

export type { Semver };

const LENIENT_SEMVER =
	/^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const NUMERIC_WITH_LEADING_ZERO = /^0\d+$/u;

export function parseSemver(value: string): Semver | undefined {
	const match = LENIENT_SEMVER.exec(value);
	if (!match) return undefined;
	const [, major = "0", minor = "0", patch = "0", prerelease] = match;
	if (![major, minor, patch].map(Number).every(Number.isSafeInteger))
		return undefined;
	const identifiers = prerelease === undefined ? [] : prerelease.split(".");
	if (
		identifiers.some((identifier) => NUMERIC_WITH_LEADING_ZERO.test(identifier))
	)
		return undefined;
	const suffix = identifiers.length === 0 ? "" : `-${identifiers.join(".")}`;
	return semver(`${major}.${minor}.${patch}${suffix}`);
}
