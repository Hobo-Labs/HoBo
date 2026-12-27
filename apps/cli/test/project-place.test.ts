import "../../../test/setup/isolated-git-environment.ts";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLOUDFLARE_KV_PRODUCT_ID } from "@hobo/cloud-cloudflare";
import {
	deploymentIdFor,
	folderName,
	PROJECT_FILE,
	saveProjectId,
} from "@hobo/commands";
import { createInProcessExecutor } from "@hobo/control-plane";
import {
	claimOwnership,
	createResolverRegistry,
	type EventStore,
	parseResolveOutcome,
	RESOLVER_CONTRACT,
	type ResolveRequest,
	resourceOwnerMark,
} from "@hobo/core";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
	createResolverBackedIacProvider,
} from "../src/index.js";
import { guardProjectPlace, type OwningVerb } from "../src/project-place.js";

const BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: { sessions: { type: "data.v1", port: "kv" } },
};

let root: string;
let store: RuntimeLocalEventStore | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "hobo-place-")));
	vi.stubEnv("HOBO_HOME", path.join(root, "home"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	store?.close();
	store = undefined;
	rmSync(root, { recursive: true, force: true });
});

function project(...segments: string[]): string {
	const directory = path.join(root, ...segments);
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		path.join(directory, "hobo.bindle.json"),
		JSON.stringify(BINDLE),
	);
	return directory;
}

function git(cwd: string, ...args: string[]): void {
	execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
		{ cwd, stdio: "ignore" },
	);
}

function commitAll(directory: string): void {
	git(directory, "init", "-q");
	git(directory, "add", "-A");
	git(directory, "commit", "-qm", "project");
}

function sharedAccount() {
	const marks = new Map<string, string>();
	const claim = (request: ResolveRequest, name: string) =>
		claimOwnership(request, {
			label: "namespace",
			name,
			physicalId: name,
			evidence: { kind: "mark", field: "owner mark", value: marks.get(name) },
		});
	const name = "sessions";
	const registry = createResolverRegistry([
		{
			providerId: "cloudflare",
			productId: CLOUDFLARE_KV_PRODUCT_ID,
			reconcile: async (request) => {
				const exists = marks.has(name);
				if (exists) claim(request, name);
				else if (request.owner !== undefined)
					marks.set(name, resourceOwnerMark(request.owner));
				return parseResolveOutcome({
					contract: RESOLVER_CONTRACT,
					action: exists ? "noop" : "create",
					physicalId: name,
					outputs: {},
				});
			},
			delete: async (request) => {
				if (!marks.has(name)) return;
				claim(request, name);
				marks.delete(name);
			},
		},
	]);
	return { marks, registry };
}

function withPlannedProduct(inner: EventStore): EventStore {
	return {
		...inner,
		async *read(stream) {
			for await (const event of inner.read(stream))
				yield JSON.parse(
					JSON.stringify(event).replaceAll(
						'"port":"kv"',
						`"port":"kv","productId":"${CLOUDFLARE_KV_PRODUCT_ID}"`,
					),
				);
		},
	};
}

function deployer(account: ReturnType<typeof sharedAccount>) {
	const runtime = createDefaultYardRuntime({
		dataDir: path.join(root, "store"),
	});
	store = runtime.store as RuntimeLocalEventStore;
	const cli = createComposedHoboCli({
		yardRuntime: {
			...runtime,
			executor: createInProcessExecutor({
				iac: createResolverBackedIacProvider({
					store: withPlannedProduct(runtime.store),
					registry: account.registry,
					transport: async () => {
						throw new Error("the shared account makes no request");
					},
					credentialRef: "owner://EXAMPLE",
				}),
			}),
		},
	});
	return async (cwd: string, ...args: string[]) =>
		JSON.parse((await cli.run([...args, "--json"], { cwd })).stdout);
}

describe("two projects with the same folder name in one tenant", () => {
	it("never deploy, update or delete each other's resource", async () => {
		const account = sharedAccount();
		const run = deployer(account);
		const first = project("alice", "shop");
		const second = project("bob", "shop");
		const deployed = await run(first, "up");
		expect(deployed.ok, JSON.stringify(deployed)).toBe(true);
		const owned = new Map(account.marks);
		expect(owned.size).toBe(1);

		for (const verb of ["up", "up", "down"]) {
			const refused = await run(second, verb);
			expect(refused.ok, `${verb}: ${JSON.stringify(refused)}`).toBe(false);
			expect(account.marks).toEqual(owned);
		}
		expect((await run(first, "up")).ok).toBe(true);
		expect(
			(await run(first, "down", "--recovery", "sessions=waiver:test data")).ok,
		).toBe(true);
		expect(account.marks.size).toBe(0);
	});
});

describe("a project id found in two places", () => {
	const ran = vi.fn();
	const guarded = (verb: OwningVerb, unattended = false) =>
		guardProjectPlace(
			verb,
			{
				run: async ({ context }) => {
					ran();
					if (verb === "up" || verb === "import")
						saveProjectId(context.projectDir ?? context.cwd);
					return { ok: true };
				},
			},
			{ unattended },
		);
	const run = async (
		directory: string,
		verb: OwningVerb = "up",
		{ unattended = false, flags = {} } = {},
	) =>
		guarded(verb, unattended).run({
			context: { cwd: directory, projectDir: directory },
			flags,
			args: [],
			verb,
			emitProgress: () => {},
		} as never);

	beforeEach(() => ran.mockReset());

	it.each(["up", "down", "erase"] as const)(
		"refuses `%s` in a copy beside its original, and gives the copy its own id once the file is gone",
		async (verb) => {
			const original = project("shop");
			await run(original);
			const copy = path.join(root, "copy");
			cpSync(original, copy, { recursive: true });
			ran.mockReset();
			expect((await run(copy, verb)).code).toBe("HOBO_PROJECT_COPIED");
			expect(ran).not.toHaveBeenCalled();
			rmSync(path.join(copy, PROJECT_FILE));
			await run(copy);
			expect(deploymentIdFor(copy)).not.toBe(deploymentIdFor(original));
			expect((await run(original, verb)).ok).toBe(true);
		},
	);

	it("follows a project that moved", async () => {
		const before = project("shop");
		await run(before);
		const after = path.join(root, "renamed");
		renameSync(before, after);
		expect((await run(after, "down")).ok).toBe(true);
	});

	it("takes a clone for the same project and a new repository for a copy", async () => {
		const original = project("shop");
		await run(original);
		commitAll(original);
		const clone = path.join(root, "clone");
		git(root, "clone", "-q", original, clone);
		expect((await run(clone, "down")).ok).toBe(true);

		const template = path.join(root, "template");
		cpSync(original, template, {
			recursive: true,
			filter: (source) => !source.endsWith(".git"),
		});
		writeFileSync(path.join(template, "README.md"), "another project");
		commitAll(template);
		expect((await run(template, "down")).code).toBe("HOBO_PROJECT_COPIED");
	});

	it("refuses both holders in one repository", async () => {
		const original = project("mono", "apps", "shop");
		saveProjectId(original);
		const copy = path.join(root, "mono", "apps", "shop-two");
		cpSync(original, copy, { recursive: true });
		git(path.join(root, "mono"), "init", "-q");
		expect((await run(copy)).code).toBe("HOBO_PROJECT_COPIED");
		expect((await run(original)).code).toBe("HOBO_PROJECT_COPIED");
	});

	it("refuses both holders even when git ignores their project files", async () => {
		const mono = path.join(root, "mono");
		const original = project("mono", "shop");
		writeFileSync(path.join(mono, ".gitignore"), ".hobo/\n");
		commitAll(mono);
		saveProjectId(original);
		const copy = path.join(mono, "copy");
		cpSync(original, copy, { recursive: true });
		expect((await run(copy, "down")).code).toBe("HOBO_PROJECT_COPIED");
		expect((await run(original)).code).toBe("HOBO_PROJECT_COPIED");
		expect(ran).not.toHaveBeenCalled();
	});

	it("never treats another recorded folder in this checkout as a clone", async () => {
		const mono = path.join(root, "mono");
		const original = project("mono", "shop");
		commitAll(mono);
		expect((await run(original)).ok).toBe(true);
		const id = deploymentIdFor(original);
		writeFileSync(
			path.join(original, PROJECT_FILE),
			JSON.stringify({ projectId: id }).replace("project-", "\\u0070roject-"),
		);
		const copy = path.join(mono, "copy");
		cpSync(original, copy, { recursive: true });
		expect(deploymentIdFor(copy)).toBe(id);
		expect((await run(copy, "down")).code).toBe("HOBO_PROJECT_COPIED");
		expect(ran).toHaveBeenCalledTimes(1);
	});

	it("keeps the last deployment location after a denied import in a clone", async () => {
		const original = project("shop");
		expect((await run(original)).ok).toBe(true);
		commitAll(original);
		const clone = path.join(root, "clone");
		git(root, "clone", "-q", original, clone);
		const denied = guardProjectPlace("import", {
			run: async () => ({ ok: false, code: "HOBO_IMPORT_DENIED" }),
		});
		const result = await denied.run({
			context: { cwd: clone, projectDir: clone },
			flags: {},
			args: [],
			verb: "import",
			emitProgress: () => {},
		} as never);
		expect(result.code).toBe("HOBO_IMPORT_DENIED");
		rmSync(path.join(original, PROJECT_FILE));
		expect((await run(original)).code).toBe("HOBO_PROJECT_ID_LOST");
	});

	it("names the id of a deployed folder that lost its file", async () => {
		const directory = project("shop");
		await run(directory);
		const id = deploymentIdFor(directory);
		rmSync(path.join(directory, PROJECT_FILE));
		const refused = await run(directory);
		expect(refused.code).toBe("HOBO_PROJECT_ID_LOST");
		expect(refused.remediation?.join(" ")).toContain(id);
		expect(existsSync(path.join(directory, PROJECT_FILE))).toBe(false);
	});

	it("requires a newly imported id to be committed for unattended up", async () => {
		const directory = project("mono", "shop");
		commitAll(path.join(root, "mono"));
		expect((await run(directory, "import")).ok).toBe(true);
		const ci = { unattended: true };
		expect((await run(directory, "up", ci)).code).toBe(
			"HOBO_PROJECT_ID_UNCOMMITTED",
		);
		expect(ran).toHaveBeenCalledTimes(1);
		git(directory, "add", PROJECT_FILE);
		git(directory, "commit", "-qm", "imported id");
		expect((await run(directory, "up", ci)).ok).toBe(true);
	});

	it("requires the actual id in HEAD before a CI trial becomes a regular deployment", async () => {
		const directory = project("shop");
		commitAll(directory);
		const ci = { unattended: true };
		const trial = await run(directory, "up", {
			...ci,
			flags: { temporary: true },
		});
		expect(trial.ok).toBe(true);
		const required = "HOBO_PROJECT_ID_UNCOMMITTED";
		expect((await run(directory, "up", ci)).code).toBe(required);
		git(directory, "add", PROJECT_FILE);
		expect((await run(directory, "up", ci)).code).toBe(required);
		git(directory, "commit", "-qm", "project id");
		const clone = path.join(root, "clone");
		git(root, "clone", "-q", directory, clone);
		expect((await run(clone, "up", ci)).ok).toBe(true);
		rmSync(path.join(clone, PROJECT_FILE));
		saveProjectId(clone);
		expect((await run(clone, "up", ci)).code).toBe(required);
		expect(ran).toHaveBeenCalledTimes(2);
	});

	it("makes up no id in CI, except for a trial", async () => {
		const directory = project(folderName("shop"));
		const unattended = true;
		expect((await run(directory, "up", { unattended })).code).toBe(
			"HOBO_PROJECT_ID_UNCOMMITTED",
		);
		expect(ran).not.toHaveBeenCalled();
		const flags = { temporary: true };
		expect((await run(directory, "up", { unattended, flags })).ok).toBe(true);
		expect((await run(directory, "up", { unattended })).ok).toBe(true);
	});
});
