import { execFile } from "node:child_process";
import { once } from "node:events";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, assert, beforeAll, expect, it, vi } from "vitest";
import {
	readLocalDeployment,
	startLocalDeployment,
	stopLocalDeploymentLease,
} from "../src/local-deployment.js";
import { localContainerProject } from "./support/local-container-project.js";

const exec = promisify(execFile);
const docker = async (...args: string[]) =>
	(await exec("docker", args)).stdout.trim();

const server = `import { createCipheriv, createDecipheriv } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const { ACCESS, PORT, VAULT } = process.env;
if (process.argv.includes("--check")) {
	const answer = await fetch("http://127.0.0.1:" + PORT);
	process.exit(answer.ok ? 0 : 1);
}
const key = Buffer.from(VAULT, "base64");
const iv = Buffer.alloc(16);
if (!existsSync("/data/note")) {
	const seal = createCipheriv("aes-256-gcm", key, iv);
	const body = Buffer.concat([seal.update("first note"), seal.final()]);
	writeFileSync("/data/note", Buffer.concat([seal.getAuthTag(), body]));
}
createServer((request, response) => {
	if (request.url === "/") return response.end("sign in");
	if (request.headers.authorization !== "Bearer " + ACCESS)
		return response.writeHead(401).end();
	const sealed = readFileSync("/data/note");
	const open = createDecipheriv("aes-256-gcm", key, iv);
	open.setAuthTag(sealed.subarray(0, 16));
	response.end(Buffer.concat([open.update(sealed.subarray(16)), open.final()]));
}).listen(Number(PORT), "0.0.0.0");
`;

let image = "";
let layer = "";

beforeAll(async () => {
	layer = await mkdtemp(join(tmpdir(), "hobo-live-image-"));
	const root = join(layer, "root");
	await mkdir(join(root, "data"), { recursive: true });
	await writeFile(join(root, "server.mjs"), server);
	await copyFile(process.execPath, join(root, "node"));
	const { stdout } = await exec("ldd", [process.execPath]);
	for (const [path] of stdout.matchAll(/\/[^\s)]+/gu)) {
		await mkdir(join(root, dirname(path)), { recursive: true });
		await copyFile(path, join(root, path));
	}
	const archive = join(layer, "root.tar");
	await exec("tar", ["-C", root, "-cf", archive, "."]);
	image = await docker("import", archive);
}, 120_000);

afterAll(async () => {
	if (image) await docker("image", "rm", "--force", image);
	await rm(layer, { recursive: true, force: true });
});

async function freePort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert(address instanceof Object);
	probe.close();
	await once(probe, "close");
	return address.port;
}

it("applies a replaced access credential to real containers and keeps their sealed data readable", async () => {
	const port = await freePort();
	const start = vi.fn(startLocalDeployment);
	const app = await localContainerProject({ image, port, start });
	const read = async (access: string | undefined) => {
		const answer = await fetch(`http://127.0.0.1:${port}/note`, {
			headers: { authorization: `Bearer ${access}` },
		});
		return answer.ok ? answer.text() : answer.status;
	};
	const access = () => app.values.get(app.accessEntry);
	try {
		const occupied = createServer().listen(port, "127.0.0.1");
		await once(occupied, "listening");
		await expect(app.up()).resolves.toMatchObject({
			code: "HOBO_LOCAL_DESTINATION_BLOCKED",
		});
		expect(app.values.size).toBe(0);
		occupied.close();
		await once(occupied, "close");
		start.mockImplementationOnce(async (...args) => {
			occupied.listen(port, "127.0.0.1");
			await once(occupied, "listening");
			try {
				return await startLocalDeployment(...args);
			} finally {
				occupied.close();
				await once(occupied, "close");
			}
		});
		await expect(app.up()).resolves.toMatchObject({ code: "HOBO_UP_FAILED" });
		const initial = new Map(app.values);
		expect(initial.size).toBe(2);
		const first = await app.up("--anonymous");
		expect(first).toMatchObject({ ok: true, data: { reused: false } });
		expect(app.values).toEqual(initial);
		await expect(read(access())).resolves.toBe("first note");
		await expect(app.up()).resolves.toMatchObject({ data: { reused: true } });

		const before = access();
		const lease = await readLocalDeployment(app.projectDir);
		await expect(app.up("--rotate-access")).resolves.toMatchObject({
			ok: true,
			data: { reused: false, rotatedEntry: app.accessEntry },
		});
		expect(access()).not.toBe(before);
		expect(app.values.get(app.vaultEntry)).toBe(initial.get(app.vaultEntry));
		await expect(read(before)).resolves.toBe(401);
		await expect(read(access())).resolves.toBe("first note");
		await expect(app.up()).resolves.toMatchObject({ data: { reused: true } });

		const running = await readLocalDeployment(app.projectDir);
		if (!running || !lease) throw new Error("Missing local deployment receipt");
		expect(running.leaseId).not.toBe(lease.leaseId);
		expect(running.expiresAt).toBe(lease.expiresAt);
		const vault = app.values.get(app.vaultEntry) ?? "";
		app.values.set(app.vaultEntry, Buffer.alloc(32, 7).toString("base64"));
		await expect(app.up()).resolves.toMatchObject({
			message: expect.stringContaining("left running"),
		});
		await expect(read(access())).resolves.toBe("first note");
		app.values.set(app.vaultEntry, vault);

		for (const name of ["cmdline", "environ"]) {
			const text = await readFile(`/proc/${running.pid}/${name}`, "utf8");
			for (const value of app.issued) expect(text).not.toContain(value);
		}
		for (const path of [
			join(app.projectDir, ".hobo/local-deployment.json"),
			join(app.projectDir, ".hobo/local-deployment.token"),
			join(app.hoboHome, "local-containers"),
		])
			expect((await stat(path)).mode & 0o077, path).toBe(0);

		await writeFile(join(app.projectDir, "notes.txt"), "edited");
		await expect(app.up("--rotate-access")).resolves.toMatchObject({
			ok: true,
			data: { expiresAt: lease.expiresAt },
		});
		await expect(read(access())).resolves.toBe("first note");

		const edited = await readLocalDeployment(app.projectDir);
		if (!edited) throw new Error("Missing local deployment receipt");
		expect(edited.contentFingerprint).not.toBe(running.contentFingerprint);
		process.kill(edited.pid, "SIGKILL");
		await vi.waitFor(() =>
			expect(() => process.kill(edited.pid, 0)).toThrow("ESRCH"),
		);
		const orphaned = access();
		await expect(app.up("--rotate-access")).resolves.toMatchObject({
			message: expect.stringContaining("HoBo changed nothing"),
		});
		expect(access()).toBe(orphaned);
		await expect(read(orphaned)).resolves.toBe("first note");
		await stopLocalDeploymentLease(app.projectDir, edited.leaseId);
		await expect(app.up("--rotate-access")).resolves.toMatchObject({
			ok: true,
		});
		await expect(read(orphaned)).resolves.toBe(401);
		await expect(read(access())).resolves.toBe("first note");
		await expect(app.exposures()).resolves.toEqual([]);
	} finally {
		const receipt = await readLocalDeployment(app.projectDir);
		if (receipt)
			await stopLocalDeploymentLease(app.projectDir, receipt.leaseId);
		const filter = `label=com.docker.compose.project=${app.projectName}`;
		const volumes = await docker("volume", "ls", "--quiet", "--filter", filter);
		if (volumes) await docker("volume", "rm", ...volumes.split("\n"));
		await app.remove();
	}
}, 300_000);

it("replaces an access credential during a trial without moving its end", async () => {
	const port = await freePort();
	const app = await localContainerProject({ image, port, trialSeconds: 60 });
	vi.stubEnv("HOBO_HOME", app.hoboHome);
	const read = async (access: string | undefined) => {
		const answer = await fetch(`http://127.0.0.1:${port}/note`, {
			headers: { authorization: `Bearer ${access}` },
		});
		return answer.ok ? answer.text() : answer.status;
	};
	const access = () => app.values.get(app.accessEntry);
	const left = async () =>
		(
			await Promise.all(
				[
					["ps", "--all"],
					["network", "ls"],
					["volume", "ls"],
				].map((list) =>
					docker(
						...list,
						"--quiet",
						"--filter",
						`label=com.docker.compose.project=${app.projectName}`,
					),
				),
			)
		)
			.join("\n")
			.split("\n")
			.filter(Boolean).length;
	try {
		const first = await app.up();
		expect(first).toMatchObject({
			ok: true,
			data: { trial: { endsAt: expect.any(String) } },
		});
		const { trial } = first.data as { trial: { endsAt: string } };
		const before = access();
		await expect(read(before)).resolves.toBe("first note");
		await expect(app.up("--rotate-access")).resolves.toMatchObject({
			ok: true,
			data: { rotatedEntry: app.accessEntry, trial },
		});
		const replaced = access();
		expect(replaced).not.toBe(before);
		await expect(read(before)).resolves.toBe(401);
		await expect(read(replaced)).resolves.toBe("first note");
		expect(Date.now()).toBeLessThan(Date.parse(trial.endsAt));
		await vi.waitFor(async () => expect(await left()).toBe(0), {
			timeout: Date.parse(trial.endsAt) - Date.now() + 40_000,
			interval: 1_000,
		});
		expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(trial.endsAt));
		await expect(read(replaced)).rejects.toThrow();
		await expect(app.up("--rotate-access")).resolves.toMatchObject({
			code: "CLAIM_EXPIRED",
		});
		expect(access()).toBe(replaced);
	} finally {
		vi.unstubAllEnvs();
		const receipt = await readLocalDeployment(app.projectDir);
		if (receipt)
			await stopLocalDeploymentLease(app.projectDir, receipt.leaseId);
		const filter = `label=com.docker.compose.project=${app.projectName}`;
		const volumes = await docker("volume", "ls", "--quiet", "--filter", filter);
		if (volumes) await docker("volume", "rm", ...volumes.split("\n"));
		await app.remove();
	}
}, 300_000);
