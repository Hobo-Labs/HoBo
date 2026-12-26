import { createHash } from "node:crypto";
import {
	BetterAuth,
	type BetterAuthApiError,
	type BetterAuthInstance,
	BetterAuthMigrationError,
	type BetterAuthProps,
	Database,
	type DatabaseService,
	SecondaryStorage,
} from "@alchemy.run/better-auth";
import { Memory as BetterAuthMemory } from "@alchemy.run/better-auth/Memory";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { getMigrations } from "better-auth/db/migration";
import type * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
	type HoboBetterAuthResolvedConfig,
	readHoboBetterAuthConfig,
} from "./config.js";
import { NodeSqliteDialect } from "./node-sqlite-dialect.js";

export {
	createPostgresBetterAuthDatabaseLayer,
	type PostgresBetterAuthDatabaseOptions,
} from "./postgres-database.js";

export {
	BetterAuth,
	type BetterAuthApiError,
	type BetterAuthInstance,
	BetterAuthMemory,
	BetterAuthMigrationError,
	type BetterAuthProps,
	Database,
	type DatabaseService,
	RuntimeContext,
};

export class HoboBetterAuthUnauthorized extends Data.TaggedError(
	"HoboBetterAuthUnauthorized",
)<{
	readonly message: string;
}> {}

export class HoboBetterAuthUnavailable extends Data.TaggedError(
	"HoboBetterAuthUnavailable",
)<{
	readonly statusCode?: number;
	readonly code?: string;
	readonly message: string;
}> {}

export interface HoboBetterAuthAuthenticatedUser {
	readonly userId: string;
	readonly email: string;
	readonly name: string;
	readonly sessionId: string;
	readonly expiresAtIso: string;
}

export class HoboBetterAuthCurrentUser extends Context.Service<
	HoboBetterAuthCurrentUser,
	HoboBetterAuthAuthenticatedUser
>()("Hobo/BetterAuthCurrentUser") {}

export type HoboBetterAuthOptions = Readonly<{
	readonly id?: string;
	readonly sessionExpiresInSeconds?: number;
	readonly sessionUpdateAgeSeconds?: number;
	readonly storeSessionInDatabase?: boolean;
	readonly enableEmailAndPassword?: boolean;
}>;

export function fingerprintSigningSecret(
	signingSecret: Redacted.Redacted<string>,
): string {
	const digest = createHash("sha256")
		.update(Redacted.value(signingSecret))
		.digest("hex");
	return `sha256:${digest}`;
}

export function createNodeSqliteBetterAuthDatabaseLayer(
	filename: string,
): Layer.Layer<Database> {
	const openDialect = Effect.acquireRelease(
		Effect.sync(() => {
			const dialect = new NodeSqliteDialect(filename);
			return { dialect, type: "sqlite" as const };
		}),
		({ dialect }) => Effect.promise(() => dialect.close()).pipe(Effect.ignore),
	);

	return Layer.succeed(Database, {
		provider: "sqlite",
		runtime: openDialect,
		migrate: {
			identity: { driver: "node:sqlite", path: filename },
			connect: Effect.succeed(
				openDialect.pipe(
					Effect.catchDefect((cause) =>
						Effect.fail(
							new BetterAuthMigrationError({
								message: `Failed to open node:sqlite Better Auth database at ${filename}`,
								cause,
							}),
						),
					),
				),
			),
		},
	});
}

export function buildBetterAuthProps(
	config: HoboBetterAuthResolvedConfig,
	options: HoboBetterAuthOptions = {},
): BetterAuthProps {
	const githubSocial = Option.isSome(config.githubAppOAuth)
		? {
				github: {
					clientId: config.githubAppOAuth.value.clientId,
					clientSecret: Redacted.value(
						config.githubAppOAuth.value.clientSecret,
					),
				},
			}
		: undefined;
	return {
		id: options.id ?? "HoboAuth",
		baseURL: config.baseUrl,
		basePath: config.basePath,
		secret: config.signingSecret,
		migrate: false,
		trustedOrigins: [...config.trustedOrigins],
		emailAndPassword: {
			enabled: options.enableEmailAndPassword ?? true,
		},
		session: {
			expiresIn: options.sessionExpiresInSeconds ?? 60 * 60 * 24 * 7,
			updateAge: options.sessionUpdateAgeSeconds ?? 60 * 60 * 24,
			...(options.storeSessionInDatabase !== undefined
				? { storeSessionInDatabase: options.storeSessionInDatabase }
				: undefined),
		},
		...(githubSocial !== undefined
			? { socialProviders: githubSocial }
			: undefined),
	};
}

export function runHoboBetterAuthMigrations(
	options: HoboBetterAuthOptions = {},
): Effect.Effect<
	{ readonly applied: boolean; readonly signingKeyFingerprint: string },
	Config.ConfigError | BetterAuthMigrationError,
	Database | RuntimeContext
> {
	return Effect.gen(function* () {
		const config = yield* readHoboBetterAuthConfig;
		const database = yield* Database;
		const signingKeyFingerprint = fingerprintSigningSecret(
			config.signingSecret,
		);
		if (database.migrate === undefined) {
			return { applied: false, signingKeyFingerprint };
		}
		const migrate = database.migrate;
		yield* Effect.scoped(
			Effect.gen(function* () {
				const connect = yield* migrate.connect;
				const rawDb = yield* connect;
				const props = buildBetterAuthProps(config, options);
				const migrations = yield* Effect.tryPromise({
					try: () =>
						getMigrations({
							...props,
							database: rawDb,
							secret: Redacted.value(config.signingSecret),
						}),
					catch: (cause) =>
						new BetterAuthMigrationError({
							message: "Failed to prepare Better Auth schema migrations",
							cause,
						}),
				});
				yield* Effect.tryPromise({
					try: () => migrations.runMigrations(),
					catch: (cause) =>
						new BetterAuthMigrationError({
							message: "Failed to apply Better Auth schema migrations",
							cause,
						}),
				});
			}),
		);
		return { applied: true, signingKeyFingerprint };
	});
}

const SCHEMA_CHECK_TIMEOUT_MS = 60_000;

export function verifyHoboBetterAuthSchema(
	options: HoboBetterAuthOptions = {},
): Effect.Effect<
	{ readonly signingKeyFingerprint: string },
	Config.ConfigError | BetterAuthMigrationError,
	Database | RuntimeContext
> {
	return Effect.gen(function* () {
		const config = yield* readHoboBetterAuthConfig;
		const { migrate } = yield* Database;
		if (migrate === undefined) {
			return yield* new BetterAuthMigrationError({
				message:
					"This Better Auth database cannot be inspected, so its schema is unverified",
			});
		}
		const problems = yield* Effect.scoped(
			Effect.gen(function* () {
				const connect = yield* migrate.connect;
				const database = yield* connect;
				return yield* Effect.tryPromise({
					try: async () => {
						const migrations = await getMigrations(
							{
								...buildBetterAuthProps(config, options),
								database,
								secret: Redacted.value(config.signingSecret),
							},
							{ throwOnUnsafe: false },
						);
						const missing = await migrations.compileMigrations();
						return [
							...(missing.replaceAll(";", "").trim() === ""
								? []
								: [`missing schema: ${missing}`]),
							...migrations.unsafeChanges,
							...migrations.schemaProblems,
						];
					},
					catch: (cause) =>
						new BetterAuthMigrationError({
							message: "Failed to inspect the Better Auth schema",
							cause,
						}),
				});
			}),
		).pipe(
			Effect.timeoutOrElse({
				duration: SCHEMA_CHECK_TIMEOUT_MS,
				orElse: () =>
					Effect.fail(
						new BetterAuthMigrationError({
							message: "The Better Auth schema check did not finish in time",
						}),
					),
			}),
		);
		if (problems.length > 0) {
			return yield* new BetterAuthMigrationError({
				message: `The Better Auth store does not fit this version. Run its gated migration first. ${problems.join("; ")}`,
			});
		}
		return {
			signingKeyFingerprint: fingerprintSigningSecret(config.signingSecret),
		};
	});
}

export interface HoboBetterAuthService {
	readonly config: HoboBetterAuthResolvedConfig;
	readonly signingKeyFingerprint: string;
	readonly instance: BetterAuthInstance<BetterAuthProps>;
}

export class HoboBetterAuth extends Context.Service<
	HoboBetterAuth,
	HoboBetterAuthService
>()("Hobo/BetterAuth") {}

export function createHoboBetterAuthLayer(
	options: HoboBetterAuthOptions = {},
): Layer.Layer<HoboBetterAuth, Config.ConfigError, Database> {
	return Layer.effect(
		HoboBetterAuth,
		Effect.gen(function* () {
			const config = yield* readHoboBetterAuthConfig;
			if (Option.isSome(yield* Effect.serviceOption(SecondaryStorage))) {
				return yield* Effect.die(
					new Error(
						"Better Auth would trust a SecondaryStorage before the database, so a session signed out on one box could stay valid on another. Remove it.",
					),
				);
			}
			const props = buildBetterAuthProps(config, options);
			const instance = yield* BetterAuth(props);
			return {
				config,
				signingKeyFingerprint: fingerprintSigningSecret(config.signingSecret),
				instance,
			};
		}),
	);
}

const SessionSnapshotSchema = Schema.Struct({
	user: Schema.Struct({
		id: Schema.NonEmptyString,
		email: Schema.String,
		name: Schema.String,
	}),
	session: Schema.Struct({
		id: Schema.NonEmptyString,
		expiresAt: Schema.Union([Schema.Date, Schema.String]),
	}),
});

const decodeSessionSnapshot = Schema.decodeUnknownSync(SessionSnapshotSchema);

function toAuthenticatedUser(
	raw: NonNullable<
		Awaited<
			ReturnType<
				BetterAuthInstance<BetterAuthProps>["getSession"]
			> extends Effect.Effect<infer A, never, never>
				? A
				: {
						readonly user: {
							readonly id: string;
							readonly email: string;
							readonly name: string;
						};
						readonly session: {
							readonly id: string;
							readonly expiresAt: Date | string;
						};
					}
		>
	>,
): HoboBetterAuthAuthenticatedUser {
	const parsed = decodeSessionSnapshot(raw);
	const expiresAtIso =
		parsed.session.expiresAt instanceof Date
			? parsed.session.expiresAt.toISOString()
			: parsed.session.expiresAt;
	return {
		userId: parsed.user.id,
		email: parsed.user.email,
		name: parsed.user.name,
		sessionId: parsed.session.id,
		expiresAtIso,
	};
}

export function resolveHoboBetterAuthSession(
	headers?: Headers,
): Effect.Effect<
	HoboBetterAuthAuthenticatedUser,
	HoboBetterAuthUnauthorized | HoboBetterAuthUnavailable,
	HoboBetterAuth | RuntimeContext | HttpServerRequest.HttpServerRequest
> {
	return Effect.gen(function* () {
		const auth = yield* HoboBetterAuth;
		const lookup =
			headers !== undefined
				? auth.instance.getSession(headers)
				: auth.instance.getSession();
		const session = yield* lookup.pipe(
			Effect.mapError(
				(error) =>
					new HoboBetterAuthUnavailable({
						statusCode: error.statusCode,
						...(error.body?.code !== undefined
							? { code: error.body.code }
							: undefined),
						message: `Better Auth session lookup failed (${error.statusCode})`,
					}),
			),
			Effect.catchDefect((defect) =>
				Effect.fail(
					new HoboBetterAuthUnavailable({
						message:
							defect instanceof Error
								? defect.message
								: "Better Auth session lookup defect",
					}),
				),
			),
		);
		if (session === null) {
			return yield* new HoboBetterAuthUnauthorized({
				message: "Authentication required",
			});
		}
		return toAuthenticatedUser(session);
	});
}

export function createHoboBetterAuthHttpApp(options: {
	readonly protectedHandler: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HoboBetterAuthCurrentUser | HttpServerRequest.HttpServerRequest
	>;
}) {
	return Effect.gen(function* () {
		const auth = yield* HoboBetterAuth;
		const request = yield* HttpServerRequest.HttpServerRequest;
		const pathname = new URL(request.url, auth.config.baseUrl).pathname;
		if (
			pathname === auth.config.basePath ||
			pathname.startsWith(`${auth.config.basePath}/`)
		) {
			const response = yield* auth.instance.fetch;
			if (
				pathname !== `${auth.config.basePath}/sign-out` ||
				response.status >= 300
			) {
				return response;
			}
			const remaining = yield* Effect.result(resolveHoboBetterAuthSession());
			return remaining._tag === "Failure" &&
				remaining.failure._tag === "HoboBetterAuthUnauthorized"
				? response
				: HttpServerResponse.jsonUnsafe(
						{ error: "sign_out_unconfirmed", code: "AUTH_BACKEND_ERROR" },
						{ status: 503 },
					);
		}
		if (pathname === "/healthz") {
			return HttpServerResponse.jsonUnsafe({ status: "ok" }, { status: 200 });
		}
		const resolved = yield* Effect.result(resolveHoboBetterAuthSession());
		if (resolved._tag === "Failure") {
			if (resolved.failure._tag === "HoboBetterAuthUnauthorized") {
				return HttpServerResponse.jsonUnsafe(
					{ error: "unauthorized" },
					{ status: 401 },
				);
			}
			return HttpServerResponse.jsonUnsafe(
				{
					error: "authentication_unavailable",
					code: resolved.failure.code ?? "AUTH_BACKEND_ERROR",
				},
				{ status: 503 },
			);
		}
		return yield* options.protectedHandler.pipe(
			Effect.provideService(HoboBetterAuthCurrentUser, resolved.success),
		);
	});
}

export { type HoboBetterAuthResolvedConfig, readHoboBetterAuthConfig };
