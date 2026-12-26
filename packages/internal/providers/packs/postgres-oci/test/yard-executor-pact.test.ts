import { readFileSync } from "node:fs";
import { SecretValue } from "@hobo/manifest-bindings";
import {
	isPackError,
	type PackConfigurationInput,
	parsePackConfiguration,
} from "@hobo/packs-framework";
import { parseSecretRef } from "@hobo/secrets-locators";
import { beforeEach, expect, it } from "vitest";
import {
	buildPgDumpArgv,
	buildPostgresBinding,
	buildPostgresContainerSpec,
	type PgDumpOptions,
	type PostgresBindingInput,
	runPostgresCommand,
} from "../src/index.js";
import { verifiedPostgresPack } from "./harness.js";

type Request =
	| {
			readonly path: "/packs/postgres/deployments";
			readonly body: PackConfigurationInput;
	  }
	| { readonly path: "/packs/postgres/probes" }
	| {
			readonly path: "/packs/postgres/backups";
			readonly body: PgDumpOptions & {
				readonly appendArgv?: readonly string[];
			};
	  }
	| {
			readonly path: "/packs/postgres/bindings";
			readonly body: PostgresBindingInput;
	  };

type Interaction = {
	readonly description: string;
	readonly request: Request;
	readonly response: { readonly status: number; readonly body: object };
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL(
			"../contracts/pack-postgres-oci-yard-executor.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);

const manifest = verifiedPostgresPack();
const CREDENTIAL = "synthetic-superuser-credential";
const spawned: {
	argv: readonly string[];
	env: Readonly<Record<string, string>>;
}[] = [];

beforeEach(() => {
	spawned.length = 0;
});

async function answer(request: Request): Promise<object> {
	switch (request.path) {
		case "/packs/postgres/deployments":
			return buildPostgresContainerSpec(
				manifest,
				parsePackConfiguration(manifest, request.body),
			);
		case "/packs/postgres/probes":
			return manifest.probes;
		case "/packs/postgres/backups": {
			const { appendArgv = [], ...options } = request.body;
			const built = buildPgDumpArgv(options);
			const command = { ...built, argv: [...built.argv, ...appendArgv] };
			await runPostgresCommand(
				{
					run: async (argv, { env }) => {
						spawned.push({ argv, env });
						return { code: 0, stdout: "", stderr: "" };
					},
				},
				{
					resolve: async (ref) =>
						new SecretValue(parseSecretRef(ref), CREDENTIAL),
				},
				command,
			);
			return command;
		}
		case "/packs/postgres/bindings":
			return buildPostgresBinding(manifest, request.body);
	}
}

async function respond(request: Request): Promise<Interaction["response"]> {
	try {
		return { status: 200, body: await answer(request) };
	} catch (error) {
		if (!isPackError(error)) throw error;
		return { status: 422, body: { code: error.code, message: error.message } };
	}
}

it.each(pact.interactions)("$description", async ({ request, response }) => {
	expect(await respond(request)).toEqual(response);

	const runs =
		request.path === "/packs/postgres/backups" && response.status === 200;
	expect(spawned).toHaveLength(runs ? 1 : 0);
	for (const { argv, env } of spawned) {
		expect(env.PGPASSWORD).toBe(CREDENTIAL);
		expect(argv.join(" ")).not.toContain(CREDENTIAL);
	}
});
