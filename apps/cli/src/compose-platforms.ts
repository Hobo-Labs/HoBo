import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

export type ComposePlatform = "coolify" | "dokploy";

const titles = { coolify: "Coolify", dokploy: "Dokploy" } as const;

const managedLabels = {
	coolify:
		/^coolify\.(?:managed|version|type|name|resourceName|projectName|serviceName|environmentName|pullRequestId|(?:application|service|database)(?:Id|Uuid)|service\.sub(?:Id|Uuid|Type|Name)|database\.subType)$/iu,
	dokploy:
		/^dokploy\.(?:(?:organization|project|environment|application)\.id|project|environment|application|service)$/iu,
} as const;

const platformNetworks = new Map<string, ComposePlatform>([
	["coolify", "coolify"],
	["coolify-overlay", "coolify"],
	["dokploy-network", "dokploy"],
]);

const generatedCredential =
	/^SERVICE_(?:USER|LOWERCASEUSER|PASSWORD|PASSWORDWITHSYMBOLS|BASE64|REALBASE64|HEX_(?:32|64|128)|SUPABASEANON|SUPABASESERVICE)_/u;
const generatedAddress = /^SERVICE_(?:FQDN|URL)_/u;
const injectedVariable =
	/^COOLIFY_(?:RESOURCE_UUID|CONTAINER_NAME|BRANCH|URL|FQDN|APP_NAME|PROJECT_NAME|ENVIRONMENT_NAME|SERVER_IP)$/u;
const distinctiveVariable =
	/^SERVICE_(?:FQDN|LOWERCASEUSER|PASSWORDWITHSYMBOLS|REALBASE64|SUPABASEANON|SUPABASESERVICE|PASSWORD_64|BASE64_(?:32|64|128)|HEX_(?:32|64|128))_/u;

export function labelPlatform(label: string): ComposePlatform | undefined {
	return /^coolify\./iu.test(label)
		? "coolify"
		: /^dokploy\./iu.test(label)
			? "dokploy"
			: undefined;
}

export function unsupportedLabelReason(label: string): string | undefined {
	const platform = labelPlatform(label);
	return platform && !managedLabels[platform].test(label)
		? `This review does not recognize this ${titles[platform]} label. Find out what it does, recreate that behavior at the destination and remove the label, then export and inspect again.`
		: undefined;
}

export function networkPlatform(
	name: string,
	declaration: JsonObject,
): ComposePlatform | undefined {
	return platformNetworks.get(
		isJsonString(declaration.name) ? declaration.name : name,
	);
}

export function networkReason(platform: ComposePlatform): string {
	return `${titles[platform]} supplies this network and its proxy on the source server. Replace it with a network and route at the destination before apply.`;
}

export function mountPlatform(
	mounts: readonly JsonValue[],
): ComposePlatform | undefined {
	for (const mount of mounts) {
		if (!isJsonObject(mount)) continue;
		if (
			Object.hasOwn(mount, "is_directory") ||
			Object.hasOwn(mount, "isDirectory")
		)
			return "coolify";
		if (!isJsonString(mount.source)) continue;
		if (mount.source.startsWith("/data/coolify/")) return "coolify";
		if (mount.source.startsWith("/etc/dokploy/")) return "dokploy";
	}
	return undefined;
}

export function keepsPlatformFiles(mounts: readonly JsonValue[]): boolean {
	return (
		mountPlatform(mounts) !== undefined ||
		mounts.some(
			(mount) =>
				isJsonObject(mount) &&
				isJsonString(mount.source) &&
				/^\.\.?(?:\/|$)/u.test(mount.source),
		)
	);
}

const hostPath = /^(?:[/~]|\.\.?(?:\/|$))|\$\{?[a-z_]/iu;
const systemPath =
	/\.sock\}?$|^\/(?:dev|proc|sys)(?:\/|$)|^\/etc\/(?:localtime|timezone)$/u;

function hostPathAccess(mount: JsonValue): "read" | "write" | undefined {
	if (isJsonString(mount)) {
		const [source = "", target, mode = ""] =
			mount.match(/(?:\$\{[^}]*\}|[^:])+/gu) ?? [];
		if (
			target === undefined ||
			!hostPath.test(source) ||
			systemPath.test(source)
		)
			return undefined;
		return mode.split(",").includes("ro") ? "read" : "write";
	}
	if (!isJsonObject(mount) || mount.type === "image") return undefined;
	const source = isJsonString(mount.source) ? mount.source : "";
	if (
		(mount.type !== "bind" && !hostPath.test(source)) ||
		systemPath.test(source)
	)
		return undefined;
	return mount.read_only === true ? "read" : "write";
}

export function writesHostPath(mounts: readonly JsonValue[]): boolean {
	return mounts.some((mount) => hostPathAccess(mount) === "write");
}

export function readsHostPath(mounts: readonly JsonValue[]): boolean {
	return mounts.some((mount) => hostPathAccess(mount) === "read");
}

export const hostFileReason =
	"This service reads a path on the source host, which the export does not include. It can hold a certificate, a key, configuration or data that another service writes. An owner must move it privately and replace the mount, then export and inspect again.";

export const hostPathReason =
	"This service can write to storage that the export does not describe: a path on the source host, or a location named by a variable. An owner must stop writes, copy every host path this service mounts separately and replace each mount with a named volume, then export and inspect again.";

export function hostFolderReason(platform: ComposePlatform): string {
	return `${titles[platform]} keeps files for this service in a folder on the source server. An owner must stop writes, copy every host path this service mounts separately and replace each mount with a named volume, then export and inspect again.`;
}

export function isInjectedVariable(name: string): boolean {
	return injectedVariable.test(name);
}

export function hasCoolifyVariables(unset: ReadonlySet<string>): boolean {
	return [...unset].some(
		(name) =>
			injectedVariable.test(name) ||
			distinctiveVariable.test(name) ||
			(name.startsWith("SERVICE_USER_") &&
				unset.has(name.replace("SERVICE_USER_", "SERVICE_PASSWORD_"))),
	);
}

export function generatedVariableReason(name: string): string | undefined {
	return generatedCredential.test(name)
		? "Coolify generated this value. An owner must move the existing value privately to the destination secret store before apply. A new value may not open existing data."
		: generatedAddress.test(name)
			? "Coolify generates this address. Set the destination address for this service before apply."
			: undefined;
}

export const possibleCoolifyVariableReason =
	"The export has no value for this variable, and Coolify generates variables with names like this. If Coolify runs this app, inspect again with source=coolify and keep the existing value, because a new value may not open existing data. If not, inspect again with source=compose.";

export function isServiceAddress(setting: string, service: string): boolean {
	const name = service.toUpperCase().replace(/[-.]/gu, "_");
	const address = generatedAddress.exec(setting);
	if (!address) return false;
	const target = setting.slice(address[0].length);
	return target === name || target.replace(/_\d+$/u, "") === name;
}

export interface SharedVariable {
	readonly name: string;
	readonly platform: ComposePlatform;
	readonly reserved: boolean;
	readonly escaped: boolean;
}

export function sharedVariables(text: string): SharedVariable[] {
	return [...text.matchAll(/(\$*)\{\{\s*([^{}]*?)\s*\}\}/gu)].flatMap(
		([, dollar = "", name = ""]): SharedVariable[] => {
			if (dollar)
				return [
					{
						name,
						platform: "dokploy",
						reserved: /^(?:project|environment|vault)\./u.test(name),
						escaped: dollar.length % 2 === 0,
					},
				];
			return /^(?:team|project|environment|server|vault)\./u.test(name)
				? [{ name, platform: "coolify", reserved: false, escaped: false }]
				: [];
		},
	);
}

export function sharedVariableReason(platform: ComposePlatform): string {
	return `${titles[platform]} fills in this shared variable on the source server. An owner must set it at the destination and replace the reference, then export and inspect again.`;
}

export function unresolvedTemplateReason(platform: ComposePlatform): string {
	return platform === "dokploy"
		? "Compose cannot read this reference. If Dokploy runs this app, inspect again with source=dokploy. If not, replace the reference, then export and inspect again."
		: "This setting looks like a shared variable that Coolify fills in. If Coolify runs this app, inspect again with source=coolify. If the text is meant literally, inspect again with source=compose.";
}
