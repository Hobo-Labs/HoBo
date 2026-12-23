import { DatabaseSync } from "node:sqlite";
import { runInPlaceEvolve } from "@hobo/data-core";
import { createPgExecutor, createPostgresEngine } from "@hobo/data-postgres";
import { createSqliteSchemaApplyPort } from "@hobo/data-sqlite";
import type { createMemorySecretsPort } from "@hobo/identity-core";
import {
	type BetterAuthBundlePlan,
	campSecretNameFromBetterAuthRef,
	planBetterAuthPostgresMigration,
	planBetterAuthRelationalMigrations,
	planBetterAuthSqliteMigration,
	readBetterAuthPostgresSchema,
	readBetterAuthSqliteSchema,
} from "@hobo/packs-better-auth";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { Schema } from "effect";
import type pg from "pg";

export const ISSUER_ORIGIN = "https://auth.camp-test.example";

const decodeSession = Schema.decodeUnknownSync(
	Schema.NullOr(
		Schema.Struct({
			session: Schema.Struct({ id: Schema.NonEmptyString }),
			user: Schema.Struct({ email: Schema.NonEmptyString }),
		}),
	),
);

export async function migrateBetterAuthStore(
	path: string,
	bundlePlan: BetterAuthBundlePlan,
) {
	const port = createSqliteSchemaApplyPort({ path });
	try {
		const currentSchema = await readBetterAuthSqliteSchema(
			(sql) => port.verify(sql),
			bundlePlan.config,
		);
		return await runInPlaceEvolve({
			port,
			plan: planBetterAuthSqliteMigration(
				planBetterAuthRelationalMigrations(bundlePlan, { currentSchema }),
				{ storeId: path },
			),
			compatGate: () => ({
				gateId: "better-auth-host",
				consumersOnSourceSchema: [],
				verifiedAt: new Date().toISOString(),
			}),
		});
	} finally {
		port.close();
	}
}

export async function migrateBetterAuthPostgresStore(
	pool: pg.Pool,
	namespace: string,
	bundlePlan: BetterAuthBundlePlan,
) {
	const { schema: port, dropSchemaSnapshot } = createPostgresEngine({
		executor: createPgExecutor(pool),
		namespace,
		schemaTables: planBetterAuthRelationalMigrations(
			bundlePlan,
		).desiredSchema.tables.map((table) => table.name),
	});
	if (port === undefined) throw new Error("no schema port");
	const currentSchema = await readBetterAuthPostgresSchema(
		(sql) => port.verify(sql),
		bundlePlan.config,
	);
	const result = await runInPlaceEvolve({
		port,
		plan: planBetterAuthPostgresMigration(
			planBetterAuthRelationalMigrations(bundlePlan, { currentSchema }),
			{ storeId: namespace },
		),
		compatGate: () => ({
			gateId: "better-auth-host",
			consumersOnSourceSchema: [],
			verifiedAt: new Date().toISOString(),
		}),
	});
	if (result.snapshot !== undefined) await dropSchemaSnapshot(result.snapshot);
	return result;
}

export function betterAuthOptions(
	database: DatabaseSync | pg.Pool,
	bundlePlan: BetterAuthBundlePlan,
	secret: string,
) {
	return {
		database,
		secret,
		baseURL: ISSUER_ORIGIN,
		basePath: bundlePlan.config.basePath,
		trustedOrigins: [ISSUER_ORIGIN],
		emailAndPassword: { enabled: true },
		plugins: bundlePlan.config.organizations.enabled ? [organization()] : [],
	};
}

export function betterAuthClient(
	bundlePlan: BetterAuthBundlePlan,
	deliver: (request: Request) => Promise<Response>,
) {
	const send = (
		path: string,
		cookie: string,
		body?: Readonly<Record<string, string>>,
	) =>
		deliver(
			new Request(`${ISSUER_ORIGIN}${bundlePlan.config.basePath}${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					origin: ISSUER_ORIGIN,
					cookie,
					...(body === undefined
						? undefined
						: { "content-type": "application/json" }),
				},
				...(body === undefined ? undefined : { body: JSON.stringify(body) }),
			}),
		);
	return {
		async signUp(email: string): Promise<string> {
			const response = await send("/sign-up/email", "", {
				email,
				name: "Session Owner",
				password: "synthetic-fixture-password",
			});
			if (response.status !== 200) {
				throw new Error(`sign-up failed with ${response.status}`);
			}
			return response.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";")[0])
				.join("; ");
		},
		async session(cookie: string) {
			const response = await send("/get-session", cookie);
			return decodeSession(await response.json());
		},
		async signOut(cookie: string): Promise<number> {
			return (await send("/sign-out", cookie, {})).status;
		},
	};
}

export async function startBetterAuthBox(options: {
	readonly sessionStorePath: string;
	readonly bundlePlan: BetterAuthBundlePlan;
	readonly campAuthority: string;
	readonly secrets: ReturnType<typeof createMemorySecretsPort>;
}) {
	const { bundlePlan } = options;
	const signing = await options.secrets.access(
		campSecretNameFromBetterAuthRef(
			bundlePlan.config.secretRef,
			options.campAuthority,
		),
	);
	if (signing.status !== "ok" || !signing.material) {
		throw new Error("signing secret unavailable");
	}
	const database = new DatabaseSync(options.sessionStorePath);
	const auth = betterAuth(
		betterAuthOptions(database, bundlePlan, signing.material),
	);
	return {
		...betterAuthClient(bundlePlan, (request) => auth.handler(request)),
		stop(): void {
			database.close();
		},
	};
}
