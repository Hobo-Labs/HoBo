import { vi } from "vitest";
import type { HttpTransport } from "./support/replay.ts";

export const typedFetch: typeof fetch = async () => Response.json({ ok: true });
export const castFetch = (async () =>
	Response.json({ ok: true })) as typeof fetch;
export const transport: HttpTransport = async () => ({
	status: 200,
	headers: {},
	body: "{}",
});
export const options = {
	fetchImpl: async () => Response.json({ ok: true }),
	transport: async () => ({ status: 204, headers: {}, body: "" }),
};
vi.stubGlobal("fetch", async () => Response.json({ ok: true }));
globalThis.fetch = async () => Response.json({ ok: true });
