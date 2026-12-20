import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(import.meta.url);
const repo = "example/relay";
const target = { repo: "example/custom", slug: "example-relay" };
const revision = "e".repeat(40);

async function verify(phase: string) {
	const root = process.cwd();
	assert.equal(homedir(), root);
	assert.equal(process.env.XDG_STATE_HOME, join(root, "state"));
	const cwd = join(root, "checkout", "apps", "relay");
	const record = join(root, "state", "dispatch.journal");
	const { journal } = await import("../scripts/recover.mts");
	const { savedTarget } = await import("../scripts/github-target.mts");
	await import("../scripts/adapter.mts");
	const { saveDeviceStore, hasDeviceStore, forgetDeviceStore } = await import(
		"../../../../apps/cli/dist/owner-device-store.js"
	);
	const log = journal(record);
	const selection = savedTarget(record, repo);
	if (phase === "remember") {
		assert(!hasDeviceStore(cwd));
		const load = createRequire(
			new URL("../../../../apps/cli/dist/index.js", import.meta.url),
		);
		const { createTrustedVault } = await import(
			load.resolve("@hobo-labs/core")
		);
		const vault = createTrustedVault();
		vault.put("INFISICAL_TOKEN", "synthetic-owner-test-fixture");
		try {
			saveDeviceStore(
				cwd,
				{
					HOBO_SECRET_STORE: "infisical",
					INFISICAL_PROJECT_ID: "00000000-0000-0000-0000-000000000001",
					INFISICAL_ENVIRONMENT: "prod",
					INFISICAL_SECRET_PATH: "/owner",
				},
				vault,
			);
		} finally {
			vault.clear();
		}
		selection.write(target);
		log.start("deploy", revision);
		return;
	}
	assert.deepEqual(selection.read(), target);
	assert.equal(log.read(), "deploy " + revision);
	assert.throws(() => log.start("deploy", revision), { code: "EEXIST" });
	assert.equal(hasDeviceStore(cwd), phase === "resume");
	assert(!hasDeviceStore(join(root, "other")));
	if (phase === "resume") forgetDeviceStore(cwd);
}
const phase = process.argv[2];
if (phase) {
	assert(["remember", "resume", "revoked"].includes(phase));
	assert.match(process.cwd(), /^\/workspace\/work\/relay-wake-[A-Za-z0-9]{6}$/);
	await verify(phase);
} else {
	const home = mkdtempSync("/workspace/work/relay-wake-");
	try {
		mkdirSync(join(home, "other"));
		mkdirSync(join(home, "state"), { mode: 0o700 });
		for (const step of ["remember", "resume", "revoked"]) {
			const release = join(home, "checkout");
			mkdirSync(join(release, "apps", "relay"), { recursive: true });
			execFileSync(process.execPath, [file, step], {
				cwd: home,
				timeout: 60000,
				env: {
					HOME: home,
					XDG_CONFIG_HOME: join(home, "config"),
					XDG_STATE_HOME: join(home, "state"),
					PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
				},
				stdio: ["ignore", "pipe", "inherit"],
			});
			rmSync(release, { recursive: true });
		}
		console.log(
			"Recreated checkout preserved access, revocation, repository selection and dispatch lock.",
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}
