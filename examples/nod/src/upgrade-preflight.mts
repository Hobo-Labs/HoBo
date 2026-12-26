export interface UpgradeEvidence {
	readonly newerRevision: boolean;
	readonly hostPlatform: string | undefined;
	readonly imagePlatforms: readonly string[] | undefined;
	readonly validUntilMs: number | undefined;
	readonly archiveMatches: boolean;
	readonly healthy: boolean;
	readonly recoveryFolderUnused: boolean;
	readonly onlyNod: boolean;
	readonly disks: readonly {
		readonly available: number | undefined;
		readonly required: number;
	}[];
	readonly canary: boolean;
	readonly passedCanary: boolean;
	readonly approved: boolean;
}

const refusals = {
	"no-newer-revision": "This folder already holds the newest Nod HoBo knows.",
	"candidate-not-prepared":
		"The new Nod images are missing or are not the ones prepared. Run upgrade prepare.",
	"incompatible-architecture":
		"The new Nod images do not match this computer’s architecture.",
	"preparation-expired":
		"The prepared upgrade has expired. Run upgrade prepare again.",
	"verified-backup-required":
		"There is no intact backup of this Nod at its current revision, or the last backup was cut off. Run pnpm --silent backup run in its folder first.",
	"installation-unhealthy":
		"Nod is not fully running or does not accept its access token. Run hobo up in its folder first.",
	"another-nod-running":
		"Another Nod server runs on this computer. Run hobo down in its folder first.",
	"recovery-folder-in-use":
		"The recovery folder holds something else. Give a path that does not exist yet.",
	"insufficient-or-unknown-disk":
		"There is not enough free disk to back Nod up and to restore it beside the upgraded copy.",
	"passed-canary-required":
		"No canary has passed with these exact images. Upgrade a canary first.",
	"owner-approval-required": "Going beyond the canary needs your approval.",
} as const;

export type Refusal = keyof typeof refusals;

export class UpgradeRefused extends Error {
	constructor(readonly reasons: readonly Refusal[]) {
		super(
			[
				"The upgrade was refused. Nod was not stopped.",
				...reasons.map((reason) => `${reason}: ${refusals[reason]}`),
			].join("\n"),
		);
	}
}

export function checkUpgrade(
	evidence: UpgradeEvidence,
	now: number,
): readonly Refusal[] {
	const { hostPlatform, imagePlatforms, validUntilMs } = evidence;
	const beyondCanary: Refusal[] = !evidence.passedCanary
		? ["passed-canary-required"]
		: evidence.approved
			? []
			: ["owner-approval-required"];
	const checks: readonly (readonly [boolean, Refusal])[] = [
		[evidence.newerRevision, "no-newer-revision"],
		[imagePlatforms !== undefined, "candidate-not-prepared"],
		[
			hostPlatform !== undefined &&
				(imagePlatforms ?? [hostPlatform]).every(
					(platform) => platform === hostPlatform,
				),
			"incompatible-architecture",
		],
		[
			validUntilMs === undefined
				? imagePlatforms === undefined
				: validUntilMs > now,
			"preparation-expired",
		],
		[evidence.archiveMatches, "verified-backup-required"],
		[evidence.healthy, "installation-unhealthy"],
		[evidence.onlyNod, "another-nod-running"],
		[evidence.recoveryFolderUnused, "recovery-folder-in-use"],
		[
			evidence.disks.every(
				({ available, required }) =>
					available !== undefined && available >= required,
			),
			"insufficient-or-unknown-disk",
		],
	];
	return [
		...checks.flatMap(([met, reason]) => (met ? [] : [reason])),
		...(evidence.canary ? [] : beyondCanary),
	];
}
