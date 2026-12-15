import { nodBuildPlan, nodServerRequirements } from "@hobo/manifest-recipes";
import { verifyNodBoundary } from "./nod-boundary.js";
import type { NodInstallation } from "./nod-journal.js";
import { NodError, type NodRunner } from "./nod-local.js";

export const nodOrigin = "http://127.0.0.1:4310";
const core = [
	"postgres",
	"runtime",
	"workspace-network",
	"workspace",
	"browser",
	"server",
];
const volumes = [
	"postgres-data",
	"workspace-data",
	"server-data",
	"workspace-tools",
	"browser-data",
];
const badProject =
	"The observed Docker resources do not match this installation. Restore the original project, images and volumes before retrying.";

function lines(text: string) {
	return text ? text.split("\n") : [];
}

export async function observeNod(run: NodRunner, record: NodInstallation) {
	const { project, model } = record;
	const expected = model
		? [...core, "ingress", "inference", "model-api"]
		: core;
	const owned = `label=com.docker.compose.project=${project}`;
	const members = lines(
		await run("docker", [
			"ps",
			"--all",
			"--no-trunc",
			"--filter",
			owned,
			"--format",
			'{{.ID}} {{.Label "com.docker.compose.service"}}',
		]),
	);
	const disks = lines(
		await run("docker", [
			"volume",
			"ls",
			"--quiet",
			"--filter",
			`name=^${project}_`,
		]),
	);
	const expectedDisks = volumes.map((v) => `${project}_${v}`);
	for (const disk of disks) {
		if (
			!expectedDisks.includes(disk) ||
			(await run("docker", [
				"volume",
				"inspect",
				"--format",
				'{{index .Labels "com.docker.compose.project"}}_{{index .Labels "com.docker.compose.volume"}} {{.Driver}} {{if .Options}}custom{{else}}default{{end}}',
				disk,
			])) !== `${disk} local default`
		)
			throw new NodError(badProject);
	}
	if (
		disks.length !== volumes.length &&
		(record.phase === "ready" || record.phase === "stopped" || members.length)
	)
		throw new NodError(badProject);
	const services = new Map<string, string>();
	const unavailable = new Set(expected);
	let running = 0;
	for (const line of members) {
		const [id, name] = line.split(" ");
		if (
			!id ||
			!name ||
			!/^[a-f0-9]{64}$/u.test(id) ||
			!expected.includes(name) ||
			services.has(name)
		)
			throw new NodError(badProject);
		const format =
			'{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.Image}} {{.Config.Image}} {{index .Config.Labels "com.docker.compose.project"}}';
		const [status, health, image, ref, owner] = (
			await run("docker", [
				"inspect",
				"--type",
				"container",
				"--format",
				format,
				id,
			])
		).split(" ");
		const { services: inputs } = nodServerRequirements();
		const source = new Map([
			["server", record.server],
			["workspace", record.workspace],
			["workspace-network", record.firewall ?? record.workspace],
			["browser", record.browser],
			["inference", nodBuildPlan().model.id],
		]);
		const pinned =
			name === "postgres" ? inputs.postgres.image : inputs.runtime.image;
		if (
			owner !== project ||
			(source.has(name) ? image !== source.get(name) : ref !== pinned)
		)
			throw new NodError(badProject);
		services.set(name, id);
		if (status === "running") {
			running++;
			if (
				health === "healthy" ||
				(health === "none" && ["workspace", "runtime"].includes(name))
			)
				unavailable.delete(name);
		}
	}
	return {
		services,
		unavailable: [...unavailable],
		running,
		existing: disks.length > 0 || members.length > 0,
	};
}

export async function confirmNod(
	run: NodRunner,
	record: NodInstallation,
	dir: string,
) {
	const observed = await observeNod(run, record);
	if (observed.unavailable.length) return observed.unavailable;
	await verifyNodBoundary(run, record, observed.services, dir);
	const workspace = observed.services.get("workspace");
	const server = observed.services.get("server");
	const runtime = observed.services.get("runtime");
	if (!workspace || !server || !runtime) return ["workspace", "runtime"];
	try {
		const proxy = await run("docker", [
			"exec",
			runtime,
			"node",
			"-e",
			'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync("/app/docker-proxy.mjs")).digest("hex"))',
		]);
		if (proxy !== nodBuildPlan().files["deployment/self-host/docker-proxy.mjs"])
			return ["runtime"];
		await run("docker", ["exec", workspace, "test", "-w", "/workspace"]);
		await run("docker", [
			"exec",
			server,
			"node",
			"--input-type=module",
			"-e",
			`for (const name of process.argv.slice(1)) {
        const url = "http://runtime:2375/containers/" + encodeURIComponent(name) + "/json";
        const reply = await fetch(url, {signal: AbortSignal.timeout(5000), redirect: "error"});
        if (reply.status !== 200) process.exit(1);
        const {Name, State} = await reply.json();
        if (Name !== "/" + name || State?.Running !== true || State.Paused !== false || State.Restarting !== false) process.exit(1);
      }`,
			`nod-workspace-${record.project}`,
			`nod-browser-${record.project}`,
		]);
	} catch {
		return ["workspace", "browser", "runtime"];
	}
	try {
		const response = await fetch(`${nodOrigin}/api/session`, {
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		});
		await response.body?.cancel();
		return response.status === 401 ? [] : ["owner sign-in"];
	} catch {
		return ["owner sign-in"];
	}
}

export async function stopNod(run: NodRunner, record: NodInstallation) {
	const { services } = await observeNod(run, record);
	for (const name of [
		"ingress",
		"server",
		"browser",
		"workspace",
		"workspace-network",
		"runtime",
		"postgres",
		"model-api",
		"inference",
	]) {
		const id = services.get(name);
		if (id) await run("docker", ["stop", "--time", "45", id]);
	}
	if ((await observeNod(run, record)).running)
		throw new NodError("Nod is still running. Check Docker and retry stop.");
}
