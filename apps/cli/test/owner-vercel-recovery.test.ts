import { VercelDeviceError } from "@hobo/cd";
import { type OpenedSecretStore, VERCEL_DEPLOY_ENTRIES } from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { expect, it, vi } from "vitest";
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
