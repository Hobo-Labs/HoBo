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
			{ id: "host-folder/bound", kind: "volume", disposition: "unsupported" },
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

const inspectCompose = (document: JsonObject, ...args: string[]) =>
	inspectTwice(
		checkoutWith({ "compose-export.json": JSON.stringify(document) }),
		"file=compose-export.json",
		...args,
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

it("blocks platform settings that a checkout keeps for its host", async () => {
	const { inventory, blockers, output } = await inspectTwice(
		checkoutWith({
			Dockerfile: "FROM scratch\nEXPOSE 3000\n",
			"railway.toml": '[deploy]\ncronSchedule = "fixture-private-value"\n',
			"vercel.json": JSON.stringify({
				crons: [{ path: "/api/tick", schedule: "* * * * *" }],
				functions: { "fixture-private-value": { maxDuration: 600 } },
			}),
		}),
	);
	expect(inventory).toEqual({
		"platform-settings/railway.toml": "manifest unsupported",
		"platform-settings/vercel.json": "manifest unsupported",
		"scheduled-job/api/tick": "scheduled-job recreate",
		"service/app": "web recreate",
	});
	expect(blockers["platform-settings/vercel.json"]).toContain("functions");
	expect(blockers["platform-settings/railway.toml"]).toContain(
		"source=railway",
	);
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
		"docker compose --profile '*' config --no-interpolate --no-path-resolution --format json",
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
		"cassandra:5",
		"clickhouse/clickhouse-server:25.8",
		"cockroachdb/cockroach:v25.3.0",
		"couchdb:3",
		"docker.elastic.co/elasticsearch/elasticsearch:9.1.0",
		"eqalpha/keydb",
		"influxdb:2",
		"neo4j:5",
		"opensearchproject/opensearch:3",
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

const inspectExport = (source: string, document: JsonObject) =>
	inspectTwice(
		checkoutWith({ "export.json": JSON.stringify({ source, ...document }) }),
		"file=export.json",
		`source=${source}`,
	);

async function refusal(document: JsonObject, ...args: string[]) {
	const root = checkoutWith({ "export.json": JSON.stringify(document) });
	const before = checksums(root);
	const { exitCode, stdout } = await runImportInspection([
		"import",
		"inspect",
		"file=export.json",
		...args,
		"--cwd",
		root,
		"--json",
	]);
	expect(exitCode).not.toBe(0);
	expect(checksums(root)).toEqual(before);
	return JSON.parse(stdout);
}

const orderedIds = (data: {
	plan: { dependencyOrder: { id: string }[] };
}): string[] => data.plan.dependencyOrder.map(({ id }) => id);

it("orders a Railway project by its mounts and dependencies", async () => {
	const { data, inventory, blockers, output } = await inspectExport("railway", {
		services: ["api", "web"],
		databases: ["postgres"],
		volumes: ["orphan", "store"],
		environmentNames: ["SESSION_KEY"],
		domains: ["app.example.com"],
		mounts: { "database/postgres": ["store"], "service/web": ["uploads"] },
		dependencies: {
			"service/api": ["service/web", "database/postgres"],
			"service/web": ["service/mailer"],
		},
		sealedValues: { SESSION_KEY: "fixture-private-value" },
	});
	expect(data.plan).toMatchObject({
		id: "railway-migration-review",
		dnsOwner: "unverified",
		dataTransfer: expect.stringMatching(/Owner-managed/u),
		abort: expect.stringMatching(/\S/u),
	});
	expect(data.plan.dependencyOrder).toEqual([
		{ id: "secret/SESSION_KEY", after: [] },
		{ id: "volume/orphan", after: [] },
		{ id: "volume/store", after: [] },
		{ id: "volume/uploads", after: [] },
		{ id: "database/postgres", after: ["volume/store"] },
		{ id: "service/mailer", after: [] },
		{ id: "service/web", after: ["service/mailer", "volume/uploads"] },
		{ id: "service/api", after: ["database/postgres", "service/web"] },
		{ id: "hostname/app.example.com", after: [] },
	]);
	expect(inventory).toMatchObject({
		"volume/store": "volume move-separately",
		"volume/uploads": "volume unsupported",
	});
	expect(Object.keys(blockers)).toEqual([
		"secret/SESSION_KEY",
		"service/mailer",
		"volume/uploads",
	]);
	expect(
		data.entries.find(({ id }: { id: string }) => id === "volume/orphan"),
	).toMatchObject({ reason: expect.stringMatching(/^No service mount/u) });
	expect(data.plan.steps.join(" ")).toContain("railway volume files");
	expect(output).not.toContain("fixture-private-value");
});

it("orders a Vercel project after its external database", async () => {
	const { data, blockers } = await inspectExport("vercel", {
		services: ["web"],
		functions: ["search"],
		databases: ["external-db"],
		dependencies: {
			"service/web": ["function/search"],
			"function/search": ["database/external-db"],
		},
	});
	expect(orderedIds(data)).toEqual([
		"database/external-db",
		"function/search",
		"service/web",
	]);
	expect(Object.keys(blockers)).toEqual(["function/search"]);
	expect(data.plan.steps.join(" ")).toContain("vercel integration list");
	expect(data.downtime).toBe("unknown");
	expect(data.plan.downtimeAssumptions).toEqual([
		expect.stringMatching(/^No duration is estimated/u),
		expect.stringMatching(/does not use the data being moved/u),
		expect.stringMatching(/^Writes stop .*database\/external-db\.$/u),
		expect.stringMatching(/read-only mode: function\/search, service\/web/u),
		expect.stringMatching(/check them by hand/u),
		expect.stringMatching(/no job runs twice/u),
	]);
});

it("orders Compose services after what they depend on", async () => {
	const { data } = await inspectCompose({
		services: {
			app: {
				hostname: "app.example.com",
				depends_on: {
					worker: { condition: "service_started", required: false },
					absent: { condition: "service_started", required: false },
				},
			},
			worker: { depends_on: ["db"], secrets: ["session"] },
			db: {
				image: "postgres:18",
				volumes: [{ type: "volume", source: "data" }],
			},
		},
		volumes: { data: {} },
		secrets: { session: { file: "session.txt" } },
	});
	expect(data.source).toBe("compose");
	expect(data.plan.dependencyOrder).toEqual([
		{ id: "secret/session", after: [] },
		{ id: "volume/data", after: [] },
		{ id: "service/db", after: ["volume/data"] },
		{ id: "service/worker", after: ["secret/session", "service/db"] },
		{ id: "service/app", after: ["service/worker"] },
		{ id: "hostname/app.example.com", after: ["service/app"] },
	]);
});

it.each([
	{
		args: [],
		document: {
			services: {
				web: { depends_on: ["api"] },
				api: { depends_on: ["queue"] },
				queue: { links: ["api"] },
			},
		},
		cycle: "service/api -> service/queue -> service/api",
	},
	{
		args: ["source=railway"],
		document: {
			source: "railway",
			services: ["web"],
			dependencies: { "service/web": ["service/web"] },
		},
		cycle: "service/web -> service/web",
	},
])("refuses the dependency loop $cycle", async ({ args, document, cycle }) => {
	const result = await refusal(document as JsonObject, ...args);
	expect(result.code).toBe("HOBO_IMPORT_DEPENDENCY_CYCLE");
	expect(result.message).toContain(cycle);
});

it.each([
	{ mounts: { web: ["store"] } },
	{ mounts: { "service/web": "store" } },
	{ mounts: { "service/web": ["../store"] } },
	{ dependencies: { "service/web": ["volume/store"] } },
	{ dependencies: ["service/web"] },
])("refuses malformed provider relations %j", async (relation) => {
	const result = await refusal(
		{
			source: "railway",
			services: ["web"],
			volumes: ["store"],
			...relation,
		} as JsonObject,
		"source=railway",
	);
	expect(result.code).toBe("HOBO_IMPORT_INVENTORY_INVALID");
});

it("recognizes a Coolify project and blocks what only Coolify supplies", async () => {
	const { data, inventory, blockers, output } = await inspectCompose({
		services: {
			app: {
				labels: {
					"coolify.managed": "true",
					"coolify.applicationUuid": "fixture-private-value",
					"coolify.service.subId": "fixture-private-value",
					"coolify.future": "fixture-private-value",
					"caddy_1.import": "team_login",
					caddy_0: "https://app.example.com:443/path, http://www.example.com",
				},
				networks: { coolify: null },
				environment: {
					SERVICE_FQDN_APP_3000: null,
					SERVICE_PASSWORD_64_DB: "",
					SERVICE_USER_DB: "fixture-private-value",
					COOLIFY_BRANCH: "fixture-private-value",
					REGION: "{{team.REGION}}",
					ZONE: "{{ server.ZONE }}",
					DATABASE_KEY: "${SERVICE_BASE64_KEY:-fixture-private-value}",
				},
				volumes: [
					{
						type: "bind",
						source: "/data/coolify/applications/fixture-private-value/srv",
						target: "/srv",
					},
				],
			},
			db: {
				image: "postgres:18",
				volumes: [{ type: "volume", source: "data" }],
			},
		},
		networks: { coolify: { external: true } },
		volumes: { data: {} },
	});
	expect(data.source).toBe("coolify");
	expect(data.plan.id).toBe("coolify-migration-review");
	expect(data.plan.steps.join(" ")).toContain("/data/coolify");
	expect(inventory).toEqual({
		"host-folder/app": "volume unsupported",
		"hostname/app.example.com": "hostname adopt",
		"hostname/www.example.com": "hostname adopt",
		"network/coolify": "network unsupported",
		"platform-label/coolify.future": "manifest unsupported",
		"proxy-rule/app": "manifest unsupported",
		"service/app": "web unsupported",
		"service/db": "database move-separately",
		"shared-variable/server.ZONE": "variable-reference unsupported",
		"shared-variable/team.REGION": "variable-reference unsupported",
		"variable/SERVICE_BASE64_KEY": "variable-reference unsupported",
		"variable/SERVICE_FQDN_APP_3000": "variable-reference unsupported",
		"variable/SERVICE_PASSWORD_64_DB": "variable-reference unsupported",
		"variable/SERVICE_USER_DB": "variable-reference unsupported",
		"volume/data": "volume move-separately",
	});
	expect(blockers["network/coolify"]).toContain("Coolify supplies");
	expect(blockers["variable/SERVICE_USER_DB"]).toContain("existing value");
	expect(output).not.toContain("fixture-private-value");
});

it("recognizes a Dokploy project and blocks what only Dokploy supplies", async () => {
	const { data, inventory, blockers, output } = await inspectCompose({
		services: {
			app: {
				labels: [
					"dokploy.project=fixture-private-value",
					"traefik.http.routers.app.rule=Host(`app.example.com`)",
					"traefik.http.routers.app.middlewares=redirect-to-https@file",
				],
				networks: ["dokploy-network"],
				environment: {
					API_URL: "${{project.API_URL}}",
					DATABASE_KEY: "${SERVICE_FQDN_APP:?}",
				},
				volumes: [
					{ type: "bind", source: "../files/config", target: "/config" },
				],
			},
			admin: {
				labels: [
					"traefik.http.routers.admin.middlewares=secured",
					"traefik.http.middlewares.secured.chain.middlewares=redirect-to-https@file, team-only@file",
				],
			},
			partner: {
				labels: { "traefik.http.routers.partner.tls.options": "mtls@file" },
			},
		},
		networks: { "dokploy-network": { external: true } },
	});
	expect(data.source).toBe("dokploy");
	expect(data.plan.steps.join(" ")).toContain("../files");
	expect(inventory).toEqual({
		"host-folder/app": "volume unsupported",
		"hostname/app.example.com": "hostname adopt",
		"manifest/platform": "manifest unsupported",
		"network/dokploy-network": "network unsupported",
		"proxy-rule/admin": "manifest unsupported",
		"proxy-rule/partner": "manifest unsupported",
		"service/admin": "worker recreate",
		"service/app": "web unsupported",
		"service/partner": "worker recreate",
		"shared-variable/project.API_URL": "variable-reference unsupported",
		"variable/SERVICE_FQDN_APP": "variable-reference unsupported",
	});
	expect(blockers["network/dokploy-network"]).toContain("Dokploy supplies");
	expect(blockers["manifest/platform"]).toMatch(/source=dokploy/u);
	expect(output).not.toContain("fixture-private-value");
});

it("trusts the platform an owner states over ambiguous names", async () => {
	const document = {
		services: {
			web: {
				environment: {
					COOLIFY_API_URL: "https://coolify.example.com",
					SERVICE_URL_API: "http://api:8080",
					BILLING: "${SERVICE_PASSWORD_BILLING:-fixture-private-value}",
				},
				volumes: [{ type: "bind", source: "../files", target: "/files" }],
			},
		},
	};
	const guessed = await inspectCompose(document);
	expect(guessed.data.source).toBe("compose");
	expect(guessed.inventory).toEqual({
		"host-folder/web": "volume unsupported",
		"service/web": "worker unsupported",
	});
	const coolify = await inspectCompose(document, "source=coolify");
	expect(coolify.data.source).toBe("coolify");
	expect(coolify.inventory).toEqual({
		"host-folder/web": "volume unsupported",
		"service/web": "worker unsupported",
		"variable/SERVICE_PASSWORD_BILLING": "variable-reference unsupported",
		"variable/SERVICE_URL_API": "variable-reference unsupported",
	});
	expect(coolify.output).not.toContain("fixture-private-value");
	const dokploy = await inspectCompose(document, "source=dokploy");
	expect(dokploy.data.source).toBe("dokploy");
	expect(dokploy.blockers["host-folder/web"]).toContain("Dokploy keeps");
});

it.each([
	{ environment: ["SERVICE_FQDN_WEB_3000", "KEY=${SERVICE_PASSWORD_WEB}"] },
	{ build: { args: { SERVICE_FQDN_WEB: "" } } },
	{ environment: { COOLIFY_URL: "" } },
	{
		environment: {
			USER_NAME: "${SERVICE_USER_DB:-app}",
			USER_KEY: "${SERVICE_PASSWORD_DB:-app}",
		},
	},
])("recognizes Coolify by the variables it fills in: %j", async (web) => {
	const { data, blockers } = await inspectCompose({ services: { web } });
	expect(data.source).toBe("coolify");
	expect(Object.keys(blockers)).toContainEqual(
		expect.stringMatching(/^variable\/(?:SERVICE_|COOLIFY_)/u),
	);
});

it("never prints a value from a mistyped Coolify setting", async () => {
	const { inventory, output } = await inspectCompose(
		{
			services: {
				web: { environment: ["SERVICE_PASSWORD_DB: fixture-private-value"] },
			},
		},
		"source=coolify",
	);
	expect(inventory).toMatchObject({
		"manifest/service/web": "manifest unsupported",
	});
	expect(output).not.toContain("fixture-private-value");
});

it("reads Coolify addresses with a default and routes the service they name", async () => {
	const { inventory } = await inspectCompose({
		services: {
			"web-app": {
				environment: [
					"SERVICE_FQDN_WEB_APP_3000",
					"PUBLIC_URL=${COOLIFY_URL:-http://localhost:3000}",
				],
			},
			"api-2": { environment: ["SERVICE_URL_API_2"] },
			jobs: { environment: { API: "${SERVICE_FQDN_WEB_APP}" } },
		},
	});
	expect(inventory).toEqual({
		"service/api-2": "web recreate",
		"service/jobs": "worker recreate",
		"service/web-app": "web recreate",
		"variable/COOLIFY_URL": "variable-reference unsupported",
		"variable/SERVICE_FQDN_WEB_APP": "variable-reference unsupported",
		"variable/SERVICE_FQDN_WEB_APP_3000": "variable-reference unsupported",
		"variable/SERVICE_URL_API_2": "variable-reference unsupported",
	});
});

it("leaves template text in an ordinary Compose project alone", async () => {
	const document = {
		services: {
			web: {
				command: ["render", "{{ server.name }}"],
				labels: {
					caddy_0: "(login)",
					caddy_1: "app.example.com",
					"caddy_1.import": "login",
				},
			},
		},
	};
	const { data, blockers } = await inspectCompose(document);
	expect(data.source).toBe("compose");
	expect(blockers).toEqual({});
	const stated = await inspectCompose(
		{ services: { web: { labels: { "coolify.managed": "true" } } } },
		"source=compose",
	);
	expect(stated.data.source).toBe("compose");
});

it("lets source=compose undo a platform guess", async () => {
	const document = {
		services: {
			web: { labels: { "coolify.note": "ours" }, networks: ["coolify"] },
		},
		networks: { coolify: { name: "coolify" } },
	};
	const guessed = await inspectCompose(document);
	expect(Object.keys(guessed.blockers)).toEqual([
		"network/coolify",
		"platform-label/coolify.note",
	]);
	const { data, inventory, blockers } = await inspectCompose(
		document,
		"source=compose",
	);
	expect(data.source).toBe("compose");
	expect(blockers).toEqual({});
	expect(inventory["network/coolify"]).toBe("network recreate");
});

it("asks whether Coolify generated a variable it cannot place", async () => {
	const document = {
		services: {
			web: {
				environment: {
					SERVICE_URL_WEB_3000: null,
					SERVICE_URL_API: "",
					DB_PASS: "${SERVICE_PASSWORD_DB}",
					REGION: "{{team.REGION}}",
				},
			},
		},
	};
	const { data, blockers } = await inspectCompose(document);
	expect(data.source).toBe("compose");
	expect(Object.keys(blockers).sort()).toEqual([
		"shared-variable/team.REGION",
		"variable/SERVICE_PASSWORD_DB",
		"variable/SERVICE_URL_API",
		"variable/SERVICE_URL_WEB_3000",
	]);
	for (const instruction of Object.values(blockers))
		expect(instruction).toMatch(/source=coolify.*source=compose/u);
	const stated = await inspectCompose(document, "source=compose");
	expect(Object.keys(stated.blockers).sort()).toEqual([
		"variable/SERVICE_PASSWORD_DB",
		"variable/SERVICE_URL_WEB_3000",
	]);
	for (const instruction of Object.values(stated.blockers))
		expect(instruction).not.toContain("Coolify");
});

it("blocks a template reference that Compose cannot read", async () => {
	const document = {
		services: {
			web: {
				environment: {
					DATABASE_URL: "${{DATABASE_URL}}",
					LITERAL: "$${{LITERAL}}",
				},
			},
		},
	};
	for (const args of [[], ["source=compose"]]) {
		const { blockers } = await inspectCompose(document, ...args);
		expect(Object.keys(blockers)).toEqual(["shared-variable/DATABASE_URL"]);
		expect(blockers["shared-variable/DATABASE_URL"]).toContain(
			"source=dokploy",
		);
	}
});

it("pauses writes for an app that keeps data in a host folder", async () => {
	const { data, inventory, blockers } = await inspectCompose({
		services: {
			app: { volumes: [{ type: "bind", source: "./data", target: "/data" }] },
			guess: {
				volumes: [
					{ type: "volume", source: "${DATA:-./guess}", target: "/data" },
				],
			},
			short: { volumes: ["${DATA:-./short}:/data"] },
			unset: {
				volumes: [{ type: "bind", source: "${UPLOADS}", target: "/data" }],
			},
			agent: {
				volumes: [
					{ type: "bind", source: "/var/run/docker.sock", target: "/d.sock" },
					{ type: "bind", source: "./conf", target: "/conf", read_only: true },
					"./certs:/certs:ro",
				],
			},
		},
	});
	expect(inventory).toEqual({
		"host-file/agent": "config unsupported",
		"host-folder/app": "volume unsupported",
		"host-folder/guess": "volume unsupported",
		"host-folder/short": "volume unsupported",
		"host-folder/unset": "volume unsupported",
		"service/agent": "worker unsupported",
		"service/app": "worker unsupported",
		"service/guess": "worker unsupported",
		"service/short": "worker unsupported",
		"service/unset": "worker unsupported",
		"variable/UPLOADS": "variable-reference unsupported",
	});
	expect(blockers["host-folder/app"]).toContain("every host path");
	expect(data.plan.downtimeAssumptions.join(" ")).toMatch(
		/Writes stop.*Affected: host-folder\/app, host-folder\/guess, host-folder\/short, host-folder\/unset\./u,
	);
});

it("pauses the services that use the data being moved", async () => {
	const { data } = await inspectCompose({
		services: {
			web: { ports: [{ target: 80 }], depends_on: ["api"] },
			api: { depends_on: ["db", "cache"] },
			cache: { image: "docker.io/valkey/valkey:9" },
			docs: { ports: [{ target: 81 }], volumes: [] },
			db: {
				image: "postgres:16",
				volumes: [{ type: "volume", source: "rows" }],
			},
		},
		volumes: { rows: {} },
	});
	const assumptions = data.plan.downtimeAssumptions.join(" ");
	expect(assumptions).toContain(
		"Affected: service/cache, service/db, volume/rows.",
	);
	expect(assumptions).toContain("read-only mode: service/api, service/web.");
});

it("lists storage named by a variable and private host files", async () => {
	const { inventory } = await inspectCompose({
		services: {
			photos: {
				volumes: [
					{ type: "volume", source: "${UPLOADS}/photos", target: "/data" },
				],
			},
			staged: { volumes: ["data_${STAGE}:/data"] },
			proxy: {
				volumes: [
					{
						type: "volume",
						source: "${SOCKET:-/var/run/docker.sock}",
						target: "/d.sock",
					},
					{ type: "image", source: "${ASSETS}", target: "/assets" },
				],
			},
			signer: {
				volumes: [
					{
						type: "bind",
						source: "/opt/app/cert.p12",
						target: "/cert.p12",
						read_only: true,
					},
					{
						type: "bind",
						source: "/etc/localtime",
						target: "/etc/localtime",
						read_only: true,
					},
					"${KEY:?set}:/key:ro",
				],
			},
		},
	});
	expect(inventory).toEqual({
		"host-file/signer": "config unsupported",
		"host-folder/photos": "volume unsupported",
		"host-folder/staged": "volume unsupported",
		"service/proxy": "worker unsupported",
		"service/staged": "worker unsupported",
		"variable/ASSETS": "variable-reference unsupported",
		"variable/KEY": "variable-reference unsupported",
		"variable/STAGE": "variable-reference unsupported",
		"service/photos": "worker unsupported",
		"service/signer": "worker unsupported",
		"variable/UPLOADS": "variable-reference unsupported",
	});
});

it("asks which platform runs an app that carries marks of both", async () => {
	const document = {
		services: {
			web: {
				labels: { "coolify.managed": "true", "dokploy.project": "app" },
				environment: { SERVICE_URL_API: "http://api:8080" },
			},
		},
	};
	const { blockers } = await inspectCompose(document);
	expect(blockers["manifest/platform"]).toMatch(/Coolify and Dokploy/u);
	const stated = await inspectCompose(document, "source=dokploy");
	expect(stated.data.source).toBe("dokploy");
	expect(stated.blockers).toEqual({});
});

it("prints the order, source steps and downtime assumptions", async () => {
	const { stdout } = await runImportInspection([
		"import",
		"inspect",
		"--cwd",
		checkoutWith({
			Dockerfile: "FROM scratch\nEXPOSE 8080\nVOLUME /data\n",
			"vercel.json": '{"crons":[{"path":"/tick","schedule":"0 5 * * *"}]}',
		}),
	]);
	expect(stdout).toMatch(
		/1\. volume\/data\n {2}2\. service\/app \(after volume\/data\)\n {2}3\. scheduled-job\/tick \(after service\/app\)/u,
	);
	expect(stdout).toMatch(
		/Steps for this checkout source:\n {2}1\. .*Downtime assumptions:\n {2}No duration.*DNS owner: .*Data transfer: .*Backup: .*Abort: .*Rollback: /su,
	);
});
