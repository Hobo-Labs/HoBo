import { postgresMigration } from "@hobo/manifest-bindings/postgres";
import { parsePostgresConnectionUri } from "./connection-string.js";
import { resolveSecret } from "./custody.js";
import {
	containsControlChar,
	NeonProviderError,
	redactProviderText,
} from "./errors.js";

export type {
	LogicalMigrationDriver as PostgresMigrationDriver,
	MigrationDriverOptions,
	MigrationOutcome,
	PgDumpFormat,
	PgDumpSpec,
	PgRestoreSpec,
	PostgresTarget,
	ProcessResult,
	ProcessRunner,
	ProcessRunOptions,
} from "@hobo/manifest-bindings/postgres";
export { libpqEnv, PG_DUMP_FORMATS } from "@hobo/manifest-bindings/postgres";
export const ARGV_CREDENTIAL_PATTERNS: readonly RegExp[] = [
	/postgres(?:ql)?:\/\//i,
	/\bnpg_[A-Za-z0-9_-]{4,}/u,
	/(?:^|[=\s])(?:--)?password[=\s]/i,
	/\/\/[^/\s:@]+:[^/\s:@]+@/u,
];
const migration = postgresMigration({
	ProviderError: NeonProviderError,
	redactProviderText,
	containsControlChar,
	parsePostgresConnectionUri,
	resolveSecret,
	credentialPatterns: ARGV_CREDENTIAL_PATTERNS,
});
export const {
	assertArgvSafe,
	buildPgDumpArgv,
	buildPgRestoreArgv,
	buildPsqlArgv,
	createPostgresMigrationDriver,
} = migration;
