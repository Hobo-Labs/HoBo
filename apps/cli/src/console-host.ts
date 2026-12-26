import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { CredentialResolver } from "@hobo/cd-core";
import { UsageError, type YardRuntime } from "@hobo/commands";
import {
	collectStream,
	type DeploymentOwnership,
	deploymentStreamId,
	foldDeploymentOwnership,
	readAccessibleDeployment,
	samePrincipal,
} from "@hobo/control-plane";
import { openCapabilityReviews } from "@hobo/control-plane/capability-review";
import { openCatalogs } from "@hobo/control-plane/catalogs";
import {
	type OrganizationMember,
	openOrganizations,
} from "@hobo/control-plane/organizations";
import { openProjectHost } from "@hobo/control-plane/projects";
import { type EventStore, parseBudgetPolicyDocumentJson } from "@hobo/core";
import { createPrincipalDirectory } from "@hobo/fleet-authority";
import { fleetSignInFactories } from "@hobo/fleet-signin";
import {
	httpListingSource,
	openMarketplace,
	parseMarketplaceTrust,
} from "@hobo/registry/marketplace";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import type { ConsoleMount, ConsolePage } from "@hobo/ui-control-api";
import {
	auditPages,
	capabilityPages,
	catalogPages,
	deploymentPages,
	marketplacePages,
	organizationPages,
	projectPages,
} from "@hobo/ui-control-api/console-pages";
import { checkConsoleConfig } from "./_generated/cue/console/parse.js";
import type {
	ConsoleConfig,
	ConsoleMarketplace,
	ConsoleProvider,
} from "./_generated/cue/console/types.js";
import { consoleAdminPages } from "./console-admin.js";
import { openConsoleAudit } from "./console-audit.js";
import { consoleDeployments } from "./console-deployments.js";
import { openConsoleProviders } from "./console-providers.js";
import { consoleDataDir } from "./home-catalogs.js";
import { catalogDecisionId } from "./provider-ids.js";

type Deployments = Pick<EventStore, "read">;

export type ConsoleHost = Readonly<{
	mount: ConsoleMount;
	close(): Promise<void>;
}>;

async function readDocument(subject: string, path: string) {
	const refuse = (reason: string) =>
		new UsageError(`${subject} ${path} ${reason}.`, [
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
	return { document, refuse };
}

async function readConsoleConfig(path: string): Promise<ConsoleConfig> {
	const { document, refuse } = await readDocument(
		"The console configuration",
		path,
	);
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

function registryListings(registry: string) {
	try {
		return httpListingSource(registry);
	} catch {
		throw new UsageError(`${registry} is not a usable registry address.`, [
			"Correct marketplace.registry in the console configuration.",
		]);
	}
}

async function readMarketplace(
	{ registry, trust }: ConsoleMarketplace,
	configPath: string,
) {
	const listings = registryListings(registry);
	const { document, refuse } = await readDocument(
		"The marketplace trust record",
		resolve(dirname(configPath), trust),
	);
	let accepted: ReturnType<typeof parseMarketplaceTrust>;
	try {
		accepted = parseMarketplaceTrust(document);
	} catch {
		throw refuse("does not have the expected fields");
	}
	const ids = accepted.publishers.map(({ id }) => id);
	if (new Set(ids).size !== ids.length)
		throw refuse("names two publishers with one id");
	return { listings, trust: accepted };
}

export function accountOf(
	signIn: readonly ConsoleProvider[],
	principal: string,
) {
	const issuer = signIn.find(
		(entry) =>
			entry.kind === "oidc" &&
			principal.startsWith(`${new URL(entry.issuer).host}/`),
	)?.issuer;
	if (issuer === undefined) return undefined;
	const id = principal.slice(new URL(issuer).host.length + 1);
	return { issuer, actor: { kind: "user", id } } as const;
}

function holdsProject(
	{ holder, holderIdentity }: DeploymentOwnership,
	signIn: readonly ConsoleProvider[],
	{ tenant, principal }: OrganizationMember,
): boolean {
	const account = accountOf(signIn, principal);
	return (
		account !== undefined &&
		samePrincipal(holder, account.actor) &&
		holderIdentity?.issuer === account.issuer &&
		holderIdentity.tenant === tenant
	);
}

export async function ownsProject(
	deployments: Deployments,
	signIn: readonly ConsoleProvider[],
	member: OrganizationMember,
	project: string,
): Promise<boolean> {
	const account = accountOf(signIn, member.principal);
	if (account === undefined) return false;
	const { issuer, actor } = account;
	const { tenant } = member;
	const events = await readAccessibleDeployment(deployments, project, {
		tenant,
		actor,
		identity: { issuer, tenant },
	});
	return holdsProject(foldDeploymentOwnership(events), signIn, member);
}

export async function openConsoleHost(
	input: Readonly<{
		configPath: string;
		hoboHome: string;
		deployments: Deployments;
		builtInProviders: readonly string[];
		runtime?: YardRuntime | undefined;
		credentials: CredentialResolver;
		report: (error: Error) => void;
	}>,
): Promise<ConsoleHost> {
	const { deployments, builtInProviders, runtime, credentials, report } = input;
	const {
		origin,
		signIn,
		people = [],
		claims = [],
		operatorTenant,
		marketplace,
	} = await readConsoleConfig(input.configPath);
	const market =
		marketplace && (await readMarketplace(marketplace, input.configPath));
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
		dataDir: consoleDataDir(input.hoboHome),
		clock: { now: () => new Date().toISOString() },
	});
	const registry = openConsoleProviders(deployments);
	const organizationsOf = (member: OrganizationMember) =>
		openOrganizations({
			store,
			member,
			newId: randomUUID,
			mayAssignProject: (project) =>
				ownsProject(deployments, signIn, member, project),
		});
	const projects = openProjectHost({
		store,
		newId: randomUUID,
		deployments: (member) =>
			consoleDeployments({
				deployments,
				runtime,
				member,
				account: accountOf(signIn, member.principal),
				holds: (project) => ownsProject(deployments, signIn, member, project),
			}),
		report,
	});
	const catalogsOf = (member: OrganizationMember) => ({
		organizations: organizationsOf(member),
		catalogs: openCatalogs({
			store,
			member,
			registry,
			decisionId: catalogDecisionId,
		}),
	});
	const pages: ConsolePage[] = [
		...organizationPages(organizationsOf),
		...projectPages({
			organizations: organizationsOf,
			projects: (session) => projects.as(session),
		}),
		...deploymentPages({
			open: organizationsOf,
			async *history(project, { members }) {
				const events = await collectStream(
					deployments,
					deploymentStreamId(project),
				);
				const tenant = events[0]?.tenant;
				if (tenant === undefined) return;
				const ownership = foldDeploymentOwnership(events);
				const holder = members.find(({ principal }) =>
					holdsProject(ownership, signIn, { tenant, principal }),
				);
				const account = holder && accountOf(signIn, holder.principal);
				if (account === undefined) return;
				const { issuer, actor } = account;
				const recorded: Deployments = {
					async *read() {
						yield* events;
					},
				};
				yield* await readAccessibleDeployment(recorded, project, {
					tenant,
					actor,
					identity: { issuer, tenant },
				});
			},
			report,
		}),
		...capabilityPages((member) => {
			const organizations = organizationsOf(member);
			return {
				organizations,
				reviews: openCapabilityReviews({
					store,
					member,
					organizations,
					builtIn: builtInProviders,
				}),
			};
		}),
		...catalogPages(catalogsOf),
		...auditPages((member) =>
			openConsoleAudit({
				member,
				organizations: organizationsOf(member),
				journal: store,
				deployments,
				holds: (ownership, person) => holdsProject(ownership, signIn, person),
			}),
		),
	];
	if (market !== undefined)
		pages.push(
			...marketplacePages(
				async (member) => {
					const own = await organizationsOf(member).list();
					return openMarketplace({
						...market,
						now: Date.now,
						report: (problem) =>
							report(new Error(problem.replace(/\p{C}+/gu, " "))),
						viewer: {
							tenant: member.tenant,
							organizations: own.map(({ id }) => id),
						},
					});
				},
				{ open: catalogsOf, report },
			),
		);
	if (operatorTenant !== undefined)
		pages.push(
			...consoleAdminPages({
				operatorTenant,
				deployments,
				organizations: store,
				report,
			}),
		);
	return {
		mount: {
			origin,
			signIn: { providers, directory },
			pages,
			report,
		},
		async close() {
			await projects.idle();
			store.close();
		},
	};
}
