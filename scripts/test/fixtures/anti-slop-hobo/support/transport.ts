export interface HttpReply {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly body: string;
}

export type HttpTransport = (call: {
	url: string;
	method: string;
}) => Promise<HttpReply | Response>;
