import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Pair = Readonly<{ cert: string; key: string }>;

export function selfSigned(name: string, extension: string): Pair {
	const directory = mkdtempSync(join(tmpdir(), "hobo-management-tls-"));
	const key = join(directory, "pair.key");
	const cert = join(directory, "pair.crt");
	try {
		execFileSync(
			"openssl",
			[
				...["req", "-x509", "-nodes", "-days", "1"],
				...["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"],
				...["-subj", `/CN=${name}`, "-addext", extension],
				...["-keyout", key, "-out", cert],
			],
			{ stdio: "ignore" },
		);
		return {
			cert: readFileSync(cert, "utf8"),
			key: readFileSync(key, "utf8"),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export async function listen(server: Server): Promise<number> {
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	const address = server.address();
	if (!(address instanceof Object)) throw new Error("Expected a TCP listener");
	return address.port;
}

export async function close(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((done) => server.close(() => done()));
}
