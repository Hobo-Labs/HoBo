import type { BuildRecord } from "../_generated/cd_pb.js";
import type { CampId, CdContext, Outcome } from "../ports.js";
import { reason } from "../promotion/reasons.js";

export type TrailsPhase = "expand" | "contract";

export type TrailsMigration = Readonly<{ migrationId: string }>;

export type TrailsContractState =
	| "not-contracted"
	| "in-progress"
	| "contracted";

export type DataMigrationRun = Readonly<{
	status: "completed" | "contract-blocked" | "held" | "rolled-back" | "failed";
	dualWindowOpen: boolean;
	blockedReasons: readonly string[];
}>;

export interface TrailsMigrations {
	migrationFor(
		input: Readonly<{ build: BuildRecord; campId: CampId }>,
	): Promise<TrailsMigration | undefined>;
	run(
		input: Readonly<{
			migrationId: string;
			promotionId?: string;
			campId: CampId;
			phase: TrailsPhase;
		}>,
		ctx: CdContext,
	): Promise<Outcome<DataMigrationRun>>;
	contractState(
		input: Readonly<{ migrationId: string; campId: CampId }>,
		ctx: CdContext,
	): Promise<TrailsContractState>;
}

export const MIGRATION_LABEL = "hobo.cd/data-migration" as const;

export const TRAILS_REASON = Object.freeze({
	held: "trails-migration-held",
	failed: "trails-migration-failed",
	error: "trails-migration-error",
	refused: "trails-migration-refused",
} as const);

const PERMANENT_CODES: ReadonlySet<string> = new Set([
	"28000",
	"28P01",
	"3D000",
	"42501",
	"INVALID_DATASET_SCHEMA",
	"INVALID_RECORD",
	"INVALID_ENGINE_DECLARATION",
	"INVALID_CUSTODY_PATH",
	"INVALID_MIGRATION_PLAN",
	"PORT_MISSING",
	"ENGINE_OPTIONS_INVALID",
	"ENGINE_EXECUTOR_CONTRACT",
]);

const LOGICAL_WAL_ROUTINE = "CheckLogicalDecodingRequirements";
const MAX_CAUSES = 8;

function permanentCode(thrown: Error): string | undefined {
	let error: Error | undefined = thrown;
	for (let depth = 0; error && depth < MAX_CAUSES; depth += 1) {
		const code = "code" in error ? String(error.code) : "";
		if (PERMANENT_CODES.has(code)) return code;
		if (
			code === "55000" &&
			"routine" in error &&
			error.routine === LOGICAL_WAL_ROUTINE
		)
			return code;
		error = error.cause instanceof Error ? error.cause : undefined;
	}
	return undefined;
}

export type TrailsDeps = Readonly<{
	execute: (
		input: Readonly<{
			migrationId: string;
			promotionId?: string;
			campId: CampId;
			phase: TrailsPhase;
		}>,
	) => Promise<DataMigrationRun>;
	migrationFor?: TrailsMigrations["migrationFor"];
	contractState: TrailsMigrations["contractState"];
}>;

function phaseSucceeded(phase: TrailsPhase, run: DataMigrationRun): boolean {
	if (phase === "contract") return run.status === "completed";
	return run.status === "completed" || run.dualWindowOpen;
}

export function createTrailsMigrations(d: TrailsDeps): TrailsMigrations {
	const migrationFor =
		d.migrationFor ??
		(async ({ build }) => {
			const id = build.manifest?.labels[MIGRATION_LABEL] ?? "";
			return id === "" ? undefined : { migrationId: id };
		});
	return {
		migrationFor,
		contractState: d.contractState,
		async run(input) {
			let run: DataMigrationRun;
			try {
				run = await d.execute(input);
			} catch (error) {
				const code = error instanceof Error ? permanentCode(error) : undefined;
				if (code)
					return {
						ok: false,
						reasons: [
							reason(
								TRAILS_REASON.refused,
								`The data migration cannot run until its setup is corrected (${code}).`,
								"Correct the named cause, then promote again with a new idempotency key; the migration resumes from its journal.",
								input.campId,
							),
						],
					};
				return {
					ok: false,
					reasons: [
						reason(
							TRAILS_REASON.error,
							"The data migration could not run.",
							"Inspect the Trails migration journal; fix the store, then the promotion retries on its next tick.",
							input.campId,
						),
					],
				};
			}
			if (phaseSucceeded(input.phase, run)) return { ok: true, value: run };
			const held = run.status === "held" || run.status === "contract-blocked";
			return {
				ok: false,
				reasons: [
					reason(
						held ? TRAILS_REASON.held : TRAILS_REASON.failed,
						held ? "The data migration is held." : "The data migration failed.",
						held
							? "Resolve the blocking consumers or policy finding; the promotion resumes the migration from its journal."
							: "The migration restored its snapshot; fix the migration plan and promote a new build.",
						input.campId,
					),
				],
			};
		},
	};
}
