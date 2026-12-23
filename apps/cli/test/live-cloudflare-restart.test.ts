import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { createFetchHttpTransport } from "../src/resolver-iac-provider.js";
import {
	ACCOUNT_SETTING,
	gateEvidence,
	gateWorkerName,
	runCloudflareRestartGate,
} from "./support/cloudflare-restart-gate.js";
import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const TOKEN_ENTRY = ownerEntry("CLOUDFLARE_API_TOKEN");
const evidence = fileURLToPath(
	new URL("../../../.hobo/cloudflare-restart/", import.meta.url),
);
const accountId = process.env[ACCOUNT_SETTING];
const session = accountId ? await establishLiveOwnerSession() : undefined;

it(`keeps one governed Cloudflare deployment across a Yard restart (needs ${ACCOUNT_SETTING} and ${TOKEN_ENTRY} in the owner's store session: ${OWNER_SESSION_PRECONDITION})`, async () => {
	const run = randomBytes(4).toString("hex");
	const dataDir = `${evidence}${run}`;
	mkdirSync(dataDir, { recursive: true });
	process.stderr.write(`Worker of this run: ${gateWorkerName(run)}\n`);
	let token = "";
	const receipt = await runCloudflareRestartGate(
		{
			run,
			dataDir,
			accountId,
			credential: async (scope) => {
				if (session?.established)
					token = await session.resolve(TOKEN_ENTRY, scope);
				return token;
			},
		},
		{
			transport: createFetchHttpTransport(globalThis.fetch),
			sleep: async (ms) => {
				await delay(ms);
			},
			now: Date.now,
		},
	);
	writeFileSync(
		`${evidence}${run}.json`,
		gateEvidence(receipt, [token, accountId]),
	);
	if (receipt.cleanup?.confirmedAbsent !== false)
		rmSync(dataDir, { recursive: true, force: true });
	expect(receipt.failure).toBeUndefined();
	expect(receipt.cleanup).toEqual({ confirmedAbsent: true, removedBy: "yard" });
	expect(receipt.outcome).toBe("passed");
}, 1_200_000);
