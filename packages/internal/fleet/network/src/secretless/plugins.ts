import type { Duplex } from "node:stream";
import { createExtensionRegistry } from "@hobo/core";
import { postgresPlugin } from "./postgres.js";
import type { SecretlessFailureReason, SessionInput } from "./session.js";
import { tcpPlugin } from "./tcp.js";

export type SecretlessProtocolId = "postgres" | "tcp" | (string & {});

type ProtocolPluginBase = Readonly<{
	id: SecretlessProtocolId;
	checkTarget: (targetRef: string) => void;
	refusal?: (reason: SecretlessFailureReason) => Buffer;
}>;

export type CredentialedProtocolPlugin = ProtocolPluginBase &
	Readonly<{
		credential: "required";
		openSession: (
			input: SessionInput & Readonly<{ credentialMaterial: string }>,
		) => Promise<Duplex | null>;
	}>;

export type OpenProtocolPlugin = ProtocolPluginBase &
	Readonly<{
		credential: "none";
		openSession: (input: SessionInput) => Promise<Duplex | null>;
	}>;

export type ProtocolPlugin = CredentialedProtocolPlugin | OpenProtocolPlugin;

const DEFAULT_PLUGINS: readonly ProtocolPlugin[] = Object.freeze([
	postgresPlugin,
	tcpPlugin,
]);

export interface ProtocolPluginRegistry {
	get: (id: string) => ProtocolPlugin | undefined;
	list: () => readonly ProtocolPlugin[];
	register: (plugin: ProtocolPlugin) => void;
}

export function createPluginRegistry(
	extra: readonly ProtocolPlugin[] = [],
): ProtocolPluginRegistry {
	const plugins = createExtensionRegistry<ProtocolPlugin>(
		"hobo.secretless-protocol/v1",
		[...DEFAULT_PLUGINS, ...extra].map((plugin) => [plugin.id, plugin]),
		{ duplicates: "throw", order: "registration" },
	);
	return {
		get: plugins.get,
		list: () => Object.freeze(plugins.list().map(({ extension }) => extension)),
		register: (plugin) => plugins.register(plugin.id, plugin),
	};
}
