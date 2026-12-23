import { recipeTemplates } from "@hobo/cloud-defaults/deployment-recipes";
import {
	createInMemoryIdempotencyStore,
	createPostgresMigrationDriver,
	createPrismaClaimableDatabaseDriver,
	createPrismaClaimablePostgresCandidate,
	createPrismaClient,
	PRISMA_DEFINITION_ID,
	type ProcessRunner,
	type SecretCustodyPort,
	type SecretResolverPort,
} from "@hobo/data-prisma-postgres";
import { SecretValue } from "@hobo/manifest-bindings";
import type { SelectionCandidate } from "@hobo/manifest-profiles";
import { parseSecretRef } from "@hobo/secrets-locators";
import { registerProviderYard } from "@hobo/yards";
import { composeYard } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { compileRecipe, parseSolutionRecipe } from "../src/index.js";
import { fixtureYard } from "./catalog.js";
import {
	CATALOG,
	catalogDigestOf,
	compileInputFor,
	connectivity,
	NOW,
} from "./fixtures.js";

const DAY = 24 * 60 * 60 * 1000;
const PASSWORD = "fixture-only-password";
const CREATE_DB_OUTPUT = JSON.stringify({
	success: true,
	connectionString: `postgresql://fixture_user:${PASSWORD}@db.prisma.io:5432/postgres?sslmode=require`,
	claimUrl:
		"https://create-db.prisma.io/claim?projectID=proj_fake000000000000&utm_source=create-db&utm_medium=cli",
	deletionDate: new Date(NOW + DAY).toISOString(),
	region: "us-east-1",
	name: new Date(NOW).toISOString(),
	projectId: "proj_fake000000000000",
});

function recordingRunner(stdout = "") {
	const runs: {
		argv: readonly string[];
		env: Readonly<Record<string, string>>;
	}[] = [];
	const runner: ProcessRunner = {
		async run(argv, options) {
			runs.push({ argv, env: options.env });
			return { code: 0, stdout, stderr: "" };
		},
	};
	return { runner, runs };
}

function memoryCustody(): SecretCustodyPort & SecretResolverPort {
	const values = new Map<string, string>();
	return {
		async deposit(value, scope) {
			const ref = `hobo-secret://test-vault/${scope.providerId}/secret-${values.size + 1}#value`;
			values.set(ref, value);
			return ref;
		},
		async resolve(ref) {
			const value = values.get(ref);
			if (value === undefined) throw new Error("unknown secret ref");
			return new SecretValue(parseSecretRef(ref), value);
		},
	};
}

function prismaYard(custody: SecretCustodyPort, runner: ProcessRunner) {
	const clock = () => NOW;
	const driver = createPrismaClaimableDatabaseDriver({
		client: createPrismaClient({
			runner,
			store: createInMemoryIdempotencyStore(),
			clock,
		}),
		custody,
		clock,
	});
	const data = {
		productDefinitionId: PRISMA_DEFINITION_ID,
		build: ({ resourceRef }: { readonly resourceRef: string }) =>
			Effect.promise(async () => {
				const { binding } = await driver.provision({
					resourceRef,
					idempotencyKey: "recipe-prisma-binding-0001",
				});
				if (binding === undefined)
					throw new Error("the Prisma driver returned no binding");
				return { resources: [] as const, binding, boundDependencies: [] };
			}),
	};
	return registerProviderYard(
		composeYard("data", { provider: "prisma", regions: [], bindings: [] }),
		{ mappings: { data }, providers: () => Layer.empty },
	);
}

function compileIssueTracker(
	database: ReturnType<typeof prismaYard>,
	candidate: SelectionCandidate,
) {
	const recipe = parseSolutionRecipe(
		recipeTemplates.claimableIssueTracker(
			fixtureYard("app", "vercel", { api: "vercel.sponsored-api/v1" }),
			database,
		),
	);
	const catalog = CATALOG.map((row) =>
		row.definitionId === PRISMA_DEFINITION_ID ? candidate : row,
	);
	return {
		recipe,
		compiled: compileRecipe(
			compileInputFor(recipe, {
				catalog,
				catalogDigest: catalogDigestOf(catalog),
			}),
		),
	};
}

it("carries a Prisma database from the recipe to a PostgreSQL client by secret reference", async () => {
	const custody = memoryCustody();
	const createDb = recordingRunner(CREATE_DB_OUTPUT);
	const database = prismaYard(custody, createDb.runner);
	const { recipe, compiled } = compileIssueTracker(
		database,
		createPrismaClaimablePostgresCandidate({
			creatorAuthorityAfterClaim: "rotatable",
			evidenceExpiresAtMs: NOW + DAY,
		}),
	);
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.rejections));
	expect(createDb.runs).toEqual([]);

	const [edge] = compiled.topology.bindings;
	if (edge === undefined) throw new Error("the recipe resolved no binding");
	expect(edge).toMatchObject({ edgeId: "web-db", crossYard: true });
	const placement = recipe.placements.find((row) => row.placementId === "db");
	expect(placement?.yard).toBe(database);

	const { binding } = await Effect.runPromise(
		database.mappings.data.build({ resourceRef: edge.toResourceRef }),
	);
	expect(createDb.runs).toHaveLength(1);
	expect(binding).toMatchObject({
		provider: "prisma",
		resourceRef: edge.toResourceRef,
		capabilityProfileRef: placement?.satisfiesProfileId,
		bindingProfileRef: edge.bindingProfileRef,
		endpoints: [
			{
				protocol: "postgresql",
				addressRef: { host: "db.prisma.io", port: 5432, tls: true },
			},
		],
	});
	expect(JSON.stringify(binding)).not.toContain(PASSWORD);
	expect(
		connectivity
			.resolve({
				bindingProfileRef: binding.bindingProfileRef,
				runtimeModel: "serverless_faas",
				providerId: "vercel",
			})
			.find((row) => row.id === edge.connectivityImplementationId)?.projection,
	).toBe("environment-secret-ref");

	if (binding.credentialRef === undefined)
		throw new Error("the binding carries no credential reference");
	const client = recordingRunner();
	await createPostgresMigrationDriver({
		runner: client.runner,
		resolver: custody,
	}).dump({ credentialRef: binding.credentialRef, filePath: "database.dump" });
	expect(client.runs).toHaveLength(1);
	expect(client.runs[0]?.env).toMatchObject({
		PGHOST: "db.prisma.io",
		PGPORT: "5432",
		PGUSER: "fixture_user",
		PGDATABASE: "postgres",
		PGPASSWORD: PASSWORD,
		PGSSLMODE: "require",
	});
	expect(client.runs[0]?.argv.join(" ")).not.toContain(PASSWORD);
});

it("refuses the shipped Prisma candidate until credential rotation after a claim is verified", () => {
	const createDb = recordingRunner(CREATE_DB_OUTPUT);
	const { compiled } = compileIssueTracker(
		prismaYard(memoryCustody(), createDb.runner),
		createPrismaClaimablePostgresCandidate({ evidenceExpiresAtMs: NOW + DAY }),
	);
	expect(compiled).toMatchObject({
		ok: false,
		rejections: expect.arrayContaining([
			expect.objectContaining({
				code: "STRONG_CLAIM_REQUIRED",
				placementId: "db",
			}),
		]),
	});
	expect(createDb.runs).toEqual([]);
});
