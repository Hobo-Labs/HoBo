import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type CliContext,
	createFixtureSession,
	persistSession,
} from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";

import {
	createClaimCommand,
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";

const HELLO_BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://registry.example.com/hello-bindle@sha256:abc123",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
			bind: ["sessions"],
		},
		sessions: { type: "data.v1", port: "kv" },
	},
};

let openStores: RuntimeLocalEventStore[] = [];
afterEach(() => {
	for (const store of openStores) store.close();
	openStores = [];
});

async function withProject(
	callback: (cwd: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-claim-"));
	await writeFile(
		path.join(dir, "hobo.bindle.json"),
		`${JSON.stringify(HELLO_BINDLE, null, 2)}\n`,
	);
	try {
		await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// biome-ignore lint/suspicious/noExplicitAny: test-only envelope reader.
function envelope(stdout: string): any {
	return JSON.parse(stdout);
}

describe("createClaimCommand", () => {
	it("binds an anonymous deployment to an account, preserving state", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const up = envelope((await cli.run(["up", "--json"], { cwd })).stdout);
			expect(up.status).toBe("deployed");

			const claim = envelope(
				(await cli.run(["claim", "acme", "--json"], { cwd })).stdout,
			);
			expect(claim.code).not.toBe("HOBO_CLI_STUB");
			expect(claim.ok).toBe(true);
			expect(claim.status).toBe("claimed");
			expect(claim.data.owner).toEqual({ kind: "user", id: "acme" });
			expect(claim.data.deploymentStatus).toBe("deployed");
			expect(Object.keys(claim.data.resources).sort()).toEqual([
				"service",
				"sessions",
			]);

			const inspect = envelope(
				(await cli.run(["inspect", "--json"], { cwd })).stdout,
			);
			expect(inspect.status).toBe("deployed");
		});
	});

	it("is idempotent when the deployment is already owned by the account", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			await cli.run(["up", "--json"], { cwd });

			await cli.run(["claim", "acme", "--json"], { cwd });
			const again = envelope(
				(await cli.run(["claim", "acme", "--json"], { cwd })).stdout,
			);
			expect(again.ok).toBe(true);
			expect(again.status).toBe("already_claimed");
		});
	});

	it("refuses a second account without disclosing the deployment", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			await cli.run(["up", "--json"], { cwd });
			await cli.run(["claim", "acme", "--json"], { cwd });

			const { stdout } = await cli.run(["claim", "intruder", "--json"], {
				cwd,
			});
			const denied = envelope(stdout);
			expect(denied).toMatchObject({ ok: false, code: "HOBO_CLAIM_DENIED" });
			expect(denied.data).toEqual({ command: "claim" });
			expect(stdout).not.toMatch(/acme|sessions|deployed/u);
			const owner = envelope(
				(await cli.run(["claim", "acme", "--json"], { cwd })).stdout,
			);
			expect(owner.status).toBe("already_claimed");
		});
	});

	it("lets only the signed-in owner hand over a deployment", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			const claim = async (account: string) =>
				envelope((await cli.run(["claim", account, "--json"], { cwd })).stdout)
					.status;
			await persistSession(cwd, createFixtureSession({ subject: "alice" }));
			await cli.run(["up", "--json"], { cwd });

			await persistSession(cwd, createFixtureSession({ subject: "bob" }));
			expect(await claim("bob")).toBe("denied");
			await persistSession(cwd, createFixtureSession({ subject: "alice" }));
			expect(await claim("acme")).toBe("claimed");
			await persistSession(cwd, createFixtureSession({ subject: "bob" }));
			expect(await claim("bob")).toBe("denied");
			await persistSession(cwd, createFixtureSession({ subject: "acme" }));
			expect(await claim("acme")).toBe("claimed");
			expect(await claim("carol")).toBe("claimed");
		});
	});

	it("lets the account that made a claim correct it until the new owner accepts it", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			const signIn = (subject: string, tenant?: string) =>
				persistSession(
					cwd,
					createFixtureSession({ subject, ...(tenant && { tenant }) }),
				);
			const claim = async (account: string) =>
				envelope((await cli.run(["claim", account, "--json"], { cwd })).stdout);
			await cli.run(["up", "--json"], { cwd });
			await signIn("alice");
			expect((await claim("acm")).message).toContain(
				"You can correct this claim until then.",
			);

			await signIn("bob");
			expect((await claim("bob")).status).toBe("denied");
			await signIn("alice", "other");
			expect((await claim("alice")).status).toBe("no_deployment");
			await signIn("alice");
			expect((await claim("acme")).status).toBe("claimed");
			expect((await claim("acme")).message).toContain(
				"has not accepted it yet",
			);
			expect((await claim("carol")).status).toBe("claimed");

			await signIn("carol");
			expect((await claim("carol")).message).toContain("is yours");
			expect((await claim("carol")).status).toBe("already_claimed");
			await signIn("alice");
			expect((await claim("alice")).status).toBe("denied");
		});
	});

	it("keeps a deployment outside the default tenant usable after a claim", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			await persistSession(
				cwd,
				createFixtureSession({ subject: "alice", tenant: "other" }),
			);
			const run = async (...args: string[]) =>
				envelope((await cli.run([...args, "--json"], { cwd })).stdout).status;
			expect(await run("up")).toBe("deployed");
			expect(await run("claim", "acme")).toBe("claimed");
			expect(await run("drift")).toBe("in-sync");
			expect(await run("erase", "x")).toBe("erasure_requested");
			expect(await run("up")).toBe("deployed");
			expect(await run("down", "--recovery", "sessions=waiver:test data")).toBe(
				"destroyed",
			);
		});
	});

	it("rejects an unusable account name", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			await cli.run(["up", "--json"], { cwd });
			const claim = envelope(
				(await cli.run(["claim", "anonymous", "--json"], { cwd })).stdout,
			);
			expect(claim.code).toBe("HOBO_CLAIM_INVALID_ACCOUNT");
		});
	});

	it("does not treat an anonymous session as the account that made a claim", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			await persistSession(cwd, createFixtureSession());
			await cli.run(["up", "--json"], { cwd });
			await cli.run(["claim", "acme", "--json"], { cwd });
			const denied = envelope(
				(await cli.run(["claim", "intruder", "--json"], { cwd })).stdout,
			);
			expect(denied.code).toBe("HOBO_CLAIM_DENIED");
		});
	});

	it("requires an account argument", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });
			await cli.run(["up", "--json"], { cwd });

			const claim = envelope(
				(await cli.run(["claim", "--json"], { cwd })).stdout,
			);
			expect(claim.ok).toBe(false);
			expect(claim.code).toBe("HOBO_CLAIM_NO_ACCOUNT");
		});
	});

	it("reports no deployment when nothing has been deployed", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime();
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const claim = envelope(
				(await cli.run(["claim", "acme", "--json"], { cwd })).stdout,
			);
			expect(claim.ok).toBe(false);
			expect(claim.code).toBe("HOBO_CLAIM_NO_DEPLOYMENT");
		});
	});

	it("reports unavailable when no runtime is wired", async () => {
		const result = await createClaimCommand().run({
			context: { cwd: "/tmp", projectDir: "/tmp" } as CliContext,
			flags: { cwd: "/tmp", to: null } as never,
			args: ["acme"],
			verb: "claim",
			emitProgress: () => {},
		});
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_NO_RUNTIME");
	});
});
