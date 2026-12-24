import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	access,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext, vi } from "vitest";
import { localInstallation } from "../src/application.mts";

const installation = JSON.stringify(
	join(import.meta.dirname, "../src/installation.mts"),
);
const cleanup = JSON.stringify(join(import.meta.dirname, "../src/cleanup.mts"));

async function prepared({ onTestFinished }: TestContext, source: string) {
	const directory = await mkdtemp(join(tmpdir(), "nod-installation-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const script = join(directory, "prepare.mjs");
	await writeFile(script, source);
	return { directory, script };
}

it("prepares Nod for the chosen HoBo home and records its approval", async (context) => {
	const { directory, script } = await prepared(
		context,
		`import { writeFileSync } from "node:fs";
		const [approve, home] = process.argv.slice(2);
		writeFileSync(home.replace("--home=", "") + "/seen.json", approve);`,
	);
	await localInstallation.prepare(
		{ hoboHome: directory, signal: AbortSignal.timeout(10_000) },
		script,
	);
	expect(await readFile(join(directory, "seen.json"), "utf8")).toBe(
		"--approve-local",
	);
});

it("gives the owner the reason the real preparation stopped", async ({
	onTestFinished,
}) => {
	const directory = await mkdtemp(join(tmpdir(), "nod-installation-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	await symlink(tmpdir(), join(directory, "home"));
	await expect(
		localInstallation.prepare({
			hoboHome: join(directory, "home"),
			signal: AbortSignal.timeout(10_000),
		}),
	).rejects.toThrow(/^Use the canonical path to the HoBo home\.$/u);
});

it("keeps only the first line of a preparation error", async (context) => {
	const { directory, script } = await prepared(
		context,
		`console.error("Free 2 GB of disk, then try again.\\ndetail"); process.exitCode = 1;`,
	);
	await expect(
		localInstallation.prepare(
			{ hoboHome: directory, signal: AbortSignal.timeout(10_000) },
			script,
		),
	).rejects.toThrow(/^Free 2 GB of disk, then try again\.$/u);
});

it.for([
	["after it registered them", ""],
	[
		"before it registered them",
		`writeFileSync(home + "/started", "");
		while (process.connected) await new Promise((done) => setTimeout(done, 20));`,
	],
])(
	"stops preparation and removes its files when HoBo is killed %s",
	async ([, wait], context) => {
		const { directory, script } = await prepared(
			context,
			`import { mkdirSync, writeFileSync } from "node:fs";
		import { removeWhenInterrupted } from ${cleanup};
		const home = process.argv.at(-1).replace("--home=", "");
		mkdirSync(home + "/scratch");
		${wait}
		removeWhenInterrupted(home + "/scratch");
		writeFileSync(home + "/started", "");
		setInterval(() => {}, 1000);`,
		);
		const host = spawn(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`import { localInstallation } from ${installation};
			await localInstallation.prepare({ hoboHome: process.argv[1], signal: new AbortController().signal }, process.argv[2]);`,
				directory,
				script,
			],
			{ stdio: "ignore" },
		);
		await vi.waitFor(() => access(join(directory, "started")), 10_000);
		host.kill("SIGKILL");
		await once(host, "close");
		await vi.waitFor(
			() =>
				expect(access(join(directory, "scratch"))).rejects.toThrow(/ENOENT/u),
			10_000,
		);
	},
);
