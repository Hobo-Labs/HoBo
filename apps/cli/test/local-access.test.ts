import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, it, type TestContext, vi } from "vitest";
import { isJsonString } from "../src/json.js";
import { type LocalAccessInput, openLocalAccess } from "../src/local-access.js";
import { credentialProofs } from "../src/local-container-credentials.js";
import {
	containerProjectIdentity,
	fingerprint,
} from "../src/local-container-plan.js";
import { resolveLocalContainerSecrets } from "../src/local-containers.js";
import type { OwnerStoreEntries } from "../src/owner-store-session.js";

const token = () => randomBytes(32).toString("hex");

async function fixture({ onTestFinished }: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-access-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const projectDir = join(root, "project");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await Promise.all([
		mkdir(projectDir),
		mkdir(approvals, { recursive: true, mode: 0o700 }),
	]);
	const { id } = containerProjectIdentity(projectDir);
	const approval = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: "f".repeat(64),
		images: { web: `sha256:${fingerprint("web")}` },
		assets: {},
		files: {},
		secrets: { TOKEN: "hex" },
		accessSecret: "TOKEN",
	});
	await writeFile(join(approvals, `${id}.json`), approval, { mode: 0o600 });
	const entry = `HOBO_${id.slice(0, 16).toUpperCase()}_TOKEN`;
	const values = new Map([[entry, token()]]);
	const world = {
		origin: "https://nod.example.test" as string | undefined,
		now: Date.now(),
	};
	const entries = {
		read: vi.fn(async (name: string) => values.get(name)),
		write: async (name: string, value: string) => {
			values.set(name, value);
		},
	};
	const reports: string[] = [];
	const open = (options: Partial<LocalAccessInput> = {}) => {
		const access = openLocalAccess({
			id,
			projectDir,
			hoboHome,
			tenant: "local",
			origin: async () => world.origin,
			ownerEntries: () => entries,
			report: (line) => reports.push(line),
			now: () => world.now,
			...options,
		});
		onTestFinished(() => access.close());
		return access;
	};
	const written = async () => {
		const found = await readdir(root, { recursive: true, withFileTypes: true });
		const files = found.filter((file) => file.isFile());
		const contents = await Promise.all(
			files.map((file) => readFile(join(file.parentPath, file.name), "utf8")),
		);
		return [...files.map(({ name }) => name), ...contents].join("\n");
	};
	const rotate = async () => {
		const resolved = await resolveLocalContainerSecrets(
			{
				projectDir,
				hoboHome,
				digest: `sha256:${createHash("sha256").update(approval).digest("hex")}`,
				rotateAccess: true,
				ownerEntries: entries,
			},
			async () => true,
		);
		await resolved.rotation?.save();
	};
	const home = join(approvals, `${id}.handoff`);
	return {
		entries,
		entry,
		home,
		open,
		projectDir,
		reports,
		rotate,
		values,
		world,
		written,
	};
}

async function offered(access: ReturnType<typeof openLocalAccess>) {
	const offer = await access.offer();
	if (isJsonString(offer)) throw new Error(offer);
	return offer;
}

it("reveals the current value once and writes it nowhere", async (context) => {
	const { entry, open, reports, values, world, written } =
		await fixture(context);
	const access = open();
	expect(await access.available()).toBe(true);
	const { handoffId, ...offer } = await offered(access);
	expect(offer).toEqual({
		status: "offered",
		origin: world.origin,
		validForMs: 120_000,
	});
	const value = values.get(entry);
	expect(await written()).toContain("ciphertext");
	expect(await written()).not.toContain(value);
	expect(await access.redeem(handoffId)).toEqual({
		status: "revealed",
		origin: world.origin,
		value,
	});
	expect(await access.redeem(handoffId)).toBe("handoff_spent");
	expect(await written()).not.toContain(value);
	expect(reports).toEqual([]);
});

it("reveals nothing after expiry, a newer offer, another origin or a restart", async (context) => {
	const { entries, open, world } = await fixture(context);
	const access = open();
	const late = await offered(access);
	world.now += 120_000;
	expect(await access.redeem(late.handoffId)).toBe("handoff_spent");

	const replaced = await offered(access);
	const moved = await offered(access);
	expect(await access.redeem(replaced.handoffId)).toBe("handoff_spent");
	world.origin = "https://elsewhere.example.test";
	expect(await access.redeem(moved.handoffId)).toBe("handoff_spent");
	world.origin = undefined;
	expect(await access.redeem(moved.handoffId)).toBe("application_closed");
	world.origin = moved.origin;
	expect(await open().redeem(moved.handoffId)).toBe("handoff_spent");
	expect(await access.redeem("../../action-key")).toBe("handoff_spent");
	await access.close();
	const reads = entries.read.mock.calls.length;
	expect(await access.redeem(moved.handoffId)).toBe("handoff_spent");
	expect(entries.read.mock.calls).toHaveLength(reads);
});

it("reveals one value to concurrent requests for the same handoff", async (context) => {
	const { open } = await fixture(context);
	const access = open();
	const { handoffId } = await offered(access);
	const replies = await Promise.all(
		Array.from({ length: 5 }, () => access.redeem(handoffId)),
	);
	expect(replies.filter((reply) => reply !== "handoff_spent")).toHaveLength(1);
});

it("hands over the new value after a rotation, even for an earlier offer", async (context) => {
	const { entry, open, rotate, values } = await fixture(context);
	const access = open();
	const first = await offered(access);
	const old = values.get(entry);
	await rotate();
	expect(values.get(entry)).not.toBe(old);
	expect(await access.redeem(first.handoffId)).toMatchObject({
		value: values.get(entry),
	});
	const second = await offered(access);
	expect(await access.redeem(second.handoffId)).toMatchObject({
		value: values.get(entry),
	});
});

it("signs in once per handoff and signs out when it ends", async (context) => {
	const { entries, entry, open, reports, values } = await fixture(context);
	const session = {
		establish: vi.fn(
			async () => ({ status: "established", store: "Infisical" }) as const,
		),
		entries: () => entries,
		close: vi.fn(async () => {}),
	};
	const access = open({ ownerEntries: undefined, openSession: () => session });
	const { handoffId } = await offered(access);
	expect(session.close).not.toHaveBeenCalled();
	await access.redeem(handoffId);
	expect(session.establish).toHaveBeenCalledTimes(1);
	expect(session.close).toHaveBeenCalledTimes(1);

	values.set(entry, "damaged");
	expect(await access.offer()).toBe("store_unavailable");
	expect(session.close).toHaveBeenCalledTimes(2);
	expect(reports.join()).toContain(entry);
	expect(reports.join()).not.toContain("damaged");
});

function storeSession(entries: OwnerStoreEntries) {
	const answered = Promise.withResolvers<void>();
	const session = {
		establish: vi.fn(async () => {
			await answered.promise;
			return { status: "established", store: "Infisical" } as const;
		}),
		entries: () => entries,
		close: vi.fn(async () => {}),
	};
	return { answer: answered.resolve, session };
}

it("ends the earlier handoff but keeps its unanswered sign-in when the owner asks again", async (context) => {
	const { entries, open, world } = await fixture(context);
	const [first, second] = [storeSession(entries), storeSession(entries)];
	const waiting = [first.session, second.session];
	const access = open({
		ownerEntries: undefined,
		openSession: () => {
			const next = waiting.shift();
			assert(next);
			return next;
		},
	});
	const overtaken = access.offer();
	await vi.waitFor(() => expect(first.session.establish).toHaveBeenCalled());
	const latest = offered(access);
	expect(await overtaken).toBe("handoff_spent");
	first.answer();
	const { handoffId } = await latest;
	expect(waiting).toHaveLength(1);
	expect(first.session.close).not.toHaveBeenCalled();

	const { origin } = world;
	world.origin = undefined;
	expect(await access.offer()).toBe("application_closed");
	world.origin = origin;
	expect(await access.redeem(handoffId)).toBe("handoff_spent");
	expect(first.session.close).toHaveBeenCalledTimes(1);

	const pending = access.offer();
	await vi.waitFor(() => expect(second.session.establish).toHaveBeenCalled());
	await access.close();
	expect(await pending).toBe("handoff_spent");
	expect(second.session.close).toHaveBeenCalledTimes(1);
	expect(await access.offer()).toBe("application_closed");
});

it("opens no sign-in for a request that was already replaced", async (context) => {
	const { entries, open } = await fixture(context);
	const { answer, session } = storeSession(entries);
	answer();
	const observed = Promise.withResolvers<string>();
	const access = open({
		ownerEntries: undefined,
		openSession: () => session,
		origin: () => observed.promise,
	});
	const early = access.offer();
	const latest = access.offer();
	observed.resolve("https://nod.example.test");
	expect(await early).toBe("handoff_spent");
	expect(await latest).toMatchObject({ status: "offered" });
	expect(session.establish).toHaveBeenCalledTimes(1);
});

it("signs out when the handoff cannot be saved", async (context) => {
	const { entries, home, open, reports } = await fixture(context);
	const { answer, session } = storeSession(entries);
	answer();
	await writeFile(home, "");
	const access = open({ ownerEntries: undefined, openSession: () => session });
	expect(await access.offer()).toBe("store_unavailable");
	expect(session.close).toHaveBeenCalledTimes(1);
	expect(reports).not.toEqual([]);
});

it("does not call a value missing when the store fails to answer", async (context) => {
	const { entries, entry, open, reports } = await fixture(context);
	const lookup = async (name: string) => {
		if (name === entry) throw new Error("The store timed out");
		return undefined;
	};
	const access = open({ ownerEntries: () => ({ ...entries, lookup }) });
	expect(await access.offer()).toBe("store_unavailable");
	expect(reports.join()).toContain("The store timed out");
	expect(reports.join()).not.toContain("--rotate-access");
});

it("withholds a value that the running services do not use yet", async (context) => {
	const { entry, open, projectDir, reports, values } = await fixture(context);
	const control = token();
	const leaseId = "lease";
	const running = { TOKEN: values.get(entry) ?? "" };
	const server = createServer((request, reply) => {
		const known = request.headers.authorization === `Bearer ${control}`;
		reply.statusCode = known ? 200 : 403;
		reply.end(
			JSON.stringify({
				leaseId,
				pid: process.pid,
				primaryUrl: receipt.primaryUrl,
				projectDir,
				credentials: credentialProofs(control, running),
			}),
		);
	}).listen(0, "127.0.0.1");
	context.onTestFinished(() => void server.close());
	await once(server, "listening");
	const address = server.address();
	assert(address && !isJsonString(address));
	const receipt = {
		schemaVersion: "hobo.local-deployment/v1",
		projectDir,
		leaseId,
		pid: process.pid,
		primaryUrl: "http://127.0.0.1:4312/",
		controlUrl: `http://127.0.0.1:${address.port}/lease/${leaseId}`,
	};
	await mkdir(join(projectDir, ".hobo"));
	await Promise.all([
		writeFile(
			join(projectDir, ".hobo", "local-deployment.json"),
			JSON.stringify(receipt),
		),
		writeFile(join(projectDir, ".hobo", "local-deployment.token"), control),
	]);
	const access = open();
	await offered(access);
	values.set(entry, token());
	expect(await access.offer()).toBe("store_unavailable");
	expect(reports.join()).toContain("run `hobo up` to apply the saved value");
	running.TOKEN = values.get(entry) ?? "";
	const { handoffId } = await offered(access);
	expect(await access.redeem(handoffId)).toMatchObject({
		value: running.TOKEN,
	});
	expect(reports).toHaveLength(1);
	server.close();
	server.closeAllConnections();
	await offered(access);
	expect(reports.at(-1)).toContain("could not confirm");
});
