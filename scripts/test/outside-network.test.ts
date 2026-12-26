import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { outsideHost, watchedProcess } from "../ci/outside-network.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();
const LANES = fileURLToPath(new URL("../ci/ci-lanes.mts", import.meta.url));
const CALL = fileURLToPath(
	new URL("./fixtures/outside-call.mts", import.meta.url),
);

function runLane(
	host: string,
	lane: Readonly<{ verdict: string; downloads?: readonly string[] }>,
	event = "pull_request",
) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-outside-"));
	try {
		writeFileSync(
			join(dir, "probe.json"),
			JSON.stringify({ id: "probe", events: ["pull_request"], ...lane }),
		);
		writeFileSync(join(dir, "probe.sh"), `node "${CALL}" "${host}"\n`);
		const { status, stdout } = spawnSync(
			process.execPath,
			[
				"--no-warnings",
				LANES,
				"run",
				"--lanes=probe",
				`--dir=${dir}`,
				`--out=${join(dir, "out")}`,
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					NODE_OPTIONS: "",
					EVENT_NAME: event,
					GITHUB_STEP_SUMMARY: join(dir, "summary"),
				},
			},
		);
		return { status, stdout };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("outside hosts a lane reaches", () => {
	it("fails a pull request lane declared tree that reaches one, naming the host and its source", () => {
		const { status, stdout } = runLane("192.0.2.1", { verdict: "tree" });
		assert.equal(status, 1);
		assert.match(
			stdout,
			/::error title=lane probe reached outside hosts::192\.0\.2\.1 from scripts\/test\/fixtures\/outside-call\.mts/u,
		);
	});

	it("passes one that stays on this machine, declares the download or declares itself outside", () => {
		for (const [host, lane] of [
			["127.0.0.1", { verdict: "tree" }],
			["192.0.2.1", { verdict: "tree", downloads: ["192.0.2.1"] }],
			["192.0.2.1", { verdict: "outside" }],
		] as const) {
			const { status, stdout } = runLane(host, lane);
			assert.equal(status, 0, stdout);
			assert.doesNotMatch(stdout, /reached outside hosts/u);
		}
	});

	it("only warns in a merge group, so the check itself cannot evict a change", () => {
		const { status, stdout } = runLane(
			"192.0.2.1",
			{ verdict: "tree" },
			"merge_group",
		);
		assert.equal(status, 0, stdout);
		assert.match(stdout, /::warning title=lane probe reached outside hosts::/u);
	});

	it("tells a local address from an outside one", () => {
		for (const host of [
			undefined,
			"",
			"localhost",
			"app.hobo.localhost",
			"127.0.0.53",
			"::1",
			"[::1]",
		])
			assert.equal(outsideHost({ host }), undefined, host);
		assert.equal(outsideHost({ path: "/run/docker.sock" }), undefined);
		for (const host of ["registry.npmjs.org", "localhost.example.test"])
			assert.equal(outsideHost({ host }), host);
		assert.equal(outsideHost({ host: "Example.TEST." }), "example.test");
	});

	it("counts a container on this machine's Docker bridge as local", () => {
		const address = (cidr: string) => ({
			address: cidr.slice(0, cidr.indexOf("/")),
			cidr,
			family: "IPv4" as const,
			internal: false,
			mac: "02:42:00:00:00:01",
			netmask: "255.255.0.0",
		});
		const interfaces = {
			docker0: [address("172.17.0.1/16")],
			"br-0123456789ab": [address("172.20.0.1/16")],
			eth0: [address("10.1.0.4/16")],
		};
		for (const host of ["172.17.0.2", "172.20.0.9"])
			assert.equal(outsideHost({ host }, interfaces), undefined, host);
		for (const host of ["172.18.0.2", "10.1.0.5", "example.test"])
			assert.equal(outsideHost({ host }, interfaces), host);
	});

	it("watches the repository's own programs and its Vitest runs, not other tools", () => {
		const root = "/work/hobo";
		const vitest = `${root}/node_modules/vitest/vitest.mjs`;
		assert.equal(watchedProcess(`${root}/scripts/a.mts`, false, root), true);
		assert.equal(watchedProcess(vitest, true, root), true);
		assert.equal(watchedProcess(vitest, false, root), false);
		assert.equal(watchedProcess("/opt/node/bin/npm", true, root), false);
		assert.equal(watchedProcess(undefined, true, root), false);
	});
});
