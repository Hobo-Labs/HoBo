import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runImportInspection } from "../src/import-inspection.js";

const entry = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const CLI_RUN_TIMEOUT_MS = 20_000;

async function inspect(cwd: string, ...args: readonly string[]) {
	const { stdout } = await runImportInspection([
		"import",
		"inspect",
		...args,
		"--cwd",
		cwd,
		"--json",
	]);
	return { stdout, report: JSON.parse(stdout) };
}

it(
	"inventories a Compose export without printing environment values or changing the checkout",
	async () => {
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
					missing: { volumes: [{ type: "volume", source: "undeclared" }] },
				},
				volumes: { data: {} },
				secrets: { connection: { file: "private.env" } },
			});
			const path = join(root, "compose-export.json");
			writeFileSync(path, manifest);
			const first = spawnSync(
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
					timeout: CLI_RUN_TIMEOUT_MS,
				},
			);
			expect(first.status, first.stderr).toBe(0);
			expect(JSON.parse(first.stdout).data).toMatchObject({
				applyReady: false,
				entries: [
					{ id: "hostname/web.example.com", disposition: "adopt" },
					{ id: "secret/connection", disposition: "adopt" },
					{ id: "service/db", disposition: "move-separately" },
					{ id: "service/missing", disposition: "unsupported" },
					{ id: "service/privileged", disposition: "unsupported" },
					{ id: "service/web", disposition: "recreate" },
					{ id: "service/worker", disposition: "recreate" },
					{ id: "volume/data", disposition: "move-separately" },
					{ id: "volume/undeclared", disposition: "move-separately" },
				],
			});
			expect(first.stdout).not.toMatch(/fixture-private-value|private\.env/u);
			expect((await inspect(root, "file=compose-export.json")).stdout).toBe(
				first.stdout,
			);
			expect(readFileSync(path, "utf8")).toBe(manifest);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	CLI_RUN_TIMEOUT_MS,
);

it.each([
	[
		"railway",
		{
			services: ["web", "worker"],
			volumes: ["store"],
			databases: ["postgres"],
		},
		["secret/DB_SETTINGS"],
	],
	[
		"vercel",
		{ services: ["web"], functions: ["search"], databases: ["external-db"] },
		["function/search", "secret/DB_SETTINGS"],
	],
] as const)(
	"assesses a normalized %s export offline",
	async (source, resources, blockers) => {
		const root = mkdtempSync(join(tmpdir(), "hobo-export-assessment-"));
		try {
			const manifest = JSON.stringify({
				...resources,
				source,
				environmentNames: ["DB_SETTINGS"],
				domains: ["fixture.test"],
				sealedValues: { DB_SETTINGS: "not-for-output" },
			});
			const path = join(root, "export.json");
			writeFileSync(path, manifest);
			const first = await inspect(root, "file=export.json", `source=${source}`);
			const { data } = first.report;
			expect(data).toMatchObject({
				applyReady: false,
				source,
				downtime: "unknown",
				plan: {
					id: `${source}-migration-review`,
					blockers,
					dnsOwner: "unverified",
				},
			});
			expect(first.stdout).not.toContain("not-for-output");
			const mismatch = source === "railway" ? "vercel" : "railway";
			expect(
				(await inspect(root, "file=export.json", `source=${mismatch}`)).report,
			).toMatchObject({ code: "HOBO_IMPORT_INVENTORY_INVALID" });
			expect(readFileSync(path, "utf8")).toBe(manifest);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

it("refuses an export it cannot inventory in full", async () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-import-refused-"));
	try {
		const invalid = { code: "HOBO_IMPORT_INVENTORY_INVALID" };
		const path = join(root, "export.json");
		const web = { image: "web" };
		const railway = { source: "railway", services: ["web"] };
		for (const [content, ...source] of [
			["not json"],
			[JSON.stringify(["web"])],
			[JSON.stringify({ services: {} })],
			[JSON.stringify({ services: { "../web": web } })],
			[JSON.stringify({ services: { web: "image" } })],
			[JSON.stringify({ services: { web: { secrets: [{ source: 1 }] } } })],
			[JSON.stringify({ services: { web }, volumes: ["data"] })],
			[JSON.stringify({ services: { web }, secrets: { "a/b": {} } })],
			[JSON.stringify({ services: { web } }), "source=heroku"],
			[JSON.stringify(railway), "source=railway", "extra"],
			[JSON.stringify({ ...railway, services: [] }), "source=railway"],
			[JSON.stringify({ ...railway, volumes: "data" }), "source=railway"],
			[JSON.stringify({ ...railway, domains: ["a", "a"] }), "source=railway"],
			[JSON.stringify({ ...railway, databases: [""] }), "source=railway"],
			[" ".repeat(1024 * 1024) + JSON.stringify({ services: { web } })],
		] as const) {
			writeFileSync(path, content);
			expect(
				(await inspect(root, "file=export.json", ...source)).report,
				content.slice(0, 80),
			).toMatchObject(invalid);
		}
		writeFileSync(path, JSON.stringify({ services: { web } }));
		symlinkSync(path, join(root, "link.json"));
		for (const file of ["link.json", "missing.json", "."])
			expect((await inspect(root, `file=${file}`)).report, file).toMatchObject(
				invalid,
			);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("classifies scheduled jobs, registry images and bind mounts", async () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-import-kinds-"));
	try {
		writeFileSync(
			join(root, "export.json"),
			JSON.stringify({
				services: {
					nightly: { image: "job", labels: { "hobo.schedule": "@daily" } },
					cache: { image: "registry.example.com/library/redis:8" },
					bound: { volumes: [{ type: "bind", source: "/srv" }] },
					hostnet: { network_mode: "host" },
				},
			}),
		);
		expect(
			(await inspect(root, "file=export.json")).report.data.entries,
		).toMatchObject([
			{ id: "service/bound", kind: "worker", disposition: "unsupported" },
			{ id: "service/cache", kind: "database", disposition: "move-separately" },
			{ id: "service/hostnet", kind: "worker", disposition: "unsupported" },
			{
				id: "service/nightly",
				kind: "scheduled-job",
				disposition: "recreate",
			},
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
