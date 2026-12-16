import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));

it("inventories a Compose export without printing environment values or changing the checkout", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-import-review-"));
	try {
		const manifest = JSON.stringify({
			services: {
				web: {
					ports: [{ target: 8080 }],
					hostname: "web.example.com",
					secrets: ["connection"],
					environment: { TOKEN: "fixture-private-value" },
				},
				worker: { image: "worker" },
				db: {
					image: "postgres:18",
					volumes: [{ type: "volume", source: "data" }],
				},
				privileged: { privileged: true },
			},
			volumes: { data: {} },
			secrets: { connection: { file: "private.env" } },
		});
		const path = join(root, "compose-export.json");
		writeFileSync(path, manifest);
		const run = () =>
			spawnSync(
				process.execPath,
				[
					entry,
					"import",
					"inspect",
					"file=compose-export.json",
					"--cwd",
					root,
					"--json",
				],
				{
					cwd: root,
					encoding: "utf8",
					timeout: 20_000,
				},
			);
		const first = run();
		expect(first.status, first.stderr).toBe(0);
		expect(JSON.parse(first.stdout).data).toMatchObject({
			applyReady: false,
			entries: [
				{ id: "hostname/web.example.com", disposition: "adopt" },
				{ id: "secret/connection", disposition: "adopt" },
				{ id: "service/db", disposition: "move-separately" },
				{ id: "service/privileged", disposition: "unsupported" },
				{ id: "service/web", disposition: "recreate" },
				{ id: "service/worker", disposition: "recreate" },
				{ id: "volume/data", disposition: "move-separately" },
			],
		});
		expect(first.stdout).not.toMatch(/fixture-private-value|private\.env/u);
		expect(JSON.parse(run().stdout).data).toEqual(
			JSON.parse(first.stdout).data,
		);
		expect(readFileSync(path, "utf8")).toBe(manifest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
