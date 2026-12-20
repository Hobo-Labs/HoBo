export interface DeploymentRecords {
	readonly read: (
		projectDir: string,
		deploymentId: string,
	) => Promise<{ readonly records: readonly { readonly mode: string }[] }>;
}
