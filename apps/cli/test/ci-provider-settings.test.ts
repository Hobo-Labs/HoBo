import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHoboCli } from "@hobo/commands";
import { expect, it } from "vitest";
import { createCiCommand } from "../src/ci-command.js";

it("uses the authenticated relay across CLI sessions and applies saved runner labels", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "hobo-provider-cli-"));
	const origin = "https://relay.example";
	let settings = {
		accountId: "acme",
		integrations: [] as object[],
		disconnected: [] as string[],
	};
	let writes = 0;
	async function run(...args: string[]) {
		const cli = createHoboCli({
			commands: {
				ci: createCiCommand({
					providerRelayOrigin: origin,
					env: {},
					ownerCredentials: () => ({
						resolve: async () => ({
							token: "session-credential",
							source: "test",
						}),
					}),
					git: async (args) =>
						args[0] === "rev-parse" ? cwd : "git@github.com:acme/demo.git",
					fetch: async (input, init) => {
						const request = new Request(input, init);
						expect(request.url).toBe(
							`${origin}/ci/accounts/self/runner-integrations`,
						);
						expect(request.headers.get("authorization")).toBe(
							"Bearer session-credential",
						);
						if (request.method === "PUT") {
							expect(request.headers.get("if-match")).toBe('"v1"');
							const body = await request.json();
							settings = { ...settings, integrations: [body.integration] };
							writes++;
						}
						return Response.json(settings, { headers: { etag: '"v1"' } });
					},
				}),
			},
		});
		const result = await cli.run(["ci", ...args, "--json"], { cwd });
		expect(result.stdout + result.stderr).not.toContain("session-credential");
		return result;
	}
	try {
		expect(
			(
				await run(
					"connect",
					"namespace",
					"--runs-on",
					"namespace-profile-build",
					"--org",
					"acme",
				)
			).exitCode,
		).toBe(0);
		expect(writes).toBe(1);
		await expect(access(join(cwd, ".hobo/ci.json"))).rejects.toThrow();
		const saved = await run("providers");
		expect(JSON.parse(saved.stdout).data.integrations[0]).toMatchObject({
			provider: "namespace",
			enabled: false,
			organization: "acme",
		});
		await mkdir(join(cwd, ".hobo"));
		await writeFile(
			join(cwd, ".hobo/ci.json"),
			JSON.stringify({ runnerOrder: { steps: [{ key: "namespace" }] } }),
		);
		expect(
			JSON.parse(
				(await run("route", "--namespace", "namespace-profile-build")).stdout,
			).data.decision.outcome,
		).toBe("none");
		settings.integrations = [{ ...settings.integrations[0], enabled: true }];

		expect(
			JSON.parse(
				(await run("route", "--namespace", "namespace-profile-build")).stdout,
			).data.decision.runner,
		).toBe("namespace-profile-build");
		expect(
			JSON.parse((await run("route", "--namespace", "auto")).stdout).data
				.decision.outcome,
		).toBe("none");
		const sized = "nscloud-ubuntu-24.04-amd64-8x16";
		settings.integrations = [{ ...settings.integrations[0], runsOn: [sized] }];
		expect(
			JSON.parse((await run("route", "--namespace", "auto")).stdout).data
				.decision.runner,
		).toBe(sized);
		expect(
			(await run("connect", "depot", "--relay", "https://another.example"))
				.exitCode,
		).not.toBe(0);
		expect(writes).toBe(1);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

it("previews the hosted workflow using the connected repository and selected platform", async () => {
	const origin = "https://relay.example";
	const cli = createHoboCli({
		commands: {
			ci: createCiCommand({
				env: {},
				providerRelayOrigin: origin,
				git: async () => "/tmp",
				ownerCredentials: () => ({
					resolve: async () => ({ token: "account", source: "test" }),
				}),
				fetch: async (input, init) => {
					const req = new Request(input, init);
					expect(req.url).toBe(
						`${origin}/ci/accounts/self/runner-integrations?preview=org%2Frepo&platform=macos-arm64`,
					);
					expect(req.headers.get("authorization")).toBe("Bearer account");
					return Response.json({
						repository: "org/repo",
						private: true,
						ownerType: "Organization",
						decision: {
							runner: "tuist-macos",
							provider: "tuist",
							platform: "macos-arm64",
						},
					});
				},
			}),
		},
	});
	const result = await cli.run(
		[
			"ci",
			"route",
			"--hosted",
			"--repo",
			"org/repo",
			"--platform",
			"macos-arm64",
			"--json",
		],
		{ cwd: "/tmp" },
	);
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout).data).toMatchObject({
		mode: "hosted-preview",
		decision: { runner: "tuist-macos" },
	});
});

const PAIR_CODE = "0123456789abcdef";

function hostedCli(send: typeof fetch) {
	const cli = createHoboCli({
		commands: {
			ci: createCiCommand({
				env: {},
				providerRelayOrigin: "https://relay.example",
				git: async () => tmpdir(),
				ownerCredentials: () => ({
					resolve: async () => ({ token: "account", source: "test" }),
				}),
				fetch: send,
			}),
		},
	});
	return async (...args: string[]) => {
		const result = await cli.run(["ci", ...args, "--json"], { cwd: tmpdir() });
		const { code, message } = JSON.parse(result.stdout);
		return { exitCode: result.exitCode, code, message };
	};
}

it("pairs a browser once and says when the relay refuses the code", async () => {
	const sent: string[] = [];
	const run = hostedCli(async (input, init) => {
		const request = new Request(input, init);
		sent.push(request.headers.get("x-hobo-pair") ?? "");
		return sent.length === 1
			? Response.json({ paired: true })
			: new Response(null, { status: 403 });
	});
	expect(await run("providers", "--pair", PAIR_CODE)).toMatchObject({
		exitCode: 0,
		message: "Browser paired for 15 minutes. Return to the provider page.",
	});
	expect(sent).toEqual([PAIR_CODE]);
	expect(await run("providers", "--pair", PAIR_CODE)).toMatchObject({
		code: "HOBO_CI_PROVIDER_SESSION",
	});
	expect(await run("providers", "extra")).toMatchObject({ exitCode: 2 });
	expect(sent).toHaveLength(2);
});

it("tells a refused hosted preview from one with no runner, and asks nothing for a bad request", async () => {
	let requests = 0;
	let answer = () => new Response(null, { status: 403 });
	const run = hostedCli(async () => {
		requests++;
		return answer();
	});
	const hosted = (...args: string[]) =>
		run("route", "--hosted", "--repo", "org/repo", ...args);
	expect(await hosted("--platform", "plan9-x64")).toMatchObject({
		exitCode: 2,
	});
	expect(await hosted("--namespace", "auto")).toMatchObject({ exitCode: 2 });
	expect(requests).toBe(0);
	expect(await hosted()).toMatchObject({ code: "HOBO_CI_PROVIDER_SESSION" });
	expect(await run("route", "--repo", "org/repo")).toMatchObject({
		code: "HOBO_CI_PROVIDER_SESSION",
	});
	answer = () =>
		Response.json({
			repository: "org/repo",
			private: true,
			ownerType: "User",
			decision: null,
		});
	expect(await hosted()).toMatchObject({ code: "HOBO_CI_NO_RUNNER" });
	expect(requests).toBe(3);
});
