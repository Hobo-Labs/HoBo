import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
	CEILING_DIRECTORIES_ENV,
	defaultContextFactory,
} from "../src/shell/context.js";
import type { MarkerOwner } from "../src/shell/marker-trust.js";
import { parseArgv } from "../src/shell/parse.js";

const scratch = mkdtempSync(path.join(tmpdir(), "hobo-cli-discovery-"));
afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

let cases = 0;

function root(...dirs: string[]): string {
	cases += 1;
	const dir = path.join(scratch, `case-${cases}`);
	for (const sub of ["", ...dirs])
		mkdirSync(path.join(dir, sub), { recursive: true });
	return dir;
}

const noAccountHome = (): string => {
	throw Object.assign(new Error("uv_os_homedir returned ENOENT"), {
		code: "ERR_SYSTEM_ERROR",
	});
};

async function discover(
	top: string,
	cwd: string,
	options: {
		readonly env?: NodeJS.ProcessEnv;
		readonly owner?: MarkerOwner;
		readonly accountHome?: () => string;
		readonly ceiling?: string;
	} = {},
) {
	const warnings: string[] = [];
	const request = {
		cwd,
		env: {
			[CEILING_DIRECTORIES_ENV]: options.ceiling ?? path.dirname(top),
			...options.env,
		},
		flags: parseArgv(["plan"], { cwd }).flags,
		verb: "plan",
		args: [],
		requiresProject: false,
		warn: (line: string) => warnings.push(line),
		accountHome: options.accountHome ?? noAccountHome,
	};
	const context = await defaultContextFactory(
		options.owner === undefined
			? request
			: { ...request, owner: options.owner },
	);
	return { found: context.projectDir, warnings };
}

function userEnv(home: string, hoboHome?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home };
	if (hoboHome !== undefined) env.HOBO_HOME = hoboHome;
	return env;
}

describe("the user's HoBo home is not a project", () => {
	it("skips $HOME/.hobo, so a directory under $HOME does not resolve to $HOME", async () => {
		const top = root("home/.hobo/stations", "home/work/app");
		const home = path.join(top, "home");
		const { found, warnings } = await discover(
			top,
			path.join(home, "work", "app"),
			{ env: userEnv(home) },
		);
		expect(found).toBe(null);
		expect(warnings).toEqual([]);
	});

	it("skips both the HOBO_HOME that is set and the default it replaced", async () => {
		const top = root("home/.hobo", "home/work", "state/.hobo", "state/work");
		const home = path.join(top, "home");
		const env = userEnv(home, path.join(top, "state", ".hobo"));
		expect((await discover(top, path.join(home, "work"), { env })).found).toBe(
			null,
		);
		expect(
			(await discover(top, path.join(top, "state", "work"), { env })).found,
		).toBe(null);
	});

	it("skips a home reached through a symlinked HOME", async () => {
		const top = root("real/.hobo", "real/work");
		symlinkSync(path.join(top, "real"), path.join(top, "link"));
		const { found } = await discover(top, path.join(top, "real", "work"), {
			env: userEnv(path.join(top, "link")),
		});
		expect(found).toBe(null);
	});

	it("still takes a project's own .hobo, and any other marker in $HOME", async () => {
		const top = root("home/.hobo", "home/app/.hobo", "home/app/src");
		const home = path.join(top, "home");
		const env = userEnv(home);
		expect(
			(await discover(top, path.join(home, "app", "src"), { env })).found,
		).toBe(path.join(home, "app"));
		writeFileSync(path.join(home, "hobo.bindle.json"), "{}");
		expect((await discover(top, home, { env })).found).toBe(home);
	});

	it("finds a project for an account with no home at all", async () => {
		const top = root("app/src");
		writeFileSync(path.join(top, "app", "hobo.bindle.json"), "{}");
		const { found } = await discover(top, path.join(top, "app", "src"), {
			env: {},
			accountHome: noAccountHome,
		});
		expect(found).toBe(path.join(top, "app"));
	});
});

describe(CEILING_DIRECTORIES_ENV, () => {
	it("stops the walk before it moves into a listed directory", async () => {
		const top = root("outer/inner/app");
		writeFileSync(path.join(top, "outer", "hobo.bindle.json"), "{}");
		const app = path.join(top, "outer", "inner", "app");
		expect(
			(await discover(top, app, { ceiling: path.join(top, "outer", "inner") }))
				.found,
		).toBe(null);
		expect((await discover(top, app)).found).toBe(path.join(top, "outer"));
	});

	it("examines the start directory, and walks above a ceiling equal to it, as git does", async () => {
		const top = root("outer/app");
		const app = path.join(top, "outer", "app");
		writeFileSync(path.join(top, "outer", "hobo.bindle.json"), "{}");
		expect((await discover(top, app, { ceiling: app })).found).toBe(
			path.join(top, "outer"),
		);
		writeFileSync(path.join(app, "hobo.bindle.json"), "{}");
		expect((await discover(top, app, { ceiling: app })).found).toBe(app);
	});

	it("takes several entries and ignores relative and empty ones", async () => {
		const top = root("outer/inner/app");
		writeFileSync(path.join(top, "outer", "hobo.bindle.json"), "{}");
		const app = path.join(top, "outer", "inner", "app");
		const listed = (...entries: string[]) => entries.join(path.delimiter);
		expect(
			(
				await discover(top, app, {
					ceiling: listed(
						"",
						"outer/inner",
						path.join(scratch, "unrelated"),
						path.join(top, "outer", "inner"),
					),
				})
			).found,
		).toBe(null);
		expect(
			(
				await discover(top, app, {
					ceiling: listed("outer/inner", path.dirname(top)),
				})
			).found,
		).toBe(path.join(top, "outer"));
	});
});

describe.skipIf(process.getuid === undefined)(
	"a marker is trusted only when it is the user's own",
	() => {
		const uid = process.getuid?.() ?? 0;
		const gid = process.getgid?.() ?? 0;
		const me: MarkerOwner = { uid, gid };
		const stranger: MarkerOwner = { uid: uid + 4242, gid: gid + 4242 };

		function project(mode: number, marker = "app.ts") {
			const top = root("shared/work");
			const file = path.join(top, "shared", marker);
			writeFileSync(file, "export default {};\n");
			chmodSync(file, mode);
			return { top, file, cwd: path.join(top, "shared", "work") };
		}

		it("finds a normal project without a word", async () => {
			const { top, cwd } = project(0o644, "bindle.ts");
			expect(await discover(top, cwd, { owner: me })).toEqual({
				found: path.join(top, "shared"),
				warnings: [],
			});
		});

		it.each([
			"app.ts",
			"bindle.ts",
			"hobo.bindle.json",
		])("ignores a stranger's %s, and says whose it is", async (marker) => {
			const { top, file, cwd } = project(0o644, marker);
			expect(await discover(top, cwd, { owner: stranger })).toEqual({
				found: null,
				warnings: [
					`hobo: ignoring ${file} as a project marker: not owned by uid ${stranger.uid} (owner uid ${uid}, gid ${gid}, mode 0644)`,
				],
			});
		});

		it("ignores the user's own marker in a world-writable directory", async () => {
			const { top, cwd } = project(0o644);
			chmodSync(path.join(top, "shared"), 0o1777);
			const { found, warnings } = await discover(top, cwd, { owner: me });
			expect(found).toBe(null);
			expect(warnings).toEqual([
				`hobo: ignoring ${path.join(top, "shared", "app.ts")} as a project marker: ${path.join(top, "shared")} is world-writable (owner uid ${uid}, gid ${gid}, mode 1777)`,
			]);
		});

		it("ignores a world-writable marker", async () => {
			const { top, cwd } = project(0o666);
			const { found, warnings } = await discover(top, cwd, { owner: me });
			expect(found).toBe(null);
			expect(warnings.join("\n")).toContain("world-writable");
		});

		it.skipIf(statSync(scratch).gid !== uid)(
			"takes a marker writable by the user's private group, as a umask of 002 leaves it",
			async () => {
				const { top, cwd } = project(0o664);
				expect(await discover(top, cwd, { owner: { uid, gid: uid } })).toEqual({
					found: path.join(top, "shared"),
					warnings: [],
				});
			},
		);

		it("ignores a marker writable by any other group", async () => {
			const { top, file, cwd } = project(0o664);
			const fileGid = statSync(file).gid;
			for (const owner of [
				{ uid, gid: fileGid + 1 },
				{ uid: uid + 1, gid: fileGid },
			]) {
				const refused = await discover(top, cwd, { owner });
				expect(refused.found).toBe(null);
				expect(refused.warnings).toHaveLength(1);
			}
			expect(
				(await discover(top, cwd, { owner: { uid, gid: fileGid + 1 } }))
					.warnings[0],
			).toContain(
				`writable by a group that is not the user's private group (owner uid ${uid}, gid ${fileGid}, mode 0664)`,
			);
		});

		it("ignores a symlinked .hobo, whoever it points at", async () => {
			const top = root("elsewhere/.hobo", "app/sub");
			symlinkSync(
				path.join(top, "elsewhere", ".hobo"),
				path.join(top, "app", ".hobo"),
			);
			const { found, warnings } = await discover(
				top,
				path.join(top, "app", "sub"),
				{ owner: me },
			);
			expect(found).toBe(null);
			expect(warnings.join("\n")).toContain("a symlink");
		});

		it("walks on past an ignored marker to the user's own project above it", async () => {
			const top = root("mine/shared/work");
			writeFileSync(path.join(top, "mine", "hobo.bindle.json"), "{}");
			chmodSync(path.join(top, "mine", "shared"), 0o1777);
			writeFileSync(path.join(top, "mine", "shared", "app.ts"), "");
			const { found, warnings } = await discover(
				top,
				path.join(top, "mine", "shared", "work"),
				{ owner: me },
			);
			expect(found).toBe(path.join(top, "mine"));
			expect(warnings).toHaveLength(1);
		});
	},
);
