export interface AuthMdConnectorAuth {
	readonly protocol: "auth.md";
	readonly discovery: string;
}

export interface CredentialRefConnectorAuth {
	readonly protocol: "credential-ref";
}

export type ConnectorAuth = AuthMdConnectorAuth | CredentialRefConnectorAuth;

export interface ConnectorDescriptor<
	Id extends string = string,
	Capability extends string = string,
	Auth extends ConnectorAuth = ConnectorAuth,
	Origin extends string | null = string | null,
> {
	readonly id: Id;
	readonly origin: Origin;
	readonly auth: Auth;
	readonly capabilities: readonly Capability[];
}
