import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	LocalContainerStartError,
	LocalContainerUnhealthyError,
} from "../src/local-container-engine.js";
import {
	clearSetupRecord,
	trackFirstSetup,
} from "../src/local-container-setup.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

const projectName = "hobo-sample";
const mount = (source: string) => ({
	volumes: [{ type: "volume" as const, source, target: "/data" }],
});
const project: Parameters<typeof trackFirstSetup>[1] = {
	id: "sample",
	projectName,
	approval: { destination: { adoptedVolumes: ["adopted"] } },
	plan: {
		volumes: { data: {}, uploads: {}, adopted: {} },
		services: {
			db: mount("data"),
			files: mount("uploads"),
			old: mount("adopted"),
			web: {},
		},
	},
};

function setup(present: string[] = []) {
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-setup-"));
	roots.push(hoboHome);
	mkdirSync(join(hoboHome, "local-containers"));
	let volumes = present;
	return {
		up: (outcome?: Error) =>
			trackFirstSetup(
				hoboHome,
				project,
				async () => {
					volumes = ["data", "uploads", "adopted"];
					if (outcome) throw outcome;
					return "ready";
				},
				async () =>
					volumes.map((key) => ({
						name: `${projectName}_${key}`,
						driver: "local",
						project: projectName,
					})),
			).catch(String),
		remove: (...keys: string[]) => {
			volumes = volumes.filter((key) => !keys.includes(key));
		},
		recover: () => clearSetupRecord(hoboHome, "sample"),
	};
}

const unhealthy = (pending: string[], failed = true) =>
	new LocalContainerUnhealthyError(
		"Service web is unhealthy",
		new Set(pending),
		failed,
	);
const interrupted = new Error("interrupted");
const removal = (...keys: string[]) =>
	`\`docker volume rm ${keys.map((key) => `${projectName}_${key}`).join(" ")}\``;

it("explains a failed start after an interrupted first setup", async () => {
	const { up, remove } = setup();
	expect(await up(interrupted)).toBe("Error: interrupted");
	const failed = await up(unhealthy(["web"]));
	expect(failed).toMatch(
		/^Error: Service web is unhealthy\. An earlier first start .*Stored data was kept\. Only if the database never started /u,
	);
	expect(failed).toContain(removal("data", "uploads"));
	expect(await up(unhealthy(["db", "web"]))).toContain(removal("data"));
	expect(await up(unhealthy(["db"], false))).not.toContain("volume rm");
	expect(
		await up(new LocalContainerStartError("Volume data has an unknown owner")),
	).not.toContain("volume rm");

	remove("data", "uploads");
	expect(await up()).toBe("ready");
	expect(await up(unhealthy(["db", "web"]))).not.toContain("volume rm");
});

it.each([["web"], ["old"]])(
	"does not suspect new volumes whose services were healthy when %s failed",
	async (service) => {
		const { up } = setup();
		expect(await up(unhealthy([service]))).not.toContain("volume rm");
		expect(await up(unhealthy(["db", "web"]))).not.toContain("volume rm");
	},
);

it("suspects only the volume whose service failed in its first start", async () => {
	const { up } = setup();
	expect(await up(unhealthy(["db", "web"]))).not.toContain("volume rm");
	expect(await up(unhealthy(["web"]))).toContain(removal("data"));
});

it("tracks a volume that an installed app adds", async () => {
	const { up } = setup(["uploads", "adopted"]);
	await up(interrupted);
	expect(await up(unhealthy(["db", "files"]))).toContain(removal("data"));
});

it("forgets an unfinished setup once the app is ready", async () => {
	const { up, recover } = setup();
	await up(interrupted);
	await recover();
	expect(await up(unhealthy(["db"]))).not.toContain("volume rm");
});
