import type { AgentVaultStatus } from "./agent-vault-broker.js";
import type { OwnerStoreSessions } from "./owner-store-session.js";

export type OwnerSecretsSessionStatus = Readonly<{
	established: boolean;
	agentVault?: AgentVaultStatus;
	relaySession?: Readonly<{ expiresInSeconds: number }>;
}>;

export function ownerSecretsStatus(
	sessions: Pick<OwnerStoreSessions, "status">,
	cwd: string,
	family?: "ci" | "cd",
): OwnerSecretsSessionStatus {
	const status = sessions.status(cwd, family);
	if (status.agentVault !== undefined && status.relaySession !== undefined) {
		return {
			established: status.established,
			agentVault: status.agentVault,
			relaySession: status.relaySession,
		};
	}
	if (status.agentVault !== undefined) {
		return { established: status.established, agentVault: status.agentVault };
	}
	if (status.relaySession !== undefined) {
		return {
			established: status.established,
			relaySession: status.relaySession,
		};
	}
	return { established: status.established };
}
