import { realpathSync } from "node:fs";
import type { CredentialResolver } from "@hobo/cd-core";
import {
	createVercelClient,
	type VercelFetch,
} from "@hobo/cloud-vercel/deployment-client";
import { readRelayDeployToken } from "./ci-relay-deploy-credential.js";
import type {
	ProviderHost,
	ProviderOffer,
	ProviderTarget,
} from "./mcp-provider-host.js";

export interface ProviderRegistration {
	readonly target: Pick<
		ProviderTarget,
		"project" | "repository" | "provider" | "environment"
	>;
	readonly offer: ProviderOffer;
}
export function registeredProviders(
	projectDir: string,
	registrations: readonly ProviderRegistration[],
): ProviderHost {
	const root = realpathSync(projectDir);
	const registered = registrations.map(({ target, offer }) => ({
		target: { ...target },
		offer,
	}));
	return {
		projectDir: root,
		async discover(request) {
			return registered
				.filter(
					({ target }) =>
						target.provider === request.provider &&
						target.project === request.project &&
						target.environment === request.environment &&
						target.repository === request.repository,
				)
				.map(({ offer }) => offer);
		},
	};
}
export function vercelCredentialOffer(input: {
	readonly name: string;
	readonly account: string;
	readonly team: string;
	readonly projectId: string;
	readonly credentials: CredentialResolver;
	readonly revision: () => string;
	readonly fetch?: VercelFetch;
}): ProviderOffer {
	const { name, account, team, projectId, credentials, revision } = input;
	return {
		kind: "credential",
		name,
		source: "token",
		async probe(target, signal) {
			if (
				target.provider !== "vercel" ||
				!/^team_[a-zA-Z0-9]+$/u.test(team) ||
				(target.team && target.team !== team)
			)
				return;
			const before = revision();
			signal.throwIfAborted();
			const result = await readRelayDeployToken({
				ownerCredentials: credentials,
			});
			if (!result.ok) return;
			signal.throwIfAborted();
			const project = await createVercelClient({
				teamId: team,
				token: result.token,
				...(input.fetch ? { fetch: input.fetch } : undefined),
			}).readProject(target.project);
			if (project.id !== projectId || before !== revision()) return;
			return { ...target, team, projectId, account, revision: before };
		},
		async bind(identity, signal) {
			return {
				kind: "credential",
				credentials: {
					async resolve(ref, scope) {
						signal.throwIfAborted();
						if (identity.revision !== revision())
							throw Error("Connection changed");
						const value = await credentials.resolve(ref, scope);
						signal.throwIfAborted();
						if (identity.revision !== revision())
							throw Error("Connection changed");
						return value;
					},
				},
			};
		},
	};
}
