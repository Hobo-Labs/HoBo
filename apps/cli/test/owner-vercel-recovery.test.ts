import { VercelDeviceError } from "@hobo/cd";
import {
	type OpenedSecretStore,
	OwnerStoreOperationUncertainError,
	VERCEL_DEPLOY_ENTRIES,
} from "@hobo/ci-cli";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { expect, it, vi } from "vitest";
import { OwnerDeviceFailure } from "../src/owner-device-failure.js";
import { createVercelSetupStore } from "../src/owner-relay-store.js";
import { recoverOwnerVercel } from "../src/owner-vercel-recovery.js";

const key = VERCEL_DEPLOY_ENTRIES.token;
const binding = {
	kind: "bitwarden-oidc",
	environment: "production",
	endpoint: "https://owner.example.test",
	vercelProjectName: "relay",
	vercelProjectId: "prj_fixture",
	vercelTeamId: "team_fixture",
	vercelTeamSlug: "fixture",
} as const;

function fixture() {
	const port = createMemorySecretsPort();
	const opened: OpenedSecretStore = {
		id: "bitwarden",
		port,
		reference: (name) => `owner://${name}`,
		async withWriteLock(operation) {
			return operation();
		},
	};
	const store = createVercelSetupStore(opened, () => {});
	const request = vi.fn(async () => ({ action: "accept", content: {} }));
	const control = new AbortController();
	const api = {
		start: vi.fn(async () => ({
			code: "AAAA-BBBB",
			link: "https://vercel.com/oauth/device",
			deviceCode: "private-code",
			clientId: "fixture",
			intervalSeconds: 5,
			expiresInSeconds: 600,
		})),
		poll: vi.fn(async () => ({ token: "fixture-current" })),
		team: vi.fn(async () => "team_fixture"),
		projectAccess: vi.fn(async (token: string) => token === "fixture-current"),
		now: () => 0,
	};
	const run = () =>
		recoverOwnerVercel(
			{ binding, store },
			binding.vercelProjectName,
			request,
			control.signal,
			async () => {},
			api,
		);
	return { port, store, api, request, run, control };
}

it("keeps a verified credential without a prompt or write", async () => {
	const { port, api, request, run } = fixture();
	await port.put(key, "fixture-current");
	const put = vi.spyOn(port, "put");
	await run();
	expect(put).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
	expect(api.start).not.toHaveBeenCalled();
});

it("rechecks refused access from the connected store without another grant or save", async () => {
	const { port, api, request, run, store } = fixture();
	await port.put(key, "fixture-current");
	const save = vi.spyOn(store, "deposit");
	api.projectAccess.mockResolvedValueOnce(false);
	request.mockResolvedValueOnce({
		action: "accept",
		content: { ownerAccessMethod: "recheck" },
	});
	await run();
	expect(request).toHaveBeenCalledOnce();
	expect(JSON.stringify(request.mock.calls)).toContain(
		'"alternative":"recheck"',
	);
	expect(api.projectAccess).toHaveBeenCalledTimes(2);
	expect(api.start).not.toHaveBeenCalled();
	expect(save).not.toHaveBeenCalled();
});

it.each(["team", "project"])(
	"retains the approval across a temporary %s lookup failure",
	async (phase) => {
		const { api, request, run, store } = fixture();
		const save = vi.spyOn(store, "deposit");
		const writable = vi.spyOn(store, "checkWritable");
		if (phase === "team")
			api.team.mockRejectedValueOnce(
				new VercelDeviceError("HOBO_CD_VERCEL_DEVICE_FAILED", "private-team"),
			);
		else
			api.projectAccess.mockRejectedValueOnce(
				new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED"),
			);
		const accept = { action: "accept", content: {} };
		request
			.mockResolvedValueOnce(accept)
			.mockResolvedValueOnce(accept)
			.mockImplementationOnce(async () => {
				expect(save).not.toHaveBeenCalled();
				expect(api.poll).toHaveBeenCalledOnce();
				return accept;
			})
			.mockResolvedValueOnce(accept)
			.mockResolvedValue({ action: "cancel", content: {} });
		await run();
		expect(api.start).toHaveBeenCalledOnce();
		expect(api.poll).toHaveBeenCalledOnce();
		expect(api.team).toHaveBeenCalledTimes(2);
		expect(writable).toHaveBeenCalledTimes(2);
		expect(save).toHaveBeenCalledOnce();
		expect(await store.read(key)).toBe("fixture-current");
		expect(JSON.stringify(request.mock.calls[2])).toContain(
			"Check Vercel access",
		);
		expect(JSON.stringify(request.mock.calls)).not.toMatch(
			/private-team|fixture-current|private-code/,
		);
	},
);

it("returns to access options after repeated team failures without replacing the grant", async () => {
	const { api, request, run, store } = fixture();
	const save = vi.spyOn(store, "deposit");
	api.team.mockRejectedValue(
		new VercelDeviceError("HOBO_CD_VERCEL_DEVICE_FAILED", "private-team"),
	);
	const accept = { action: "accept", content: {} };
	request
		.mockResolvedValueOnce(accept)
		.mockResolvedValueOnce(accept)
		.mockResolvedValueOnce(accept)
		.mockResolvedValueOnce({
			action: "accept",
			content: { ownerAccessMethod: "options" },
		})
		.mockResolvedValue({ action: "cancel", content: {} });
	await expect(run()).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(JSON.stringify(request.mock.calls[3])).toContain(
		'"alternative":"options"',
	);
	expect(JSON.stringify(request.mock.calls[4])).toContain(
		"Start device approval",
	);
	expect(api.team).toHaveBeenCalledTimes(2);
	expect(api.start).toHaveBeenCalledOnce();
	expect(save).not.toHaveBeenCalled();
});

it.each(["cancel", "changed", "receipt", "denied", "scope"])(
	"keeps an unverified approval out of Bitwarden on %s",
	async (mode) => {
		const { api, request, run, store, port } = fixture();
		const save = vi.spyOn(store, "deposit");
		api.projectAccess.mockRejectedValueOnce(
			new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED"),
		);
		const accept = { action: "accept", content: {} };
		const cancel = { action: "cancel", content: {} };
		request
			.mockResolvedValueOnce(accept)
			.mockResolvedValueOnce(accept)
			.mockImplementationOnce(async () => {
				if (mode === "cancel") return cancel;
				if (mode === "changed") await port.put(key, "fixture-concurrent");
				if (mode === "receipt")
					vi.spyOn(store, "read").mockRejectedValueOnce(
						new OwnerStoreOperationUncertainError(),
					);
				if (mode === "denied") api.projectAccess.mockResolvedValueOnce(false);
				if (mode === "scope")
					api.projectAccess.mockRejectedValueOnce(
						new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED"),
					);
				return accept;
			})
			.mockResolvedValue(cancel);
		await expect(run()).rejects.toMatchObject({
			code:
				mode === "receipt"
					? "HOBO_OWNER_STORE_RECEIPT_MISSING"
					: mode === "scope"
						? "HOBO_OWNER_SCOPE_REFUSED"
						: "HOBO_OWNER_CANCELLED",
		});
		expect(api.start).toHaveBeenCalledOnce();
		expect(save).not.toHaveBeenCalled();
	},
);

it.each([undefined, "", "fixture-stale"])(
	"saves a verified credential after approval over %s",
	async (previous) => {
		const { port, store, request, run } = fixture();
		if (previous !== undefined) await port.put(key, previous);
		await run();
		expect(await store.read(key)).toBe("fixture-current");
		const prompts = JSON.stringify(request.mock.calls);
		expect(prompts).toContain("AAAA-BBBB");
		expect(prompts).not.toMatch(/fixture-current|fixture-stale|private-code/);
		expect(request).toHaveBeenCalledTimes(3);
		await expect(
			store.read("HOBO_CI_GITHUB_APP_PRIVATE_KEY"),
		).rejects.toThrow();
	},
);
it("honors refusal before requesting a device code", async () => {
	const { request, api, run } = fixture();
	request.mockResolvedValueOnce({ action: "decline", content: {} });
	await expect(run()).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(api.start).not.toHaveBeenCalled();
});
it.each([
	"denial",
	"wrong team",
	"wrong project",
	"conflict",
	"expired",
	"cancel",
] as const)("prevents writes for %s", async (reason) => {
	const { port, store, api, request, control, run } = fixture();
	await port.put(key, "fixture-stale");
	if (reason === "denial")
		api.poll.mockRejectedValueOnce(
			new VercelDeviceError("HOBO_CD_VERCEL_DEVICE_DENIED", "hidden"),
		);
	if (reason === "wrong team") api.team.mockResolvedValueOnce("team_other");
	if (reason === "wrong project") api.projectAccess.mockResolvedValue(false);
	if (reason === "expired")
		api.now = vi.fn().mockReturnValueOnce(0).mockReturnValue(601000);
	if (reason === "cancel")
		api.poll.mockImplementationOnce(async () => {
			control.abort();
			return { token: "fixture-current" };
		});
	if (reason === "conflict")
		api.poll.mockImplementationOnce(async () => {
			await port.put(key, "fixture-concurrent");
			return { token: "fixture-current" };
		});
	request
		.mockResolvedValueOnce({ action: "accept", content: {} })
		.mockResolvedValueOnce({ action: "accept", content: {} })
		.mockResolvedValue({ action: "cancel", content: {} });
	await expect(run()).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(await store.read(key)).toBe(
		reason === "conflict" ? "fixture-concurrent" : "fixture-stale",
	);
	expect(api.start).toHaveBeenCalledOnce();
	if (reason === "expired") expect(api.poll).not.toHaveBeenCalled();
});

it("rechecks an unowned entry before requesting device approval and keeps provider details private", async () => {
	const { port, api, request, run } = fixture();
	await port.put(key, "fixture-stale");
	const put = vi.spyOn(port, "put");
	const verify = vi
		.fn()
		.mockRejectedValueOnce(
			new BitwardenError("check", "ownership-unproven", "private-note-id"),
		)
		.mockResolvedValue(undefined);
	port.proveWritable = verify;
	request.mockImplementationOnce(async () => {
		expect(api.start).not.toHaveBeenCalled();
		return { action: "accept", content: {} };
	});
	await run();
	expect(JSON.stringify(request.mock.calls[0])).toContain(
		"Check Bitwarden ownership",
	);
	expect(JSON.stringify(request.mock.calls)).not.toMatch(
		/private-note-id|fixture-current|fixture-stale/,
	);
	expect(api.start).toHaveBeenCalledOnce();
	expect(put).toHaveBeenCalledOnce();
});

it("checks the persisted credential after a lost reply without a second grant or write", async () => {
	const { port, api, request, store, run } = fixture();
	const deposit = store.deposit.bind(store);
	const write = vi
		.spyOn(store, "deposit")
		.mockImplementationOnce(async (...args) => {
			await deposit(...args);
			throw Error("lost reply");
		});
	const create = vi.spyOn(port, "createOnly");
	await run();
	expect(api.start).toHaveBeenCalledOnce();
	expect(api.poll).toHaveBeenCalledOnce();
	expect(api.projectAccess).toHaveBeenCalledTimes(2);
	expect(write).toHaveBeenCalledOnce();
	expect(create).toHaveBeenCalledOnce();
	expect(request).toHaveBeenCalledTimes(2);
	expect(request).toHaveBeenNthCalledWith(
		2,
		"elicitation/create",
		expect.objectContaining({
			recovery: expect.objectContaining({ autocheck: true }),
		}),
	);
});

it("reuses one approval after a verified create and a failed final check", async () => {
	const { api, port, request, run, store } = fixture();
	const create = port.createOnly?.bind(port);
	if (!create) throw Error();
	const write = vi
		.spyOn(port, "createOnly")
		.mockImplementationOnce(async (name, value) => {
			const saved = await create(name, value);
			const read = port.access.bind(port);
			vi.spyOn(port, "access")
				.mockImplementationOnce(read)
				.mockRejectedValueOnce(Error("private"));
			return saved;
		});
	await run();
	expect(await store.read(key)).toBe("fixture-current");
	expect(api.start).toHaveBeenCalledOnce();
	expect(api.poll).toHaveBeenCalledOnce();
	expect(write).toHaveBeenCalledOnce();
	expect(api.projectAccess).toHaveBeenCalledTimes(2);
	expect(request).toHaveBeenCalledTimes(2);
});

it("keeps an unreadable result unverified after approval", async () => {
	const { api, request, store, run } = fixture();
	const write = vi.spyOn(store, "deposit").mockImplementationOnce(async () => {
		vi.spyOn(store, "read").mockRejectedValue(Error("private-store"));
		throw Error("lost reply");
	});
	request
		.mockResolvedValueOnce({ action: "accept", content: {} })
		.mockResolvedValueOnce({ action: "accept", content: {} })
		.mockResolvedValue({ action: "cancel", content: {} });
	await expect(run()).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(api.start).toHaveBeenCalledOnce();
	expect(write).toHaveBeenCalledOnce();
	const prompts = JSON.stringify(request.mock.calls);
	expect(prompts).toContain("could not confirm the save");
	expect(prompts).not.toMatch(/private-store|fixture-current|Vercel connected/);
});

it.each(["missing", "unreadable", "different", "project"] as const)(
	"stays in read-only verification after a lost reply with %s evidence",
	async (mode) => {
		const { api, request, store, run } = fixture();
		const write = vi
			.spyOn(store, "deposit")
			.mockImplementationOnce(async () => {
				const read = vi
					.spyOn(store, "read")
					.mockResolvedValue("fixture-current");
				if (mode === "missing") read.mockResolvedValueOnce(undefined);
				if (mode === "unreadable")
					read.mockRejectedValueOnce(Error("private-detail"));
				if (mode === "different") read.mockResolvedValueOnce("fixture-other");
				if (mode === "project")
					api.projectAccess.mockRejectedValueOnce(Error("private-detail"));
				throw Error("lost reply");
			});
		await run();
		expect(api.start).toHaveBeenCalledOnce();
		expect(api.poll).toHaveBeenCalledOnce();
		expect(write).toHaveBeenCalledOnce();
		expect(request).toHaveBeenCalledTimes(3);
		expect(JSON.stringify(request.mock.calls[2])).toContain(
			"Recheck saved access",
		);
		expect(JSON.stringify(request.mock.calls)).not.toMatch(
			/private-detail|fixture-other|fixture-current/,
		);
	},
);
it.each(["resume", "writable", "deposit", "verify"] as const)(
	"holds a missing provider receipt during %s without an approval loop",
	async (phase) => {
		const { api, request, store, run } = fixture();
		const pending = new OwnerStoreOperationUncertainError();
		if (phase === "resume")
			vi.spyOn(store, "read").mockRejectedValueOnce(pending);
		if (phase === "writable" && store.checkWritable)
			vi.spyOn(store, "checkWritable").mockRejectedValueOnce(pending);
		const write = vi
			.spyOn(store, "deposit")
			.mockImplementationOnce(async () => {
				if (phase === "verify") {
					vi.spyOn(store, "read").mockRejectedValueOnce(pending);
					throw Error("lost reply");
				}
				throw pending;
			});
		await expect(run()).rejects.toMatchObject({
			code: "HOBO_OWNER_STORE_RECEIPT_MISSING",
		});
		const started = phase === "deposit" || phase === "verify";
		expect(api.start).toHaveBeenCalledTimes(started ? 1 : 0);
		expect(write).toHaveBeenCalledTimes(started ? 1 : 0);
		expect(request).toHaveBeenCalledTimes(started ? 2 : 0);
	},
);
it.each(["create", "rotate"] as const)(
	"offers a new guarded save after a confirmed %s refusal using the same approval",
	async (mode) => {
		const { request, api, port, store, run } = fixture();
		if (mode === "rotate") await port.put(key, "fixture-stale");
		const save = vi.spyOn(store, "deposit");
		const refusal = new BitwardenError(
			"update",
			mode === "create" ? "invalid-input" : "ownership-unproven",
			"private-note-id",
		);
		if (mode === "rotate") vi.spyOn(port, "put").mockRejectedValueOnce(refusal);
		else vi.spyOn(port, "createOnly").mockRejectedValueOnce(refusal);
		const writable = vi.spyOn(store, "checkWritable");
		const accept = { action: "accept", content: {} };
		request
			.mockResolvedValueOnce(accept)
			.mockResolvedValueOnce(accept)
			.mockImplementationOnce(async () => {
				expect(save).toHaveBeenCalledOnce();
				expect(api.poll).toHaveBeenCalledOnce();
				return accept;
			})
			.mockResolvedValueOnce(accept)
			.mockResolvedValue({ action: "cancel", content: {} });
		await run();
		expect(save).toHaveBeenCalledTimes(2);
		expect(writable).toHaveBeenCalledTimes(2);
		expect(await store.read(key)).toBe("fixture-current");
		expect(api.start).toHaveBeenCalledOnce();
		expect(api.poll).toHaveBeenCalledOnce();
		expect(api.team).toHaveBeenCalledTimes(2);
		expect(
			api.projectAccess.mock.calls.filter(
				([value]) => value === "fixture-current",
			),
		).toHaveLength(2);
		expect(JSON.stringify(request.mock.calls[2])).toContain("Recheck and save");
		expect(JSON.stringify(request.mock.calls)).not.toMatch(
			/fixture-current|fixture-stale|private-note-id/,
		);
	},
);
it.each([
	"cancel",
	"changed",
	"writable",
	"team",
	"project",
	"read failed",
	"receipt",
	"abort",
] as const)("does not resend a rejected Vercel save on %s", async (mode) => {
	const { request, api, port, store, run, control } = fixture();
	const save = vi
		.spyOn(store, "deposit")
		.mockRejectedValueOnce(
			new BitwardenError("update", "ownership-unproven", "private-note-id"),
		);
	const accept = { action: "accept", content: {} };
	const cancel = { action: "cancel", content: {} };
	request
		.mockResolvedValueOnce(accept)
		.mockResolvedValueOnce(accept)
		.mockImplementationOnce(async () => {
			if (mode === "cancel") return cancel;
			if (mode === "abort") control.abort();
			if (mode === "changed") await port.put(key, "fixture-concurrent");
			if (mode === "writable")
				vi.spyOn(store, "checkWritable").mockRejectedValueOnce(
					Error("private-note-id"),
				);
			if (mode === "team") api.team.mockResolvedValueOnce("other");
			if (mode === "project") api.projectAccess.mockResolvedValueOnce(false);
			if (mode === "read failed")
				vi.spyOn(store, "read").mockRejectedValueOnce(Error("private-note-id"));
			if (mode === "receipt")
				vi.spyOn(store, "read").mockRejectedValueOnce(
					new OwnerStoreOperationUncertainError(),
				);
			return accept;
		})
		.mockResolvedValue(cancel);
	await expect(run()).rejects.toMatchObject({
		code:
			mode === "receipt"
				? "HOBO_OWNER_STORE_RECEIPT_MISSING"
				: "HOBO_OWNER_CANCELLED",
	});
	expect(save).toHaveBeenCalledOnce();
	expect(api.start).toHaveBeenCalledOnce();
	expect(api.poll).toHaveBeenCalledOnce();
	expect(JSON.stringify(request.mock.calls)).not.toMatch(
		/fixture-current|fixture-concurrent|private-note-id/,
	);
});
