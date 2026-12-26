import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createHoboCli,
	createPlanCommand,
	createUpCommand,
	deploymentIdFor,
	persistSession,
} from "@hobo/commands";
import { expect, it, onTestFinished } from "vitest";
import { openHomeRuntime } from "../src/home-runtime.js";
import { homeOrganization } from "./support/home-organization.js";

const CLOUDFLARE = "@hobo/cloud-cloudflare";

it("plans and deploys only what the project's organization allows", async () => {
	const project = mkdtempSync(path.join(tmpdir(), "hobo-org-catalog-"));
	onTestFinished(() => rmSync(project, { recursive: true, force: true }));
	writeFileSync(
		path.join(project, "hobo.bindle.json"),
		JSON.stringify({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: { orders: { type: "data.v1", port: "kv" } },
		}),
	);
	await persistSession(project, {
		tenant: "acme",
		principal: { kind: "user", id: "user:deployer" },
		token: "session",
		issuedAt: "2026-12-01T00:00:00.000Z",
	});
	const home = path.join(project, "home");
	const runtime = await openHomeRuntime(home, { env: {} });
	const cli = createHoboCli({
		commands: {
			plan: createPlanCommand({ runtime }),
			up: createUpCommand({ runtime }),
		},
	});
	const run = async (verb: string) =>
		(await cli.run([verb, "--json"], { cwd: project })).stdout;
	expect(await run("plan")).toContain("hobo plan ok");

	const consolePath = path.join(home, "console");
	writeFileSync(consolePath, "not a directory");
	for (const verb of ["plan", "up"]) {
		const result = await cli.run([verb, "--json"], { cwd: project });
		expect(result.exitCode, verb).not.toBe(0);
		expect(result.stdout).not.toContain('"provider":"@hobo/cloud-cloudflare"');
	}
	rmSync(consolePath);

	const { id, catalogs } = await homeOrganization(
		home,
		"acme",
		deploymentIdFor(project),
		runtime.registry,
	);
	for (const name of [CLOUDFLARE, "cloudflare"]) {
		await catalogs.decideShared(id, name, "blocked", "No contract");
		for (const verb of ["plan", "up"])
			expect(await run(verb), name).toContain(
				`Acme does not allow ${CLOUDFLARE}: No contract.`,
			);
		await catalogs.decideShared(id, name, "approved", "");
		expect(await run("plan"), name).toContain("hobo plan ok");
	}
	expect(await run("up")).toContain('"provider":"@hobo/cloud-cloudflare"');
});
