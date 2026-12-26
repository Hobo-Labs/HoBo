import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	createRegistryFromProviders,
} from "@hobo/control-plane";
import {
	openCatalogAuthority,
	openCatalogs,
} from "@hobo/control-plane/catalogs";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import {
	createHoboCli,
	createPlanCommand,
	createUpCommand,
} from "../src/index.js";

it("refuses in the plan what up refuses, with the owner's reason", async () => {
	const project = mkdtempSync(join(tmpdir(), "hobo-plan-catalog-"));
	const store = createRuntimeLocalEventStore({
		dataDir: join(project, "store"),
	});
	onTestFinished(() => {
		store.close();
		rmSync(project, { recursive: true, force: true });
	});
	writeFileSync(
		join(project, "hobo.bindle.json"),
		JSON.stringify({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: { orders: { type: "data.v1", port: "kv" } },
		}),
	);
	const registry = createRegistryFromProviders([createCloudflareProvider()]);
	const session = {
		tenant: "acme",
		principal: { kind: "user" as const, id: "idp.example/ada" },
		token: "session",
		issuedAt: "2026-12-01T00:00:00.000Z",
	};
	const runtime = {
		deployment: { kind: "cloud" as const },
		store,
		actorHost: createInMemoryActorHost(),
		executor: createInProcessExecutor({
			iac: {
				id: "mock",
				preview: async () => ({ summary: "preview", changes: 1 }),
				apply: async () => ({}),
				destroy: async () => {},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
		broker: createInProcessCredentialBroker(),
		registry,
		catalogs: openCatalogAuthority({ store }),
	};
	const cli = createHoboCli({
		commands: {
			plan: createPlanCommand({ runtime, session }),
			up: createUpCommand({ runtime, session }),
		},
	});
	const run = async (command: string) =>
		JSON.parse((await cli.run([command, "--json"], { cwd: project })).stdout);
	const member = { tenant: "acme", principal: "idp.example/ada" };
	const { id } = await openOrganizations({
		store,
		member,
		newId: () => "acme-1",
		mayAssignProject: async () => true,
	}).create("Acme");
	expect(await run("plan")).toMatchObject({ ok: true });
	const [provider = ""] = registry.providers();
	await openCatalogs({ store, member, registry }).decideShared(
		id,
		provider,
		"blocked",
		"No contract",
	);
	for (const command of ["plan", "up"]) {
		const refused = await run(command);
		expect(refused.ok).toBe(false);
		expect(JSON.stringify(refused)).toContain("No contract");
	}
});
