import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";

import {
	connectionAuthorize,
	connectionCreate,
	connectionRevoke,
	connectionRotate,
} from "../src/connection-ops.js";
import { createManagementContext } from "../src/context.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Writer = "authorize" | "rotate" | "revoke";
type Model = { status: "active" | "revoked"; credentialRef: string };
type Real = {
	readonly hoboHome: string;
	readonly now: () => string;
};

function home(): Real {
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-connection-store-"));
	roots.push(hoboHome);
	let tick = 0;
	return {
		hoboHome,
		now: () => new Date(Date.UTC(2026, 11, 19, 0, 0, tick++)).toISOString(),
	};
}

function context(real: Real) {
	return createManagementContext({ hoboHome: real.hoboHome, now: real.now });
}

function journalPath(real: Real): string {
	return join(real.hoboHome, "connections", "events.jsonl");
}

function journalLines(real: Real): string[] {
	return readFileSync(journalPath(real), "utf8").split("\n").filter(Boolean);
}

function stored(real: Real) {
	const connection = context(real).loadConnectionService("local").get("work");
	if (!connection) throw new Error("the work connection was not stored");
	return connection;
}

function run(real: Real, writer: Writer) {
	const ctx = context(real);
	if (writer === "authorize")
		return connectionAuthorize(ctx, { idOrAlias: "work" });
	if (writer === "rotate") return connectionRotate(ctx, { idOrAlias: "work" });
	return connectionRevoke(ctx, { idOrAlias: "work" });
}

function settle(model: Model, writer: Writer, ok: boolean, real: Real): void {
	const accepted = writer === "revoke" || model.status !== "revoked";
	expect(ok).toBe(accepted);
	if (writer === "revoke") model.status = "revoked";
	else if (accepted) model.credentialRef = stored(real).credentialRef ?? "";
}

function assertStore(model: Model, real: Real): void {
	const connection = stored(real);
	expect(connection.status).toBe(model.status);
	expect(connection.credentialRef).toBe(model.credentialRef);
	const bySeq = new Map<number, string>();
	for (const line of journalLines(real)) {
		const seq = (JSON.parse(line) as { seq: number }).seq;
		expect(bySeq.get(seq) ?? line).toBe(line);
		bySeq.set(seq, line);
	}
}

class Command implements fc.Command<Model, Real> {
	constructor(readonly writer: Writer) {}
	check(): boolean {
		return true;
	}
	run(model: Model, real: Real): void {
		settle(model, this.writer, run(real, this.writer).ok, real);
		assertStore(model, real);
	}
	toString(): string {
		return this.writer;
	}
}

class Interleaved implements fc.Command<Model, Real> {
	constructor(
		readonly outer: Writer,
		readonly inner: Writer,
	) {}
	check(): boolean {
		return true;
	}
	run(model: Model, real: Real): void {
		let innerOk: boolean | undefined;
		let outerOk = true;
		try {
			context(real).updateConnections("local", (service) => {
				if (innerOk === undefined) innerOk = run(real, this.inner).ok;
				const actor = { kind: "user" as const, id: "user:local" };
				if (this.outer === "authorize")
					return service.authorize({ idOrAlias: "work", actor });
				if (this.outer === "rotate")
					return service.rotate({ idOrAlias: "work", actor });
				return service.revoke({ idOrAlias: "work", actor, reason: "outer" });
			});
		} catch {
			outerOk = false;
		}
		settle(model, this.inner, innerOk ?? false, real);
		settle(model, this.outer, outerOk, real);
		assertStore(model, real);
	}
	toString(): string {
		return `${this.inner} inside ${this.outer}`;
	}
}

class Redeliver implements fc.Command<Model, Real> {
	constructor(readonly pick: number) {}
	check(): boolean {
		return true;
	}
	run(model: Model, real: Real): void {
		const lines = journalLines(real);
		appendFileSync(
			journalPath(real),
			`${lines[this.pick % lines.length]}\n`,
			"utf8",
		);
		assertStore(model, real);
	}
	toString(): string {
		return `redeliver line ${this.pick}`;
	}
}

const writer = fc.constantFrom<Writer>("authorize", "rotate", "revoke");
const commands = [
	writer.map((each) => new Command(each)),
	fc
		.tuple(writer, writer)
		.map(([outer, inner]) => new Interleaved(outer, inner)),
	fc.nat().map((pick) => new Redeliver(pick)),
];

describe("connection store", () => {
	it("never loses a revoke to a concurrent write and never lets a stale line regress state", () => {
		fc.assert(
			fc.property(fc.commands(commands, { maxCommands: 20 }), (history) => {
				const real = home();
				const ctx = context(real);
				expect(
					connectionCreate(ctx, {
						provider: "github",
						alias: "work",
						stationId: "station:local",
					}).ok,
				).toBe(true);
				expect(connectionAuthorize(ctx, { idOrAlias: "work" }).ok).toBe(true);
				const model: Model = {
					status: "active",
					credentialRef: stored(real).credentialRef ?? "",
				};
				fc.modelRun(() => ({ model, real }), history);
			}),
			{ seed: 1212, numRuns: 150 },
		);
	});

	it("keeps the revoke when a rotation committed from an older read", () => {
		const real = home();
		const ctx = context(real);
		connectionCreate(ctx, {
			provider: "github",
			alias: "work",
			stationId: "station:local",
		});
		connectionAuthorize(ctx, { idOrAlias: "work" });
		const attempts: string[] = [];
		expect(() =>
			ctx.updateConnections("local", (service) => {
				attempts.push(service.get("work")?.status ?? "missing");
				if (attempts.length === 1)
					expect(connectionRevoke(ctx, { idOrAlias: "work" }).ok).toBe(true);
				return service.rotate({
					idOrAlias: "work",
					actor: { kind: "user", id: "user:local" },
				});
			}),
		).toThrow(/revoked/);
		expect(attempts).toEqual(["active", "revoked"]);
		expect(stored(real).status).toBe("revoked");
	});

	it("takes over a lock whose holder has exited", () => {
		const real = home();
		const dead = spawnSync(process.execPath, ["-e", ""]).pid;
		mkdirSync(join(real.hoboHome, "connections"), { recursive: true });
		writeFileSync(`${journalPath(real)}.lock`, String(dead));
		const created = connectionCreate(context(real), {
			provider: "github",
			alias: "work",
			stationId: "station:local",
		});
		expect(created.ok).toBe(true);
		expect(stored(real).status).toBe("pending");
	});

	it("refuses to write while a live writer holds the lock", () => {
		const real = home();
		mkdirSync(join(real.hoboHome, "connections"), { recursive: true });
		writeFileSync(`${journalPath(real)}.lock`, String(process.pid));
		const created = connectionCreate(context(real), {
			provider: "github",
			alias: "work",
			stationId: "station:local",
		});
		expect(created.ok).toBe(false);
		expect(created.code).toBe("connection-store-busy");
		rmSync(`${journalPath(real)}.lock`);
		expect(context(real).loadConnectionService("local").list()).toEqual([]);
	});
});
