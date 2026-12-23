import {
	cdArgocdEngineRegistration,
	createArgoCdControlClient,
} from "@hobo/cd-argocd";
import type {
	CampId,
	CampTopology,
	CredentialResolver,
	Realizer,
} from "@hobo/cd-core";
import {
	type CdEngineRegistration,
	gitopsPublisherRegistration,
} from "@hobo/cd-core/compose";
import {
	createGitopsPublisher,
	createPublisherRealizer,
	GITOPS_FAILURES,
	GitHost,
	GitopsEngine,
	type GitopsPublisher,
	k8sName,
	type PublisherConfig,
	parsePublisherConfig,
} from "@hobo/cd-gitops";
import { collectUnique } from "@hobo/core/collect-unique";
import { githubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import { parseOwnerCredentialLocator } from "@hobo/secrets-locators/owner-credentials";
import type { HttpTransport } from "@hobo-labs/core";
import { APPLICATION_PORT } from "./cd-application.js";
import type { ModuleImporter } from "./cd-delivery-module.js";
import { portPlannerProviders } from "./cd-planner-offerings.js";
import { declaredEntries, readTopologyExports } from "./cd-topology-exports.js";
import { parseJsonValue } from "./json.js";
import { OwnerCredentialUnavailable } from "./owner-store-session.js";

export const GITOPS_PROVIDER = "@hobo/cd-gitops";
export const GITOPS_PUBLISHER_LABEL = "hobo.cd/gitops.publisher";
export const GITOPS_PUBLISHERS_EXPORT = "gitopsPublishers";

export const GITOPS_REMEDIATIONS: ReadonlyMap<string, string> = new Map(
	Object.entries(GITOPS_FAILURES).map(([code, { remediation }]) => [
		code,
		remediation,
	]),
);

export const GITOPS_ENGINE_PROGRESS: ReadonlySet<string> = new Set([
	"gitops-engine-not-found",
	"gitops-engine-not-converged",
	"gitops-pull-request-open",
]);

type Refused = Readonly<{
	ok: false;
	code: "cd-gitops-publisher-invalid" | "cd-gitops-publisher-unknown";
	message: string;
	remediation: string;
}>;

const INVALID: Refused = Object.freeze({
	ok: false,
	code: "cd-gitops-publisher-invalid",
	message: "A GitOps publisher declaration is invalid.",
	remediation:
		"Export `gitopsPublishers` as an array of hobo.cd-gitops.publisher/v1 records with distinct names. repository.credentialRef is github-app://<owner>/<repo> of the same repository on GitHub and owner://<NAME> on any other host; endpoint.credentialRef is owner://<NAME>. See apps/cli/CD.md.",
});

const UNKNOWN: Refused = Object.freeze({
	ok: false,
	code: "cd-gitops-publisher-unknown",
	message: "A GitOps Camp names no declared publisher.",
	remediation: `Label the Camp ${GITOPS_PUBLISHER_LABEL} with the name of a record in the \`${GITOPS_PUBLISHERS_EXPORT}\` export of a topology file this command reads.`,
});

function usesOwnedLocators({ repository, endpoint }: PublisherConfig) {
	const git =
		repository.host === GitHost.GITHUB
			? githubAppInstallationRef(repository.repository)
			: parseOwnerCredentialLocator(repository.credentialRef);
	return (
		repository.credentialRef === git &&
		parseOwnerCredentialLocator(endpoint.credentialRef) ===
			endpoint.credentialRef
	);
}

export async function loadGitopsPublishers(
	files: readonly string[],
	options: Readonly<{ cwd: string; importModule: ModuleImporter }>,
): Promise<
	Readonly<{ ok: true; value: ReadonlyMap<string, PublisherConfig> }> | Refused
> {
	try {
		const configs: PublisherConfig[] = [];
		for (const file of files)
			for (const record of declaredEntries(
				GITOPS_PUBLISHERS_EXPORT,
				await readTopologyExports(file, options),
			))
				configs.push(
					parsePublisherConfig(parseJsonValue(JSON.stringify(record ?? null))),
				);
		const named = collectUnique(
			configs,
			({ name }) => name,
			() => false,
		);
		return named.kind === "ok" && configs.every(usesOwnedLocators)
			? { ok: true, value: named.entries }
			: INVALID;
	} catch {
		return INVALID;
	}
}

const ABSENT = new Set<OwnerCredentialUnavailable["reason"]>([
	"not-in-store",
	"github-app-missing",
	"github-app-not-installed",
	"environment-ref",
	"unsupported-ref",
]);

function emptyWhenAbsent(source: CredentialResolver): CredentialResolver {
	return {
		async resolve(ref, scope) {
			try {
				return await source.resolve(ref, scope);
			} catch (error) {
				if (
					error instanceof OwnerCredentialUnavailable &&
					ABSENT.has(error.reason)
				)
					return {};
				throw error;
			}
		},
	};
}

export function undeclaredPublisher(
	camps: readonly CampTopology[],
	publishers: ReadonlyMap<string, PublisherConfig>,
): Refused | undefined {
	return camps.every(
		({ provider, labels }) =>
			provider !== GITOPS_PROVIDER ||
			publishers.has(labels[GITOPS_PUBLISHER_LABEL] ?? ""),
	)
		? undefined
		: UNKNOWN;
}

export type GitopsCamps = Readonly<{
	campIds: ReadonlySet<CampId>;
	engines: readonly CdEngineRegistration[];
	realizer: Realizer;
}>;

export function composeGitopsCamps(
	input: Readonly<{
		camps: readonly CampTopology[];
		publishers: ReadonlyMap<string, PublisherConfig>;
		http: HttpTransport;
		credentials: CredentialResolver;
	}>,
): GitopsCamps {
	const { http } = input;
	const credentials = emptyWhenAbsent(input.credentials);
	const ports = new Map<string, GitopsPublisher>();
	for (const [name, config] of input.publishers)
		ports.set(name, createGitopsPublisher({ config, http, credentials }));
	const byCamp = new Map<CampId, GitopsPublisher>();
	const engines = [...ports].map(([name, port]) =>
		gitopsPublisherRegistration(name, port),
	);
	for (const camp of input.camps) {
		if (camp.provider !== GITOPS_PROVIDER) continue;
		const name = camp.labels[GITOPS_PUBLISHER_LABEL] ?? "";
		const config = input.publishers.get(name);
		const port = ports.get(name);
		if (!config || !port) continue;
		byCamp.set(camp.campId, port);
		const { engine, endpoint } = config;
		if (engine === GitopsEngine.ARGO_CD)
			engines.push(
				cdArgocdEngineRegistration(
					`argo-cd:${camp.campId}`,
					createArgoCdControlClient(
						{
							apiBaseUrl: endpoint.apiBaseUrl,
							application: k8sName("hobo", camp.campId),
							appNamespace: endpoint.namespace,
							tokenRef: endpoint.credentialRef,
						},
						http,
						credentials,
					),
				),
			);
	}
	return {
		campIds: new Set(byCamp.keys()),
		engines,
		realizer: createPublisherRealizer({
			publisherFor: (campId) => byCamp.get(campId),
		}),
	};
}

export function gitopsPlannerProviders(camps: readonly CampTopology[]) {
	return portPlannerProviders(camps, ({ provider }) =>
		provider === GITOPS_PROVIDER
			? {
					id: GITOPS_PROVIDER,
					port: APPLICATION_PORT,
					unit: "publication",
					realizedBy: "GitOps publisher realizer",
				}
			: undefined,
	);
}
