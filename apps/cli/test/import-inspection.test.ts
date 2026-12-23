import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runImportInspection } from "../src/import-inspection.js";
import type { JsonObject } from "../src/json.js";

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
					{ id: "volume/undeclared", disposition: "unsupported" },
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
					blockers: blockers.map((id) => ({
						id,
						instruction: expect.stringMatching(/\S/u),
					})),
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

it("classifies scheduled jobs, registry images, bind mounts and unreadable secrets", async () => {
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
					locked: { secrets: [{ source: 1 }] },
				},
			}),
		);
		expect(
			(await inspect(root, "file=export.json")).report.data.entries,
		).toMatchObject([
			{
				id: "manifest/service/locked",
				kind: "manifest",
				disposition: "unsupported",
			},
			{ id: "service/bound", kind: "worker", disposition: "unsupported" },
			{ id: "service/cache", kind: "database", disposition: "move-separately" },
			{ id: "service/hostnet", kind: "worker", disposition: "unsupported" },
			{ id: "service/locked", kind: "worker", disposition: "recreate" },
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

const checkouts: string[] = [];

afterEach(() => {
	for (const root of checkouts.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function checkoutWith(files: Readonly<Record<string, string>>) {
	const root = mkdtempSync(join(tmpdir(), "hobo-import-checkout-"));
	checkouts.push(root);
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), body);
	}
	return root;
}

function checksums(root: string) {
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile())
		.map((file) => {
			const path = join(file.parentPath, file.name);
			return `${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
		})
		.sort();
}

async function inspectTwice(root: string, ...args: string[]) {
	const before = checksums(root);
	const run = () =>
		runImportInspection([
			"import",
			"inspect",
			...args,
			"--cwd",
			root,
			"--json",
		]);
	const first = await run();
	const second = await run();
	expect(first.exitCode, first.stdout + first.stderr).toBe(0);
	const { data } = JSON.parse(first.stdout);
	expect(JSON.parse(second.stdout).data).toEqual(data);
	expect(checksums(root)).toEqual(before);
	const ids: string[] = data.entries.map((entry: { id: string }) => entry.id);
	expect(new Set(ids).size).toBe(ids.length);
	return {
		data,
		output: first.stdout + first.stderr,
		inventory: Object.fromEntries(
			data.entries.map(
				(entry: { id: string; kind: string; disposition: string }) => [
					entry.id,
					`${entry.kind} ${entry.disposition}`,
				],
			),
		),
		blockers: Object.fromEntries(
			data.plan.blockers.map((blocker: { id: string; instruction: string }) => [
				blocker.id,
				blocker.instruction,
			]),
		),
	};
}

const inspectCompose = (document: JsonObject) =>
	inspectTwice(
		checkoutWith({ "compose-export.json": JSON.stringify(document) }),
		"file=compose-export.json",
	);

it("inventories a Git app once without running its package scripts", async () => {
	const canary = "node -e \"require('fs').writeFileSync('canary','ran')\"";
	const root = checkoutWith({
		".git/HEAD": "ref: refs/heads/main\n",
		"package.json": JSON.stringify({
			dependencies: { express: "5.0.0" },
			scripts: {
				preinstall: canary,
				prepare: canary,
				build: canary,
				start: canary,
			},
		}),
		"package-lock.json": "{}",
		".env.example":
			'\uFEFFDATABASE_URL=fixture-private-value\nexport API_TOKEN="fixture-private-value"\n',
		".env.sample": "API_TOKEN=fixture-private-value\n",
		"vercel.json": JSON.stringify({
			crons: [
				{
					path: "/api/digest?key=fixture-private-value",
					schedule: "0 5 * * *",
				},
				{ path: "/api/digest", schedule: "0 17 * * *" },
			],
		}),
	});
	const { data, output, inventory, blockers } = await inspectTwice(root);
	expect(inventory).toEqual({
		"scheduled-job/api/digest": "scheduled-job recreate",
		"secret/API_TOKEN": "secret-reference adopt",
		"secret/DATABASE_URL": "secret-reference adopt",
		"service/app": "web recreate",
	});
	expect(data.entries[0].reason).toMatch(/^2 schedules call this path/u);
	expect(Object.keys(blockers)).toEqual([
		"secret/API_TOKEN",
		"secret/DATABASE_URL",
	]);
	expect(data).toMatchObject({
		source: "checkout",
		applyReady: false,
		dataSize: "unknown",
		downtime: "unknown",
		backup: expect.stringMatching(/\S/u),
		rollback: expect.stringMatching(/\S/u),
		inventoryDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
		plan: { id: "checkout-migration-review" },
		checkout: { settings: { kind: "node", root: "." } },
	});
	expect(output).not.toContain("fixture-private-value");
});

it("asks about an app without a port and keeps its volumes separate", async () => {
	const { inventory } = await inspectTwice(
		checkoutWith({
			"jobs/queue/Dockerfile":
				'FROM scratch\nVOLUME ["/var/lib/queue", "/cache"]\nVOLUME /cache\n',
		}),
	);
	expect(inventory).toEqual({
		"service/jobs/queue": "worker unsupported",
		"volume/cache": "volume move-separately",
		"volume/var/lib/queue": "volume move-separately",
	});
});

it("moves an app built on a database image separately", async () => {
	const { inventory } = await inspectTwice(
		checkoutWith({
			Dockerfile:
				"FROM node:24 AS build\nFROM --platform=linux/amd64 postgres:18\n",
		}),
	);
	expect(inventory).toEqual({ "service/app": "database move-separately" });
});

it.each([
	[
		"registry.example/library/postgres",
		"port=5432",
		"database move-separately",
	],
	["registry.example:5000/postgres", "kind=image", "database move-separately"],
	["registry.example/team/postgres-admin", "port=5432", "web recreate"],
])(
	"lists a reviewed %s image with %s as %s",
	async (repository, option, expected) => {
		const { inventory } = await inspectTwice(
			checkoutWith({}),
			`image=${repository}@sha256:${"a".repeat(64)}`,
			option,
		);
		expect(inventory).toEqual({ "service/app": expected });
	},
);

it("blocks a checkout whose declarations it cannot list", async () => {
	const root = checkoutWith({
		Dockerfile: "FROM scratch\nEXPOSE 8080\nVOLUME $DATA\n",
		"compose.yaml": "services: {}\n",
		".env.example": "TOKEN=\nprivateFixtureValue\n",
		"vercel.json": "[]",
	});
	symlinkSync(join(root, "Dockerfile"), join(root, ".env.template"));
	const { inventory, blockers, output } = await inspectTwice(root);
	expect(inventory).toEqual({
		"manifest/.env.example": "manifest unsupported",
		"manifest/.env.template": "manifest unsupported",
		"manifest/compose.yaml": "manifest unsupported",
		"manifest/Dockerfile": "manifest unsupported",
		"manifest/vercel.json": "manifest unsupported",
		"secret/TOKEN": "secret-reference adopt",
		"service/app": "web recreate",
	});
	expect(blockers["manifest/compose.yaml"]).toContain(
		"docker compose --profile '*' config --no-interpolate --format json",
	);
	expect(output).not.toContain("privateFixtureValue");
});

it("points a checkout with several build roots at its Compose export", async () => {
	const { exitCode, stdout } = await runImportInspection([
		"import",
		"inspect",
		"--cwd",
		checkoutWith({
			"compose.yaml": "services: {}\n",
			"api/Dockerfile": "FROM scratch\n",
			"web/Dockerfile": "FROM scratch\n",
		}),
	]);
	expect(exitCode).not.toBe(0);
	expect(stdout).toMatch(/Multiple build roots.*api, web.*compose\.yaml/su);
});

it.each([
	{
		files: { Dockerfile: "FROM scratch\nEXPOSE 80 443\n" },
		disposition: "unsupported",
		reason: /listening port/u,
	},
	{
		files: {
			"package.json": JSON.stringify({ scripts: { start: "node queue.js" } }),
			"package-lock.json": "{}",
		},
		disposition: "recreate",
		reason: /port 3000 is assumed/u,
	},
])("says when an app's port is not certain ($disposition)", async (example) => {
	const { data } = await inspectTwice(
		checkoutWith(example.files as Record<string, string>),
	);
	expect(data.entries).toEqual([
		{
			id: "service/app",
			kind: "web",
			disposition: example.disposition,
			reason: expect.stringMatching(example.reason),
		},
	]);
});

it("reports missing build settings as a blocker on the app", async () => {
	const root = checkoutWith({ "package.json": "{}" });
	const { blockers } = await inspectTwice(root);
	const instruction =
		"Commit a matching lockfile. Define scripts.start or add server.js.";
	expect(blockers).toEqual({ "service/app": instruction });
	const { stdout } = await runImportInspection([
		"import",
		"inspect",
		"--cwd",
		root,
	]);
	expect(stdout).toContain(`service/app (web, unsupported): ${instruction}`);
	expect(stdout).toMatch(/downtime: unknown.*Backup: .*Rollback: /su);
});

it("inventories a Compose web, worker and database stack once", async () => {
	const { inventory, blockers } = await inspectCompose({
		services: {
			web: {
				ports: [{ target: 8080 }],
				hostname: "app.example.com",
				depends_on: { db: { condition: "service_healthy" } },
				labels: {
					"traefik.http.routers.web.rule":
						"Host(`App.example.com`) || Host(`www.example.com`)",
				},
				networks: { default: null, backend: null },
				configs: [{ source: "routes", target: "/routes" }],
				secrets: [{ source: "session" }],
			},
			worker: {
				depends_on: ["db"],
				networks: ["backend"],
				secrets: ["session"],
				environment: { PRICE: "$$5", LEVEL: "${LEVEL:-info}" },
			},
			db: {
				image: "registry.example/library/postgres:18",
				volumes: [{ type: "volume", source: "data" }],
				networks: { backend: null },
			},
			site: {
				labels: { "traefik.http.routers.site.rule": "Host(`www.example.com`)" },
			},
			nightly: {
				image: "postgres:18",
				labels: ["hobo.schedule=0 5 * * *"],
			},
		},
		volumes: { data: null },
		secrets: { session: { file: "session.txt" } },
		configs: { routes: { file: "routes.json" } },
		networks: { default: {}, backend: {} },
	});
	expect(inventory).toEqual({
		"config/routes": "config recreate",
		"hostname/app.example.com": "hostname adopt",
		"hostname/www.example.com": "hostname adopt",
		"network/backend": "network recreate",
		"network/default": "network recreate",
		"secret/session": "secret-reference adopt",
		"service/db": "database move-separately",
		"service/nightly": "scheduled-job recreate",
		"service/site": "web recreate",
		"service/web": "web recreate",
		"service/worker": "worker recreate",
		"volume/data": "volume move-separately",
	});
	expect(Object.keys(blockers)).toEqual(["secret/session"]);
});

it("separates database images by repository and asks about other stored data", async () => {
	const digest = `@sha256:${"a".repeat(64)}`;
	const databases = [
		"postgis/postgis:18-3.6",
		"bitnami/postgresql",
		`docker.io/pgvector/pgvector:pg18${digest}`,
		"timescale/timescaledb-ha:pg18",
		"registry.example:5000/mirror/percona/percona-server:8.4",
		`valkey/valkey${digest}`,
		"container-registry.oracle.com/mysql/community-server:8.4",
		"mongodb/mongodb-atlas-local:8",
		"registry.example/rhel9/postgresql-15:latest",
		"quay.io/sclorg/mysql-80-c9s",
	];
	const volumes = [{ type: "volume", source: "data" }];
	const { inventory, data } = await inspectCompose({
		services: {
			...Object.fromEntries(
				databases.map((image, index) => [`db-${index}`, { image, volumes }]),
			),
			unknown: { image: "vendor/store:2", volumes },
			nightly: {
				image: "vendor/store:2",
				labels: ["hobo.schedule=0 5 * * *"],
				volumes,
			},
			backup: {
				image: "postgres:18",
				labels: ["hobo.schedule=0 5 * * *"],
				volumes,
			},
			anonymous: {
				image: "vendor/store:2",
				volumes: [{ type: "volume", target: "/var/lib/store" }],
			},
			shared: { image: "vendor/store:2", volumes_from: ["built"] },
			viewer: { image: "vendor/viewer:2", volumes_from: ["built:ro"] },
			server: { image: "vendor/community-server:1" },
			reader: {
				image: "vendor/reader:2",
				volumes: [{ type: "volume", source: "data", read_only: true }],
			},
			built: { image: "team/app", build: { context: "." }, volumes },
			exporter: { image: "vendor/postgres-exporter:1" },
		},
		volumes: { data: null },
	});
	expect(inventory).toEqual({
		...Object.fromEntries(
			databases.map((_, index) => [
				`service/db-${index}`,
				"database move-separately",
			]),
		),
		"service/unknown": "worker move-separately",
		"service/nightly": "scheduled-job move-separately",
		"service/backup": "scheduled-job recreate",
		"service/anonymous": "worker unsupported",
		"service/shared": "worker move-separately",
		"service/viewer": "worker recreate",
		"service/server": "worker recreate",
		"service/reader": "worker recreate",
		"service/built": "worker recreate",
		"service/exporter": "worker recreate",
		"volume/data": "volume move-separately",
	});
	const asked = data.entries.filter(({ reason }: { reason: string }) =>
		reason.includes("Ask its owner"),
	);
	expect(asked.map(({ id }: { id: string }) => id)).toEqual([
		"service/anonymous",
		"service/nightly",
		"service/shared",
		"service/unknown",
	]);
	expect(asked[1].reason).toContain("stop the source schedule");
	expect(data.plan.blockers).toEqual([
		{
			id: "service/anonymous",
			instruction: expect.stringMatching(/undeclared volumes/u),
		},
	]);
});

it("reads Compose names through their defaults and blocks the rest", async () => {
	const { inventory, output } = await inspectCompose({
		services: {
			store: {
				image: "${STORE_IMAGE:-${MIRROR:-registry.example}/postgres:18}",
				labels: { "traefik.tcp.routers.store.rule": "HostSNI(`*`)" },
			},
			site: {
				networks: ["${NET:-front}"],
				deploy: {
					labels: [
						"traefik.http.routers.site.rule=Host(`${DOMAIN:-app.example.com}`)",
					],
				},
				env_file: [{ path: "fixture-private-value.env", required: true }],
			},
			queue: { networks: ["${QUEUE_NET}"], hostname: "${QUEUE_HOST}" },
		},
		networks: { front: {} },
	});
	expect(inventory).toEqual({
		"env-file/site": "manifest unsupported",
		"hostname/app.example.com": "hostname adopt",
		"manifest/service/queue": "manifest unsupported",
		"network/front": "network recreate",
		"service/queue": "worker recreate",
		"service/site": "web recreate",
		"service/store": "database move-separately",
		"variable/QUEUE_HOST": "variable-reference unsupported",
		"variable/QUEUE_NET": "variable-reference unsupported",
	});
	expect(output).not.toContain("fixture-private-value");
});

it("blocks every unresolved Compose reference with an instruction and no value", async () => {
	const { inventory, blockers, output } = await inspectCompose({
		services: {
			web: {
				image: "registry.example/web:${TAG}",
				depends_on: {
					cache: { condition: "service_started" },
					metrics: { condition: "service_started", required: false },
				},
				network_mode: "service:tunnel",
				links: ["search:es"],
				environment: {
					INHERITED: null,
					"discovery.type": null,
					URL: "$BARE/${DEFAULTED:-fixture-private-value}/${OUTER:-${INNER}}",
					REQUIRED: "${REQUIRED:?fixture-private-value}",
				},
				configs: ["absent"],
				secrets: ["absent"],
			},
			linked: {
				external_links: ["legacy:db"],
				environment: ["fixture-private-value with spaces"],
			},
			worker: {
				networks: ["absent"],
				volumes: [{ type: "volume", source: "shared" }],
			},
		},
		configs: { flags: { environment: "FLAGS" } },
		networks: { edge: { external: true } },
		secrets: { vault: { external: true } },
		volumes: { shared: { external: { name: "fixture-private-value" } } },
	});
	expect(inventory).toEqual({
		"config/absent": "config unsupported",
		"config/flags": "config recreate",
		"manifest/service/linked": "manifest unsupported",
		"network/absent": "network unsupported",
		"network/edge": "network unsupported",
		"secret/absent": "secret-reference unsupported",
		"secret/vault": "secret-reference unsupported",
		"service/cache": "service-reference unsupported",
		"service/linked": "worker unsupported",
		"service/search": "service-reference unsupported",
		"service/tunnel": "service-reference unsupported",
		"service/web": "worker recreate",
		"service/worker": "worker recreate",
		"variable/BARE": "variable-reference unsupported",
		"variable/discovery.type": "variable-reference unsupported",
		"variable/FLAGS": "variable-reference unsupported",
		"variable/INHERITED": "variable-reference unsupported",
		"variable/INNER": "variable-reference unsupported",
		"variable/REQUIRED": "variable-reference unsupported",
		"variable/TAG": "variable-reference unsupported",
		"volume/shared": "volume unsupported",
	});
	expect(Object.keys(blockers)).toEqual(
		Object.keys(inventory).filter(
			(id) => !["config/flags", "service/web", "service/worker"].includes(id),
		),
	);
	for (const instruction of Object.values(blockers))
		expect(instruction).toMatch(/before apply|inspect again/u);
	expect(output).not.toContain("fixture-private-value");
});
