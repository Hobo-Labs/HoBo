import "../../../test/setup/isolated-git-environment.js";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { AppCatalogError, loadAppCatalog } from "../app-catalog.js";
import starter from "../community-starter/listing.json" with { type: "json" };
import hello from "../listings/hello-world.json" with { type: "json" };

const TRY_SITE = "examples/try-site";
const inApp = (file: string) => `${TRY_SITE}/community/my-app/${file}`;

async function contribute(name = starter.id) {
	const root = await mkdtemp(path.join(tmpdir(), "community-app-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	execFileSync("git", ["init", "--quiet"], {
		cwd: root,
	});
	const directory = path.join(root, TRY_SITE, "community", name);
	await cp(path.join(import.meta.dirname, "../community-starter"), directory, {
		recursive: true,
	});
	const write = async (file: string, content: string) => {
		await mkdir(path.dirname(path.join(root, file)), { recursive: true });
		await writeFile(path.join(root, file), content);
	};
	return {
		root,
		directory,
		write,
		list: (changes: Partial<typeof starter>) =>
			write(
				`${TRY_SITE}/community/${name}/listing.json`,
				JSON.stringify({ ...starter, ...changes }),
			),
		problems: () =>
			loadAppCatalog(root).then(
				() => [],
				(error) => {
					if (!(error instanceof AppCatalogError)) throw error;
					return error.problems.map(
						({ file, path: at }) =>
							`${path.posix.relative(TRY_SITE, file)}#${at}`,
					);
				},
			),
	};
}

it("turns a copy of the starter into an app people can install", async () => {
	const { root } = await contribute();
	const { apps, community } = await loadAppCatalog(root);
	expect(apps).toEqual([]);
	expect(community).toMatchObject([
		{
			id: "my-app",
			commands: {
				start: "pnpm hobo up --cwd 'examples/try-site/community/my-app/app'",
				remove: "pnpm hobo down --cwd 'examples/try-site/community/my-app/app'",
			},
			targets: [{ evidence: { mode: "emulator" } }],
		},
	]);
	expect(community[0]?.targets[0]).not.toHaveProperty("run");
});

it("reads only the files that Git would share", async () => {
	const app = await contribute();
	await app.write(".gitignore", ".hobo/\nnode_modules/\n");
	await app.write(inApp("app/.hobo/state.json"), "local state");
	await mkdir(path.join(app.directory, "app/node_modules"));
	await symlink("..", path.join(app.directory, "app/node_modules/dep"));
	expect(await app.problems()).toEqual([]);
	await symlink("..", path.join(app.directory, "app/.data"));
	expect(await app.problems()).toEqual(["community/my-app/listing.json#"]);
});

it("refuses a test run that a contributor sends with an app", async () => {
	const app = await contribute();
	const passed = { verdict: "passed", result: "Worked.", durationMs: 1 };
	await app.write(
		`${TRY_SITE}/test-runs/my-app.computer.json`,
		JSON.stringify({
			mode: "emulator",
			revision: "0".repeat(40),
			version: `sha256:${"0".repeat(64)}`,
			target: "computer",
			date: "2026-12-26",
			durationMs: 1,
			artifacts: [],
			steps: {
				probe: passed,
				firstUse: passed,
				backup: passed,
				restore: passed,
				teardown: passed,
			},
		}),
	);
	expect(await app.problems()).toEqual(["test-runs/my-app.computer.json#"]);
});

it("refuses an ID or page address that another app has", async () => {
	const app = await contribute("hello");
	await app.write(
		`${TRY_SITE}/listings/hello-world.json`,
		JSON.stringify(hello),
	);
	await app.write(hello.support.path, "## Try an app in your browser\n");
	await app.list({ id: "hello" });
	const problems = await app.problems();
	expect(problems).toContain("community/hello/listing.json#/id");
});

it("names what is wrong with a contributed folder", async () => {
	const app = await contribute();
	await app.list({ id: "other", folder: "missing" });
	await symlink("/etc/hostname", path.join(app.directory, "app/link"));
	await symlink("my-app", path.join(app.directory, "../linked"));
	await app.write(`${TRY_SITE}/community/notes.md`, "A loose file");
	expect((await app.problems()).sort()).toEqual([
		"community/linked/listing.json#",
		"community/linked/listing.json#",
		"community/my-app/listing.json#",
		"community/my-app/listing.json#/folder",
		"community/my-app/listing.json#/id",
		"community/notes.md/listing.json#",
	]);
});
