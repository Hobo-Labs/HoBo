import {
	SCHEMA_IR_CONTRACT,
	type SchemaColumn,
	type SchemaIndex,
	type SchemaIr,
	type SchemaTable,
} from "@hobo/core";

function col(
	overrides: Partial<SchemaColumn> & Pick<SchemaColumn, "name" | "type">,
): SchemaColumn {
	return Object.freeze({
		nullable: false,
		primaryKey: false,
		unique: false,
		...overrides,
	});
}

function tbl(
	name: string,
	columns: readonly SchemaColumn[],
	indexedColumns: readonly string[] = [],
): SchemaTable {
	return Object.freeze({
		name,
		columns: Object.freeze([...columns]),
		indexes: Object.freeze(
			indexedColumns.map(
				(column): SchemaIndex =>
					Object.freeze({
						name: `${name}_${column}_idx`,
						columns: Object.freeze([column]),
						unique: false,
					}),
			),
		),
	});
}

const user: SchemaTable = tbl("user", [
	col({ name: "id", type: "text", primaryKey: true, unique: true }),
	col({ name: "name", type: "text" }),
	col({ name: "email", type: "text", unique: true }),
	col({ name: "emailVerified", type: "boolean" }),
	col({ name: "image", type: "text", nullable: true }),
	col({ name: "createdAt", type: "timestamp with time zone" }),
	col({ name: "updatedAt", type: "timestamp with time zone" }),
]);

const session: SchemaTable = tbl(
	"session",
	[
		col({ name: "id", type: "text", primaryKey: true, unique: true }),
		col({ name: "expiresAt", type: "timestamp with time zone" }),
		col({ name: "token", type: "text", unique: true }),
		col({ name: "createdAt", type: "timestamp with time zone" }),
		col({ name: "updatedAt", type: "timestamp with time zone" }),
		col({ name: "ipAddress", type: "text", nullable: true }),
		col({ name: "userAgent", type: "text", nullable: true }),
		col({ name: "userId", type: "text" }),
	],
	["userId"],
);

const account: SchemaTable = tbl(
	"account",
	[
		col({ name: "id", type: "text", primaryKey: true, unique: true }),
		col({ name: "accountId", type: "text" }),
		col({ name: "providerId", type: "text" }),
		col({ name: "userId", type: "text" }),
		col({ name: "accessToken", type: "text", nullable: true }),
		col({ name: "refreshToken", type: "text", nullable: true }),
		col({ name: "idToken", type: "text", nullable: true }),
		col({
			name: "accessTokenExpiresAt",
			type: "timestamp with time zone",
			nullable: true,
		}),
		col({
			name: "refreshTokenExpiresAt",
			type: "timestamp with time zone",
			nullable: true,
		}),
		col({ name: "scope", type: "text", nullable: true }),
		col({ name: "password", type: "text", nullable: true }),
		col({ name: "createdAt", type: "timestamp with time zone" }),
		col({ name: "updatedAt", type: "timestamp with time zone" }),
	],
	["userId"],
);

const verification: SchemaTable = tbl(
	"verification",
	[
		col({ name: "id", type: "text", primaryKey: true, unique: true }),
		col({ name: "identifier", type: "text" }),
		col({ name: "value", type: "text" }),
		col({ name: "expiresAt", type: "timestamp with time zone" }),
		col({ name: "createdAt", type: "timestamp with time zone" }),
		col({ name: "updatedAt", type: "timestamp with time zone" }),
	],
	["identifier"],
);

const sessionWithActiveOrganization: SchemaTable = tbl(
	"session",
	[
		...session.columns,
		col({ name: "activeOrganizationId", type: "text", nullable: true }),
	],
	["userId"],
);

const organization: SchemaTable = tbl("organization", [
	col({ name: "id", type: "text", primaryKey: true, unique: true }),
	col({ name: "name", type: "text" }),
	col({ name: "slug", type: "text", unique: true }),
	col({ name: "logo", type: "text", nullable: true }),
	col({ name: "createdAt", type: "timestamp with time zone" }),
	col({ name: "metadata", type: "text", nullable: true }),
]);

const member: SchemaTable = tbl(
	"member",
	[
		col({ name: "id", type: "text", primaryKey: true, unique: true }),
		col({ name: "organizationId", type: "text" }),
		col({ name: "userId", type: "text" }),
		col({ name: "role", type: "text" }),
		col({ name: "createdAt", type: "timestamp with time zone" }),
	],
	["organizationId", "userId"],
);

const invitation: SchemaTable = tbl(
	"invitation",
	[
		col({ name: "id", type: "text", primaryKey: true, unique: true }),
		col({ name: "organizationId", type: "text" }),
		col({ name: "email", type: "text" }),
		col({ name: "role", type: "text", nullable: true }),
		col({ name: "status", type: "text" }),
		col({ name: "expiresAt", type: "timestamp with time zone" }),
		col({ name: "createdAt", type: "timestamp with time zone" }),
		col({ name: "inviterId", type: "text" }),
	],
	["organizationId", "email"],
);

export interface BetterAuthForeignKey {
	readonly table: string;
	readonly column: string;
	readonly references: string;
}

export const BETTER_AUTH_FOREIGN_KEYS: readonly BetterAuthForeignKey[] =
	Object.freeze(
		[
			{ table: "session", column: "userId", references: "user" },
			{ table: "account", column: "userId", references: "user" },
			{
				table: "member",
				column: "organizationId",
				references: "organization",
			},
			{ table: "member", column: "userId", references: "user" },
			{
				table: "invitation",
				column: "organizationId",
				references: "organization",
			},
			{ table: "invitation", column: "inviterId", references: "user" },
		].map((key) => Object.freeze(key)),
	);

export const BETTER_AUTH_RELATIONAL_TABLES = Object.freeze([
	user,
	session,
	account,
	verification,
] as const);

export const BETTER_AUTH_RELATIONAL_SCHEMA_IR: SchemaIr = Object.freeze({
	contract: SCHEMA_IR_CONTRACT,
	dialect: "postgres",
	tables: BETTER_AUTH_RELATIONAL_TABLES,
});

const BETTER_AUTH_ORGANIZATION_SCHEMA_IR: SchemaIr = Object.freeze({
	contract: SCHEMA_IR_CONTRACT,
	dialect: "postgres",
	tables: Object.freeze([
		user,
		sessionWithActiveOrganization,
		account,
		verification,
		organization,
		member,
		invitation,
	]),
});

export function buildBetterAuthRelationalSchemaIr(config: {
	readonly organizations: { readonly enabled: boolean };
}): SchemaIr {
	if (!config.organizations.enabled) return BETTER_AUTH_RELATIONAL_SCHEMA_IR;
	return BETTER_AUTH_ORGANIZATION_SCHEMA_IR;
}
