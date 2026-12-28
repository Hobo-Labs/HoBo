import type { OpenedSecretStore } from "@hobo/ci-cli";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { expect, it, vi } from "vitest";
import { createRelaySetupStore } from "../src/owner-relay-store.js";

import { ownerApp } from "./fixtures/owner-app.js";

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

const hook = "HOBO_CI_WEBHOOK_SECRET";
const proposed = new Map([[hook, ownerApp[hook]]]);
const previous = new Map([[hook, "stale"]]);

it.each([
	hook,
	"HOBO_CI_GITHUB_APP_PRIVATE_KEY",
	"HOBO_CI_GITHUB_APP_CLIENT_SECRET",
] as const)(
	"replaces only the explicitly matched %s under lock and reconciles replay",
	async (name) => {
		const { port, session, abort, locked } = fixture();
		await port.put(name, "stale");
		const put = port.put.bind(port);
		const replace = vi
			.spyOn(port, "put")
			.mockImplementation(async (entry, value) => {
				expect(locked()).toBe(true);
				return put(entry, value);
			});
		const batch = new Map([[name, ownerApp[name]]]);
		const expected = new Map([[name, "stale"]]);
		await expect(session.deposit(batch, abort.signal)).rejects.toThrow();
		await session.deposit(batch, abort.signal, expected);
		await session.deposit(batch, abort.signal, expected);
		expect(replace).toHaveBeenCalledOnce();
		expect(await session.read(name)).toBe(ownerApp[name]);
	},
);
it("rejects missing, changed, out-of-scope and malformed rotations before writing", async () => {
	const { port, session, abort } = fixture();
	const mixed = new Map([...proposed, [key, "123"] as const]);
	await expect(
		session.deposit(mixed, abort.signal, previous),
	).rejects.toThrow();
	await port.put(hook, "changed");
	await expect(
		session.deposit(mixed, abort.signal, previous),
	).rejects.toThrow();
	await expect(
		session.deposit(mixed, abort.signal, new Map([[key, "old"]])),
	).rejects.toThrow();
	await expect(
		session.deposit(
			new Map([[hook, "short"]]),
			abort.signal,
			new Map([[hook, "changed"]]),
		),
	).rejects.toThrow();
	expect(await session.read(key)).toBeUndefined();
	expect(await session.read(hook)).toBe("changed");
});
it("detects replacement of a stale revision even when the old value was restored", async () => {
	const { port, session, abort } = fixture();
	await port.put(hook, "stale");
	const access = port.access.bind(port);
	vi.spyOn(port, "access").mockImplementationOnce(async (name) => {
		const observed = await access(name);
		await port.put(name, "stale");
		return observed;
	});
	await expect(
		session.deposit(proposed, abort.signal, previous),
	).rejects.toThrow();
	expect(await session.read(hook)).toBe("stale");
});
it("checks the owner signal after comparing the last observed revision", async () => {
	const { port, session, abort } = fixture();
	await port.put(hook, "stale");
	const access = port.access.bind(port);
	vi.spyOn(port, "access")
		.mockImplementationOnce(access)
		.mockImplementationOnce(async (name) => {
			abort.abort();
			return access(name);
		});
	await expect(
		session.deposit(proposed, abort.signal, previous),
	).rejects.toThrow();
	expect(await session.read(hook)).toBe("stale");
});
it("rejects a conflicting revision on readback even if its value matches", async () => {
	const { port, session, abort } = fixture();
	await port.put(hook, "stale");
	const put = port.put.bind(port);
	vi.spyOn(port, "put").mockImplementationOnce(async (name, value) => {
		const written = await put(name, value);
		await put(name, value);
		return written;
	});
	await expect(
		session.deposit(proposed, abort.signal, previous),
	).rejects.toThrow();
});
it("names an entry that is not HoBo's before it writes any other", async () => {
	const { port, session, abort } = fixture();
	await port.put(hook, "stale");
	port.proveWritable = async (names) => {
		throw new BitwardenError(
			"update secret",
			"ownership-unproven",
			`${names.join(", ")} lacks HoBo's mark`,
		);
	};
	await expect(
		session.deposit(
			new Map([[key, "123"], ...proposed]),
			abort.signal,
			previous,
		),
	).rejects.toThrow(`${hook} lacks HoBo's mark`);
	expect(port.names()).toEqual([hook]);
	expect(await session.read(hook)).toBe("stale");
});

it("recovers a dropped Bitwarden readback without repeating the approved creation", async () => {
	const { port, session, abort } = fixture();
	const access = port.access.bind(port);
	const writes = vi.spyOn(port, "createOnly");
	const reads = vi
		.spyOn(port, "access")
		.mockImplementationOnce(access)
		.mockRejectedValueOnce(
			new TypeError("fetch failed", {
				cause: Object.assign(new Error(), { code: "ECONNRESET" }),
			}),
		);
	await session.deposit(new Map([[key, "123"]]), abort.signal);
	expect(writes).toHaveBeenCalledTimes(1);
	expect(reads).toHaveBeenCalledTimes(4);
	expect(await session.read(key)).toBe("123");
});

it("fences transient reads on cancellation and selection changes", async () => {
	for (const mode of ["cancel", "replace", "exhaust", "other"]) {
		const { port, session, abort, revoke } = fixture();
		const reads = vi.spyOn(port, "access").mockImplementation(async () => {
			if (mode === "cancel") abort.abort();
			if (mode === "replace") revoke();
			throw Object.assign(new Error("private"), {
				code: mode === "other" ? "EACCES" : "ETIMEDOUT",
			});
		});
		await expect(session.read(key, abort.signal)).rejects.toThrow(
			/^The relay store could not be verified\.$/,
		);
		expect(reads).toHaveBeenCalledTimes(mode === "exhaust" ? 3 : 1);
	}
});

it("bounds the combined number of missing and transient reads after create", async () => {
	const { port, session, abort } = fixture();
	const load = port.access.bind(port);
	const reads = vi
		.spyOn(port, "access")
		.mockImplementationOnce(load)
		.mockImplementationOnce(() => load("not-visible"))
		.mockRejectedValueOnce(
			Object.assign(Error("private"), { code: "ETIMEDOUT" }),
		)
		.mockImplementationOnce(() => load("not-visible"));
	const create = vi.spyOn(port, "createOnly");
	await expect(
		session.deposit(new Map([[key, "123"]]), abort.signal),
	).rejects.toMatchObject({ code: "HOBO_OWNER_STORE_RECEIPT_MISSING" });
	expect(create).toHaveBeenCalledOnce();
	expect(reads).toHaveBeenCalledTimes(4);
});

it("refuses a changed revision at the final batch check without losing confirmed receipts", async () => {
	const { port, session, abort } = fixture();
	const read = port.access.bind(port);
	vi.spyOn(port, "access")
		.mockImplementationOnce(read)
		.mockImplementationOnce(read)
		.mockImplementationOnce(async (name) => {
			await port.put(name, "123");
			return read(name);
		});
	const create = vi.spyOn(port, "createOnly");
	const batch = new Map([[key, "123"]]);
	await expect(session.deposit(batch, abort.signal)).rejects.toThrow(
		"The relay store could not be verified.",
	);
	await session.deposit(batch, abort.signal);
	expect(create).toHaveBeenCalledOnce();
});

it("keeps confirmed batch entries when a later create loses a race", async () => {
	const { port, session, abort } = fixture();
	const create = port.createOnly?.bind(port);
	if (!create) throw Error();
	const writes = vi
		.spyOn(port, "createOnly")
		.mockImplementationOnce(create)
		.mockImplementationOnce(async (name) => {
			await port.put(name, "other-client");
			return { created: false };
		});
	const batch = new Map([
		[key, "123"],
		[other, "client"],
	]);
	await expect(session.deposit(batch, abort.signal)).rejects.toThrow(
		"The relay store could not be verified.",
	);
	expect(await session.read(key)).toBe("123");
	expect(await session.read(other)).toBe("other-client");
	expect(writes).toHaveBeenCalledTimes(2);
});
