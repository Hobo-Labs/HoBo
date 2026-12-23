import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { AwsCredentials } from "@hobo/aws-sigv4";
import type { HttpTransport } from "@hobo/core";

interface Startup {
	readonly endpoint_url: string;
	readonly ca_file: string;
}

function startupRecord(line: string): Startup | undefined {
	try {
		const record: { fields?: Partial<Startup> } = JSON.parse(line);
		const { endpoint_url, ca_file } = record.fields ?? {};
		return endpoint_url && ca_file ? { endpoint_url, ca_file } : undefined;
	} catch {
		return undefined;
	}
}

async function startup(child: ChildProcess): Promise<Startup> {
	if (child.stdout === null) throw new Error("emulator stdout is missing");
	const lines = createInterface({ input: child.stdout });
	const failed = new Promise<never>((_, reject) => {
		child.once("error", reject);
		child.once("exit", (code) =>
			reject(new Error(`AWS Emulator exited before startup (code ${code})`)),
		);
		AbortSignal.timeout(30_000).addEventListener("abort", () =>
			reject(new Error("AWS Emulator startup timed out")),
		);
	});
	const started = (async () => {
		for await (const line of lines) {
			const record = startupRecord(line);
			if (record) return record;
		}
		throw new Error("AWS Emulator closed its log before startup");
	})();
	try {
		return await Promise.race([started, failed]);
	} finally {
		failed.catch(() => undefined);
		started.catch(() => undefined);
		lines.close();
		child.stdout.resume();
	}
}

function rootCredentials(contents: string): AwsCredentials {
	const accessKeyId = /^aws_access_key_id\s*=\s*(\S+)/mu.exec(contents)?.[1];
	const secretAccessKey = /^aws_secret_access_key\s*=\s*(\S+)/mu.exec(
		contents,
	)?.[1];
	if (!accessKeyId || !secretAccessKey)
		throw new Error("AWS Emulator credentials file is invalid");
	return { accessKeyId, secretAccessKey };
}

function loopbackTransport(endpoint: URL, ca: Buffer): HttpTransport {
	return (call) =>
		new Promise((resolve, reject) => {
			const url = new URL(call.url);
			const request = httpsRequest(
				{
					hostname: endpoint.hostname,
					port: endpoint.port,
					servername: "localhost",
					path: `${url.pathname}${url.search}`,
					method: call.method,
					headers: call.headers,
					ca,
					timeout: call.timeoutMs,
				},
				(response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.on("error", reject);
					response.on("end", () =>
						resolve({
							status: response.statusCode ?? 0,
							headers: Object.fromEntries(
								Object.entries(response.headers).map(([name, value]) => [
									name,
									[value ?? ""].flat().join(", "),
								]),
							),
							body: Buffer.concat(chunks).toString("utf8"),
						}),
					);
				},
			);
			request.on("error", reject);
			request.on("timeout", () =>
				request.destroy(new Error("emulator request timed out")),
			);
			request.end(call.body);
		});
}

export async function startAwsEmulator(home: string) {
	const child = spawn(
		process.env.HOBO_AWS_EMULATOR_BIN ?? "aws-emulator",
		[
			"--bind",
			"127.0.0.1",
			"--port",
			"0",
			"--auth",
			"on",
			"--telemetry",
			"off",
			"--idle-timeout",
			"120",
		],
		{
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, HOME: home, RUST_LOG: "info" },
		},
	);
	const close = async () => {
		if (
			child.pid === undefined ||
			child.exitCode !== null ||
			child.signalCode !== null
		)
			return;
		const exited = once(child, "exit");
		child.kill("SIGTERM");
		await exited;
	};
	try {
		const { endpoint_url, ca_file } = await startup(child);
		const endpoint = new URL(endpoint_url);
		if (endpoint.protocol !== "https:" || endpoint.hostname !== "127.0.0.1")
			throw new Error("AWS Emulator is not on an HTTPS loopback endpoint");
		return {
			credentials: rootCredentials(
				readFileSync(join(dirname(ca_file), "emulator_credentials"), "utf8"),
			),
			transport: loopbackTransport(endpoint, readFileSync(ca_file)),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
