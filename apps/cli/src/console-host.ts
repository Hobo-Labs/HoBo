import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialResolver } from "@hobo/cd-core";
import { UsageError } from "@hobo/commands";
import {
	foldDeploymentOwnership,
	readAccessibleDeployment,
	samePrincipal,
} from "@hobo/control-plane";
import {
	type OrganizationMember,
	openOrganizations,
} from "@hobo/control-plane/organizations";
import { type EventStore, parseBudgetPolicyDocumentJson } from "@hobo/core";
import { createPrincipalDirectory } from "@hobo/fleet-authority";
import { fleetSignInFactories } from "@hobo/fleet-signin";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import type { ConsoleMount } from "@hobo/ui-control-api";
import { organizationPages } from "@hobo/ui-control-api/console-pages";
import { checkConsoleConfig } from "./_generated/cue/console/parse.js";
import type {
	ConsoleConfig,
	ConsoleProvider,
} from "./_generated/cue/console/types.js";
import { consoleAdminPages } from "./console-admin.js";

type Deployments = Pick<EventStore, "read">;

export type ConsoleHost = Readonly<{ mount: ConsoleMount; close(): void }>;

async function readConsoleConfig(path: string): Promise<ConsoleConfig> {
	const refuse = (reason: string) =>
		new UsageError(`The console configuration ${path} ${reason}.`, [
			"Correct the file as described under Hosted console in apps/cli/README.md.",
		]);
	const text = await readFile(path, "utf8").catch(() => {
		throw refuse("cannot be read");
	});
	let document: ReturnType<typeof parseBudgetPolicyDocumentJson>;
	try {
		document = parseBudgetPolicyDocumentJson(text);
	} catch {
		throw refuse("is not valid JSON");
	}
	const checked = checkConsoleConfig(document);
	if (!checked.ok) throw refuse("does not have the expected fields");
	const hosts = checked.value.signIn.map(({ issuer }) => new URL(issuer).host);
	if (new Set(hosts).size !== hosts.length)
		throw refuse("names two sign-in providers on one host");
	return checked.value;
}

function signInProvider(
	{ name, kind, clientSecret, ...entry }: ConsoleProvider,
	credentials: CredentialResolver,
) {
	const factory = fleetSignInFactories.get(kind);
	if (factory === undefined)
		throw new Error(`HoBo has no ${kind} sign-in provider`);
	const provider = factory({
		...entry,
		fetch,
		now: Date.now,
		...(clientSecret && {
			async clientSecret() {
				const { token } = await credentials.resolve(
					clientSecret,
					"console-sign-in",
				);
				if (!token) throw new Error(`${clientSecret} is not available`);
				return token;
			},
		}),
	});
	return { ...provider, id: name };
}

async function ownsProject(
	deployments: Deployments,
	signIn: readonly ConsoleProvider[],
	{ tenant, principal }: OrganizationMember,
	project: string,
): Promise<boolean> {
	const issuer = signIn.find(
		(entry) =>
			entry.kind === "oidc" &&
			principal.startsWith(`${new URL(entry.issuer).host}/`),
	)?.issuer;
	if (issuer === undefined) return false;
	const subject = principal.slice(new URL(issuer).host.length + 1);
	const actor = { kind: "user", id: subject } as const;
	const identity = { issuer, tenant };
	const { holder, holderIdentity } = foldDeploymentOwnership(
		await readAccessibleDeployment(deployments, project, {
			tenant,
			actor,
			identity,
		}),
	);
	return (
		samePrincipal(holder, actor) &&
		holderIdentity?.issuer === issuer &&
		holderIdentity.tenant === tenant
	);
}

export async function openConsoleHost(
	input: Readonly<{
		configPath: string;
		hoboHome: string;
		deployments: Deployments;
		credentials: CredentialResolver;
		report: (error: Error) => void;
	}>,
): Promise<ConsoleHost> {
	const { deployments, credentials, report } = input;
	const {
		origin,
		signIn,
		people = [],
		claims = [],
		operatorTenant,
	} = await readConsoleConfig(input.configPath);
	const providers = signIn.map((entry) => signInProvider(entry, credentials));
	const directory = createPrincipalDirectory({
		entries: people.map(({ principal, tenant }) => ({
			principal: `user:${principal}`,
			tenant,
			tags: [],
		})),
		rules: claims.map((rule) => ({ ...rule, tags: [] })),
	});
	const store = createRuntimeLocalEventStore({
		dataDir: join(input.hoboHome, "console"),
		clock: { now: () => new Date().toISOString() },
	});
	return {
		mount: {
			origin,
			signIn: { providers, directory },
			pages: [
				...organizationPages((member) =>
					openOrganizations({
						store,
						member,
						newId: randomUUID,
						mayAssignProject: (project) =>
							ownsProject(deployments, signIn, member, project),
					}),
				),
				...(operatorTenant === undefined
					? []
					: consoleAdminPages({
							operatorTenant,
							deployments,
							organizations: store,
							report,
						})),
			],
			report,
		},
		close: () => store.close(),
	};
}
