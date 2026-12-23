import type {
	ConnectorDescriptor,
	CredentialRefConnectorAuth,
} from "@hobo/core";

export const YARD_GENERATION_CONNECTORS = {
	azure: {
		kind: "azure",
		providerId: "azure",
		id: "connector:azure-yard-generator",
		progressKinds: ["resourceGroup.created", "managedEnvironment.created"],
		readyKind: "managedEnvironment.ready",
		externalRefKeys: [
			"resourceGroup",
			"managedEnvironmentId",
			"subscriptionRef",
			"tenantRef",
		],
		started: {
			kinds: [
				"resourceGroup.created",
				"Microsoft.Resources/resourceGroups/write",
			],
			refs: {
				resourceGroup: ["resourceGroup", "name"],
				subscriptionRef: ["subscriptionRef"],
			},
		},
		provisioned: {
			kinds: [
				"managedEnvironment.created",
				"Microsoft.App/managedEnvironments/write",
			],
			refs: {
				managedEnvironmentId: ["managedEnvironmentId", "id"],
			},
		},
		readyId: "id",
		provisionedId: "environmentId",
		useObservedAt: true,
	},
	aws: {
		kind: "aws",
		providerId: "aws",
		id: "connector:aws-yard-generator",
		progressKinds: ["vpc.created", "ecs.cluster.created"],
		readyKind: "ecs.cluster.ready",
		externalRefKeys: ["vpcId", "clusterArn", "accountRef"],
		started: {
			kinds: ["vpc.created", "ec2:CreateVpc"],
			refs: {
				vpcId: ["vpcId", "id"],
			},
		},
		provisioned: {
			kinds: ["ecs.cluster.created", "ecs:CreateCluster"],
			refs: {
				clusterArn: ["clusterArn", "id"],
			},
		},
		readyId: "clusterArn",
		provisionedId: "clusterArn",
		useObservedAt: false,
	},
	gcp: {
		kind: "gcp",
		providerId: "gcp",
		id: "connector:gcp-yard-generator",
		progressKinds: ["network.created", "cloudRun.service.created"],
		readyKind: "cloudRun.ready",
		externalRefKeys: ["network", "serviceName", "projectRef"],
		started: {
			kinds: ["network.created", "compute.networks.create"],
			refs: {
				network: ["network", "name"],
			},
		},
		provisioned: {
			kinds: ["cloudRun.service.created", "run.services.create"],
			refs: {
				serviceName: ["serviceName", "id"],
			},
		},
		readyId: "serviceName",
		provisionedId: "serviceName",
		useObservedAt: false,
	},
} as const;

const AGENT37_API_HOST = "api.agent37.com";
const CREDENTIAL_REF = { protocol: "credential-ref" } as const;

export const BROKER_CONNECTOR_DEFINITIONS = [
	{
		kind: "custom",
		id: "custom",
		origin: null,
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: [],
	},
	{
		kind: "github-app",
		id: "github-app",
		origin: "https://api.github.com",
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: ["appId", "installationId"],
	},
	{
		kind: "pulumi",
		id: "pulumi",
		origin: "https://api.pulumi.com",
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: ["organization"],
	},
	{
		kind: "azure",
		id: "azure",
		origin: "https://management.azure.com",
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: ["subscriptionId", "tenantId"],
	},
	{
		kind: "vercel",
		id: "vercel",
		origin: "https://api.vercel.com",
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: ["teamId"],
	},
	{
		kind: "cloudflare",
		id: "cloudflare",
		origin: "https://api.cloudflare.com",
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: ["accountId"],
	},
	{
		kind: "agent37",
		id: "agent37",
		origin: `https://${AGENT37_API_HOST}`,
		auth: CREDENTIAL_REF,
		capabilities: [],
		requiredSettings: ["workspaceId"],
		httpsOrigins: {
			apiOrigin: AGENT37_API_HOST,
			execOrigin: "sandbox.agent37.app",
		},
	},
] as const satisfies readonly (ConnectorDescriptor<
	string,
	never,
	CredentialRefConnectorAuth
> & {
	readonly kind: string;
	readonly requiredSettings: readonly string[];
	readonly httpsOrigins?: Readonly<Record<string, string>>;
})[];
