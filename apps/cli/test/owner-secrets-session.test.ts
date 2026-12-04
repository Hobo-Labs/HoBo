import { describe, expect, it } from "vitest";

import type { AgentVaultStatus } from "../src/agent-vault-broker.js";
import { ownerSecretsStatus } from "../src/owner-secrets-session.js";
import type { OwnerStoreSessions } from "../src/owner-store-session.js";

const VENDORS = /Infisical|1Password|Bitwarden|infisical|1password|bitwarden/u;

const agentVault: AgentVaultStatus = {
	project: "Agents",
	services: [{ name: "hostinger-api", hosts: ["developers.hostinger.com"] }],
	proxy: { name: "hobo", healthy: true },
};

describe("owner secrets session status", () => {
	it("reports the session without a vendor name", () => {
		for (const store of ["Infisical", "1Password", "Bitwarden"] as const) {
			const report = ownerSecretsStatus(
				{
					status: () => ({ established: true, store }),
				},
				"/synthetic/project",
				"cd",
			);
			expect(report).toEqual({ established: true });
			expect(report).not.toHaveProperty("store");
			expect(JSON.stringify(report)).not.toMatch(VENDORS);
		}
		const missing = ownerSecretsStatus(
			{
				status: () => ({ established: false, store: "Infisical" }),
			},
			"/synthetic/project",
		);
		expect(missing).toEqual({ established: false });
		expect(JSON.stringify(missing)).not.toMatch(VENDORS);
	});

	it("keeps vault and relay details and forwards the project and family", () => {
		const calls: Array<readonly [string, "ci" | "cd" | undefined]> = [];
		const sessions: Pick<OwnerStoreSessions, "status"> = {
			status: (cwd, family) => {
				calls.push([cwd, family]);
				return {
					established: true,
					store: "Bitwarden",
					agentVault,
					relaySession: { expiresInSeconds: 30 },
				};
			},
		};
		expect(ownerSecretsStatus(sessions, "/synthetic/project", "ci")).toEqual({
			established: true,
			agentVault,
			relaySession: { expiresInSeconds: 30 },
		});
		expect(calls).toEqual([["/synthetic/project", "ci"]]);
	});
});
