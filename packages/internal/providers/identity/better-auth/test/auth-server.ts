import type { SecondaryStorage } from "@alchemy.run/better-auth";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { getMigrations } from "better-auth/db/migration";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
	createHoboBetterAuthHttpApp,
	createHoboBetterAuthLayer,
	Database,
	HoboBetterAuthCurrentUser,
	RuntimeContext,
} from "../src/alchemy/index.js";

const MeResponseSchema = Schema.Struct({
	userId: Schema.NonEmptyString,
	email: Schema.String,
	name: Schema.String,
	sessionId: Schema.NonEmptyString,
});
export const decodeMeResponse = Schema.decodeUnknownSync(MeResponseSchema);

export const SHARED_OWNER_SIGNING_SECRET =
	"hobo-owner-brokered-better-auth-signing-secret-v1-32bytes!";

export function extractCookieHeader(headers: Record<string, string>): string {
	const raw = headers["set-cookie"] ?? "";
	return raw
		.split(/,(?=\s*[A-Za-z0-9_.-]+=)/u)
		.map((part) => part.split(";")[0]?.trim() ?? "")
		.filter((part) => part.length > 0)
		.join("; ");
}

export function buildConfigLayer(options: {
	readonly baseUrl: string;
	readonly signingSecret?: string;
	readonly trustedOrigins?: string;
}) {
	return ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			HOBO_AUTH_SECRET: options.signingSecret ?? SHARED_OWNER_SIGNING_SECRET,
			HOBO_AUTH_BASE_URL: options.baseUrl,
			HOBO_AUTH_BASE_PATH: "/api/auth",
			HOBO_AUTH_TRUSTED_ORIGINS:
				options.trustedOrigins ??
				`${options.baseUrl},http://box-b.hobo.localhost`,
		}),
	);
}

export function createBetterAuthTables(database: Layer.Layer<Database>) {
	return Effect.runPromise(
		Effect.gen(function* () {
			const { migrate } = yield* Database;
			if (migrate === undefined)
				return yield* Effect.die("this database cannot be migrated");
			const connect = yield* migrate.connect;
			const connection = yield* connect;
			const migrations = yield* Effect.promise(() =>
				getMigrations({
					database: connection,
					emailAndPassword: { enabled: true },
					secret: SHARED_OWNER_SIGNING_SECRET,
				}),
			);
			yield* Effect.promise(() => migrations.runMigrations());
		}).pipe(
			Effect.scoped,
			Effect.provide(Layer.merge(database, RuntimeContext.phantom)),
		),
	);
}

export function createAuthServerLayer(options: {
	readonly database: Layer.Layer<Database>;
	readonly baseUrl: string;
	readonly secondaryStorage?: Layer.Layer<SecondaryStorage>;
	readonly signingSecret?: string;
	readonly trustedOrigins?: string;
}) {
	const configLayer = buildConfigLayer({
		baseUrl: options.baseUrl,
		signingSecret: options.signingSecret,
		trustedOrigins: options.trustedOrigins,
	});
	const authDeps =
		options.secondaryStorage !== undefined
			? Layer.mergeAll(options.database, options.secondaryStorage, configLayer)
			: Layer.mergeAll(options.database, configLayer);
	const authLayer = createHoboBetterAuthLayer({
		id: "HoboAuthTest",
		storeSessionInDatabase: true,
	}).pipe(Layer.provide(authDeps));

	const httpApp = createHoboBetterAuthHttpApp({
		protectedHandler: Effect.gen(function* () {
			const user = yield* HoboBetterAuthCurrentUser;
			return HttpServerResponse.jsonUnsafe(
				{
					userId: user.userId,
					email: user.email,
					name: user.name,
					sessionId: user.sessionId,
				},
				{ status: 200 },
			);
		}),
	});

	return HttpServer.serve()(httpApp).pipe(
		Layer.provide(Layer.mergeAll(authLayer, RuntimeContext.phantom)),
		Layer.provideMerge(NodeHttpServer.layerTest),
	);
}
