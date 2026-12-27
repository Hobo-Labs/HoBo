import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSecretlessConnector,
	type SecretlessConnector,
	type SecretlessSessionFailure,
} from "../src/index.js";
import {
	dialEndpoint,
	listening,
	unusedPort,
} from "./support/secretless-servers.js";

const OPENED = Date.parse("2026-06-25T15:00:00.000Z");
const NOT_OPEN = { ok: false, reason: "lease-not-open" };
const holder = { tenantId: "t-acme", workloadId: "w-api" };

describe("secretless tcp leases", () => {
	let shout: Server;
	let targetRef: string;
	let connector: SecretlessConnector;
	let clock: number;
	let failures: SecretlessSessionFailure[];

	beforeEach(async () => {
		shout = createServer({ allowHalfOpen: true }, (socket) => {
			let said = "";
			socket.on("data", (chunk) => {
				said += chunk;
			});
			socket.on("end", () => socket.end(said.toUpperCase()));
		});
		targetRef = `tcp://127.0.0.1:${await listening(shout)}`;
		clock = OPENED;
		failures = [];
		connector = createSecretlessConnector({
			leaseTtlSeconds: 60,
			maxLeaseLifetimeSeconds: 150,
			now: () => new Date(clock).toISOString(),
			onSessionFailure: (failure) => failures.push(failure),
		});
	});

	afterEach(async () => {
		await connector.close();
		shout.close();
	});

	const openTcp = (target = targetRef) =>
		connector.openLease({ protocol: "tcp", targetRef: target, ...holder });

	it("relays a client's bytes to the target and back, and counts them", async () => {
		const lease = await openTcp();
		expect(lease.hasCredential).toBe(false);
		const client = await dialEndpoint(lease.localEndpoint);
		client.end("hello target");
		expect(await text(client)).toBe("HELLO TARGET");
		expect(await connector.mediate(lease.leaseId, holder)).toEqual({
			ok: true,
			protocol: "tcp",
			handshakeBytes: 0,
			bytesProxied: 24,
		});
	});

	it("reports an unreachable target instead of a success", async () => {
		const port = await unusedPort();
		const lease = await openTcp(`tcp://127.0.0.1:${port}`);
		const unreachable = {
			reason: "target-unreachable",
			detail: `cannot reach 127.0.0.1:${port} (ECONNREFUSED)`,
		};
		expect(await connector.mediate(lease.leaseId, holder)).toEqual({
			ok: false,
			...unreachable,
		});
		const client = await dialEndpoint(lease.localEndpoint);
		client.resume();
		await once(client, "end");
		expect(failures).toEqual([
			{ leaseId: lease.leaseId, protocol: "tcp", ...unreachable },
		]);
	});

	it("mediates, renews and closes only for the holder it was opened for", async () => {
		const lease = await openTcp();
		for (const other of [
			{},
			{ tenantId: "t-other", workloadId: "w-api" },
			{ tenantId: "t-acme", workloadId: "w-other" },
			{ tenantId: "t-acme" },
		]) {
			expect(await connector.mediate(lease.leaseId, other)).toMatchObject(
				NOT_OPEN,
			);
			expect(connector.renewLease(lease.leaseId, other)).toBeNull();
			expect(await connector.closeLease(lease.leaseId, other)).toBe(false);
		}
		expect((await connector.mediate(lease.leaseId, holder)).ok).toBe(true);
		expect(connector.renewLease(lease.leaseId, holder)?.leaseId).toBe(
			lease.leaseId,
		);
	});

	it("stops the listener and the open connections when the lease closes", async () => {
		const lease = await openTcp();
		const client = await dialEndpoint(lease.localEndpoint);
		client.on("error", () => undefined);
		const dropped = new Promise((resolve) => client.once("close", resolve));
		client.resume().write("unfinished");
		expect(await connector.closeLease(lease.leaseId, holder)).toBe(true);
		await dropped;
		await expect(dialEndpoint(lease.localEndpoint)).rejects.toThrow(
			"ECONNREFUSED",
		);
		expect(await connector.mediate(lease.leaseId, holder)).toMatchObject(
			NOT_OPEN,
		);
		expect(connector.getLease(lease.leaseId)).toBeUndefined();
	});

	it("stops the listener by itself when the lease expires", async () => {
		const shortLived = createSecretlessConnector({ leaseTtlSeconds: 0.05 });
		vi.useFakeTimers({
			now: OPENED,
			toFake: ["Date", "setTimeout", "clearTimeout"],
		});
		try {
			const lease = await shortLived.openLease({ protocol: "tcp", targetRef });
			await vi.advanceTimersByTimeAsync(50);
			await expect(dialEndpoint(lease.localEndpoint)).rejects.toThrow(
				"ECONNREFUSED",
			);
			expect(shortLived.listLeases()).toEqual([]);
		} finally {
			vi.useRealTimers();
			await shortLived.close();
		}
	});

	it("refuses an expired lease before its timer runs", async () => {
		const lease = await openTcp();
		clock += 60_000;
		expect(await connector.mediate(lease.leaseId, holder)).toMatchObject(
			NOT_OPEN,
		);
		expect(connector.getLease(lease.leaseId)).toBeUndefined();
	});

	it("never renews a lease past its maximum lifetime", async () => {
		const lease = await openTcp();
		const expiries: string[] = [];
		for (let step = 1; step <= 4; step++) {
			clock = OPENED + step * 50_000;
			const renewed = connector.renewLease(lease.leaseId, holder);
			expiries.push(renewed?.expiresAt ?? "refused");
		}
		expect(expiries).toEqual([
			"2026-06-25T15:01:50.000Z",
			"2026-06-25T15:02:30.000Z",
			"refused",
			"refused",
		]);
	});

	it("keeps isolation tiers, names and tenant filters on its leases", async () => {
		const named = await connector.openLease({
			protocol: "tcp",
			targetRef,
			tenantId: "t-acme",
			namedHost: "cache.acme.local.hobo.localhost",
		});
		await connector.openLease({ protocol: "tcp", targetRef, tenantId: "t-b" });
		expect(named.isolation).toBe("per-tenant");
		expect(named.localEndpoint).toMatch(
			/^cache\.acme\.local\.hobo\.localhost:\d+$/u,
		);
		expect(connector.listLeases({ tenantId: "t-acme" })).toEqual([named]);
	});

	it("opens nothing after the connector closes", async () => {
		const opening = openTcp();
		await connector.close();
		await expect(opening).rejects.toThrow("the secretless connector is closed");
		await expect(openTcp()).rejects.toThrow(
			"the secretless connector is closed",
		);
	});
});
