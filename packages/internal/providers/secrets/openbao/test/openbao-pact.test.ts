import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	createLocalStationOpenBaoSecretsPort,
	createOpenBaoSecretsPort,
} from "../src/index.js";
import {
	offlineAccess,
	recordedServer,
	serverExchanges,
} from "./pact-server.js";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const SERVER = "http://127.0.0.1:8200";
const [login, read] = serverExchanges;

beforeEach(() => {
	vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
	vi.useRealTimers();
});

it(offlineAccess.description, async () => {
	const port = createLocalStationOpenBaoSecretsPort({
		env: {},
		offline: offlineAccess.request.body?.mode === "offline",
	});
	const accessed = await port.access(offlineAccess.request.body?.name ?? "");

	expect({
		status: accessed.status === "ok" ? 200 : 403,
		body: { ...accessed, kind: port.kind },
	}).toMatchObject({
		status: offlineAccess.response.status,
		body: offlineAccess.response.body,
	});
	if (accessed.status !== "ok") throw new Error(accessed.reason);
	expect(accessed.material).toBeTruthy();
	expect(accessed.valueRef).not.toContain(accessed.material);
});

it(`${login.description}, then ${read.description}`, async () => {
	const { sent, answerInOrder } = recordedServer(SERVER);
	const port = createOpenBaoSecretsPort({
		openbaoAddr: SERVER,
		role: login.request.body?.role ?? "",
		svidJwt: login.request.body?.jwt ?? "",
		fetch: answerInOrder,
	});

	const accessed = await port.access("app/db");

	expect(sent).toEqual(serverExchanges.map(({ request }) => request));
	expect(accessed).toEqual({
		status: "ok",
		source: "provider-federation",
		valueRef: `openbao://${SERVER}/secret/app/db@obv${read.response.body.data?.metadata.version}`,
		versionId: `obv${read.response.body.data?.metadata.version}`,
		material: read.response.body.data?.data.value,
		expiresAt: new Date(
			NOW + (login.response.body.auth?.lease_duration ?? 0) * 1000,
		).toISOString(),
	});
});
