export type HttpTransport = (request: {
	method: string;
	url: string;
}) => Promise<{
	status: number;
	headers: Record<string, string>;
	body: string;
}>;

export function pactBackedTransport(): HttpTransport {
	return async () => ({ status: 200, headers: {}, body: "{}" });
}
