declare module "provider-sdk" {
	interface ActorHandle {
		fetch(path: string, init: RequestInit): Promise<Response>;
	}
	interface SdkClient {
		readonly store: { getForId(id: string): ActorHandle };
	}
	export function createClient(options: { endpoint: string }): SdkClient;
	export function setupTest(): Promise<{ client: SdkClient }>;
	export function respond(body: string): Response;
}
