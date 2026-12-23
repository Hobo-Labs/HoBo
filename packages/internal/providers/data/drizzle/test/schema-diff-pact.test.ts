import type { SchemaIr } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { expect, test } from "vitest";
import pact from "../contracts/pacts/schema-diff-engine.pact.json" with {
	type: "json",
};
import {
	createDrizzleDiffEngine,
	DrizzleAdapterError,
	ingestDrizzleSchema,
} from "../src/index.js";
import { column, indexBuilder, table, view } from "./fixtures.js";

type Body = (typeof pact.interactions)[number]["request"]["body"];

const SCHEMA_EXPORTS: JsonObject = {
	users: table(
		"users",
		{
			id: column("id", {
				columnType: "PgSerial",
				sqlType: "serial",
				primary: true,
				notNull: true,
			}),
			email: column("email", {
				sqlType: "varchar(320)",
				notNull: true,
				isUnique: true,
			}),
		},
		{
			extraConfigBuilder: () => [
				indexBuilder("users_email_idx", ["email"], true),
			],
		},
	),
	activeUsersView: view("active_users"),
};

function schemaModule(exportNames: readonly string[]): JsonObject {
	return Object.fromEntries(
		Object.entries(SCHEMA_EXPORTS).filter(([name]) =>
			exportNames.includes(name),
		),
	);
}

function schemaAt(ref: string | undefined): SchemaIr {
	const name = ref?.replace("hobo.schema-ir/v1#", "");
	return ingestDrizzleSchema(schemaModule(name === undefined ? [] : [name]))
		.schema;
}

function answer(path: string, body: Body) {
	const plan = () =>
		createDrizzleDiffEngine().diff(
			schemaAt(body.currentRef),
			schemaAt(body.desiredRef),
		);
	switch (path) {
		case "/schema-diff/ingest":
			return ingestDrizzleSchema(schemaModule(body.moduleExports ?? []));
		case "/schema-diff/diff":
			return plan();
		case "/schema-diff/emit-sql":
			return createDrizzleDiffEngine({
				toolchainPresent: body.toolchainPresent === true,
				emitSql: ({ steps }) =>
					steps
						.slice(0, body.emittedStepCount)
						.map((step) => ({ step, sql: "select 1" })),
			}).emitSql?.(plan());
		default:
			throw new Error(`no provider for ${path}`);
	}
}

function answerOrRefusal(path: string, body: Body) {
	try {
		return answer(path, body);
	} catch (error) {
		if (!(error instanceof DrizzleAdapterError)) throw error;
		const { code, message, remediation } = error;
		return {
			code,
			message: message.replace(` Remediation: ${remediation}`, ""),
			remediation,
		};
	}
}

test.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answerOrRefusal(request.path, request.body)).toEqual(response.body);
});
