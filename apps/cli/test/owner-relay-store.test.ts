import type { OpenedSecretStore } from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { expect, it, vi } from "vitest";
import { createRelaySetupStore } from "../src/owner-relay-store.js";

const key = "HOBO_CI_GITHUB_APP_ID";
const other = "HOBO_CI_GITHUB_APP_CLIENT_ID";
function fixture() {
	const port = createMemorySecretsPort();
	let locked = false;
	let current = true;
	const store: OpenedSecretStore = {
		id: "bitwarden",
		port,
		reference: (name) => `owner://${name}`,
		async withWriteLock(operation) {
			locked = true;
			try {
				return await operation();
			} finally {
				locked = false;
			}
		},
	};
	const session = createRelaySetupStore(store, () => {
		if (!current) throw Error("changed");
	});
	const abort = new AbortController();
	return {
		port,
		session,
		abort,
		revoke: () => {
			current = false;
		},
		locked: () => locked,
	};
}

it("distinguishes an absent entry from an unreadable one and rejects out-of-scope keys", async () => {
	const { port, session } = fixture();
	expect(await session.read(key)).toBeUndefined();
	await expect(session.read("VERCEL_TOKEN")).rejects.toThrow();
	vi.spyOn(port, "access").mockResolvedValue({
		status: "denied",
		code: "forbidden",
		reason: "private",
	});
	await expect(session.read(key)).rejects.toThrow(
		/^The relay store could not be verified\.$/,
	);
});
it("guards create-only writes, verifies exact values and preserves other owners' changes", async () => {
	const { port, session, abort, locked } = fixture();
	const create = port.createOnly?.bind(port);
	if (!create) throw Error();
	const writes = vi
		.spyOn(port, "createOnly")
		.mockImplementation(async (name, value) => {
			expect(locked()).toBe(true);
			return create(name, value);
		});
	const batch = new Map([
		[key, "123"],
		[other, "client"],
	]);
	await session.deposit(batch, abort.signal);
	await session.deposit(batch, abort.signal);
	expect(writes).toHaveBeenCalledTimes(2);
	expect(await session.read(key)).toBe("123");
	await port.put(other, "replacement");
	await expect(session.deposit(batch, abort.signal)).rejects.toThrow();
	expect(await session.read(other)).toBe("replacement");
});
it("stops after mismatched readback and holds the next entry for recovery", async () => {
	const { port, session, abort } = fixture();
	vi.spyOn(port, "createOnly").mockImplementation(async (name) => ({
		created: true,
		...(await port.put(name, "unexpected")),
	}));
	await expect(
		session.deposit(
			new Map([
				[key, "123"],
				[other, "client"],
			]),
			abort.signal,
		),
	).rejects.toThrow();
	expect(await session.read(other)).toBeUndefined();
});
it("rejects stale reads and cancellation before a write", async () => {
	const { port, session, abort, revoke } = fixture();
	abort.abort();
	await expect(
		session.deposit(new Map([[key, "123"]]), abort.signal),
	).rejects.toThrow();
	expect(port.names()).toEqual([]);
	vi.spyOn(port, "access").mockImplementation(async () => {
		revoke();
		return {
			status: "ok",
			material: "gone",
			versionId: "v1",
			valueRef: "owner://one",
			source: "static-escape",
		};
	});
	await expect(session.read(key)).rejects.toThrow();
});
