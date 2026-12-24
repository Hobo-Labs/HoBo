import {
	checkUpgradeRolloutPlanInput,
	type ParsedUpgradeRolloutPlanInput,
} from "./_generated/cue/trails/parse.js";
import type {
	UpgradeRolloutMigration,
	UpgradeRolloutPlanInput,
	UpgradeRolloutWave,
	UpgradeRolloutYard,
} from "./_generated/cue/trails/types.js";
import type { JsonObject } from "./json.js";
import { stableDigest } from "./upgrade-preflight.js";

export type {
	UpgradeRolloutMigration,
	UpgradeRolloutPlanInput,
	UpgradeRolloutWave,
	UpgradeRolloutYard,
};

export type UpgradeRolloutErrorCode =
	| "INVALID_PLAN"
	| "PLAN_MISMATCH"
	| "INVALID_JOURNAL"
	| "ERASURES_NOT_REPLAYED"
	| "YARDS_UNSETTLED";

export class UpgradeRolloutError extends Error {
	readonly code: UpgradeRolloutErrorCode;

	constructor(
		code: UpgradeRolloutErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "UpgradeRolloutError";
		this.code = code;
	}
}

export interface UpgradeRolloutPlan {
	readonly definition: ParsedUpgradeRolloutPlanInput;
	readonly digest: string;
}

export interface RolloutStage {
	readonly index: number;
	readonly yards: readonly UpgradeRolloutYard[];
	readonly maxParallelism: number;
	readonly failureBudget: number;
}

function firstRepeated(values: readonly string[]): string | undefined {
	return values.find((value, index) => values.indexOf(value) !== index);
}

export function defineUpgradeRollout(
	input: UpgradeRolloutPlanInput,
): UpgradeRolloutPlan {
	const checked = checkUpgradeRolloutPlanInput(
		JSON.parse(JSON.stringify(input)),
	);
	if (!checked.ok) {
		throw new UpgradeRolloutError(
			"INVALID_PLAN",
			checked.violations
				.map((violation) => `${violation.path || "/"} ${violation.message}`)
				.join("; "),
		);
	}
	const definition = checked.value;
	const yards = rolloutYards(definition);
	const repeatedYard = firstRepeated(yards.map((yard) => yard.yardId));
	if (repeatedYard !== undefined) {
		throw new UpgradeRolloutError(
			"INVALID_PLAN",
			`Yard ${repeatedYard} appears more than once`,
		);
	}
	for (const yard of yards) {
		const repeatedMigration = firstRepeated(
			yard.migrations.map((migration) => migration.plan.migrationId),
		);
		if (repeatedMigration !== undefined) {
			throw new UpgradeRolloutError(
				"INVALID_PLAN",
				`migration ${repeatedMigration} appears more than once on Yard ${yard.yardId}`,
			);
		}
	}
	const digest = stableDigest(
		JSON.parse(JSON.stringify(definition)) as JsonObject,
	);
	return Object.freeze({ definition, digest });
}

export function rolloutStages(
	definition: Readonly<UpgradeRolloutPlanInput>,
): readonly RolloutStage[] {
	return [
		{
			index: 0,
			yards: [definition.canary],
			maxParallelism: 1,
			failureBudget: 0,
		},
		...definition.waves.map((wave, index) => ({ ...wave, index: index + 1 })),
	];
}

export function rolloutYards(
	definition: Readonly<UpgradeRolloutPlanInput>,
): readonly UpgradeRolloutYard[] {
	return rolloutStages(definition).flatMap((stage) => stage.yards);
}
