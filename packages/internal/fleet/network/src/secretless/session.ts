import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

export type SecretlessFailureReason =
	| "lease-not-open"
	| "target-unreachable"
	| "target-refused"
	| "authentication-failed"
	| "protocol-error";

export class SecretlessSessionError extends Error {
	readonly reason: SecretlessFailureReason;

	constructor(reason: SecretlessFailureReason, message: string) {
		super(message);
		this.name = "SecretlessSessionError";
		this.reason = reason;
	}
}

export type TargetAddress = Readonly<{ host: string; port: number }>;

export function parseTargetUrl(
	targetRef: string,
	schemes: readonly string[],
): URL {
	const expected = schemes.map((scheme) => `${scheme}://`).join(" or ");
	const url = URL.canParse(targetRef) ? new URL(targetRef) : undefined;
	if (url === undefined || !schemes.includes(url.protocol.slice(0, -1)))
		throw new Error(`the secretless target must be a ${expected} URL`);
	if (url.password !== "")
		throw new Error(
			"the secretless target must not contain a password; pass it as credentialMaterial",
		);
	if (url.hostname === "" || url.hash !== "")
		throw new Error("the secretless target must name a host and no fragment");
	return url;
}

export function urlHost(url: URL): string {
	return url.hostname.replace(/^\[(.*)\]$/u, "$1");
}

export async function readExactly(
	stream: Duplex,
	size: number,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const settle = (outcome: () => void) => {
			stream.off("readable", attempt);
			for (const event of ["end", "error", "close"]) stream.off(event, lost);
			outcome();
		};
		const lost = () =>
			settle(() =>
				reject(
					new SecretlessSessionError(
						"protocol-error",
						"the connection closed during the handshake",
					),
				),
			);
		const attempt = () => {
			const chunk: Buffer | null = stream.read(size);
			if (chunk === null) return;
			if (chunk.length === size) settle(() => resolve(chunk));
			else lost();
		};
		stream.on("readable", attempt);
		for (const event of ["end", "error", "close"]) stream.on(event, lost);
		if (stream.destroyed || stream.readableEnded) lost();
		else attempt();
	});
}

export type SessionInput = Readonly<{
	targetRef: string;
	client: Socket | undefined;
	dial: (address: TargetAddress) => Promise<Socket>;
}>;
