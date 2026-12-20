import { pactBackedTransport } from "./support/replay.ts";

export const replayed = pactBackedTransport;
export const malformed = {
	fetchImpl: async () => Response.json({ nope: 1 }),
};
