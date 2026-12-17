import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
	CEILING_DIRECTORIES_ENV,
	defaultContextFactory,
} from "../src/context.js";
import { parseArgv } from "../src/parse.js";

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
		readonly accountHome?: () => string;
		readonly ceiling?: string;
	} = {},
) {
	const context = await defaultContextFactory({
		cwd,
		env: {
			[CEILING_DIRECTORIES_ENV]: options.ceiling ?? path.dirname(top),
			...options.env,
		},
		flags: parseArgv(["plan"], { cwd }).flags,
		verb: "plan",
		args: [],
		requiresProject: false,
		accountHome: options.accountHome ?? noAccountHome,
	});
	return { found: context.projectDir };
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
		const { found } = await discover(top, path.join(home, "work", "app"), {
			env: userEnv(home),
		});
		expect(found).toBe(null);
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

	it("still takes the HoBo home's parent when a command runs in that very directory", async () => {
		const top = root("home/.hobo");
		const home = path.join(top, "home");
		expect(
			(
				await discover(top, home, {
					env: userEnv(home, path.join(home, ".hobo")),
				})
			).found,
		).toBe(home);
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

describe("a marker is taken as it is found", () => {
	it.skipIf(process.platform === "win32")(
		"takes a sub-app's marker whatever its mode or its directory's, never the outer project",
		async () => {
			const top = root("outer/sub/src");
			writeFileSync(path.join(top, "outer", "hobo.bindle.json"), "{}");
			const sub = path.join(top, "outer", "sub");
			writeFileSync(path.join(sub, "app.ts"), "export default {};\n");
			chmodSync(path.join(sub, "app.ts"), 0o666);
			chmodSync(sub, 0o777);
			expect((await discover(top, path.join(sub, "src"))).found).toBe(sub);
		},
	);

	it.skipIf(process.platform === "win32")(
		"takes a project whose marker is a symlink",
		async () => {
			const top = root("outer/sub", "shared");
			writeFileSync(path.join(top, "outer", "hobo.bindle.json"), "{}");
			writeFileSync(path.join(top, "shared", "app.ts"), "");
			const sub = path.join(top, "outer", "sub");
			symlinkSync(path.join(top, "shared", "app.ts"), path.join(sub, "app.ts"));
			expect((await discover(top, sub)).found).toBe(sub);
		},
	);
});
