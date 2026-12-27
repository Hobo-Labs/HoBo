import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";
import { preflightRelay } from "../owner-device-delivery.js";
import { phoneAccess, phoneServer } from "../relay-phone.js";
import { openPhoneOwner } from "../relay-phone-owner.js";

const folder = "/vercel/phone-control";
const path = folder + "/review.sock";
async function serve(origin: string, revision: string) {
	const cwd = resolve("apps/relay");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, timeout: 15000, encoding: "utf8" }).trim();
	if (
		!/^[0-9a-f]{40}$/.test(revision) ||
		git("rev-parse", "HEAD") !== revision ||
		git("rev-parse", "refs/remotes/origin/main") !== revision ||
		git("remote", "get-url", "origin") !==
			"https://github.com/Hobo-Labs/HoBo.git" ||
		git("status", "--porcelain", "--ignore-submodules=none")
	)
		throw new Error("Check the reviewed release");
	await preflightRelay(cwd, revision);
	const access = phoneAccess();
	const controller = new AbortController();
	const signal = controller.signal;
	const events: string[] = [];
	function report(status: string, code?: string) {
		const reason = code && /^HOBO_[A-Z0-9_]{1,88}$/.test(code) ? code : "";
		events.push([status, reason].filter(Boolean).join(" "));
		if (events.length > 16) events.shift();
	}
	const service = phoneServer({
		origin,
		access,
		revision,
		open: () => {
			report("opening");
			return openPhoneOwner({ origin, revision, cwd, signal, report });
		},
	});
	const control = createServer({ allowHalfOpen: true }, (client) => {
		client.on("error", () => client.destroy());
		client.setTimeout(3000, () => client.destroy());
		client.setEncoding("utf8");
		let command = "";
		client.on("data", (chunk) => {
			command += chunk;
			if (command.length > 64) client.destroy();
		});
		client.on("end", () => {
			if (command === "status")
				client.end(
					JSON.stringify({ revision, pending: access.pending(), events }),
				);
			else if (
				/^approve Phone-[0-9A-F]{12}$/.test(command) &&
				access.approve(command.slice(8))
			) {
				report("approved");
				client.end("approved");
			} else client.end("refused");
		});
	});
	mkdirSync(folder, { mode: 0o700 });
	control.listen(path);
	await once(control, "listening");
	chmodSync(path, 0o600);
	function close() {
		controller.abort();
		service.close();
		service.closeAllConnections();
		control.close();
	}
	process.once("SIGINT", close);
	process.once("SIGTERM", close);
	service.listen(3100, "0.0.0.0");
	await once(service, "listening");
	report("ready");
}
async function main() {
	const [command, first, second, ...extra] = process.argv.slice(2);
	if (command === "serve" && first && second && !extra.length)
		return serve(first, second);
	if (
		(command === "status" && !first) ||
		(command === "approve" && first && !second)
	) {
		const control = createConnection(path);
		control.setTimeout(5000, () => control.destroy());
		await once(control, "connect");
		control.end(first ? command + " " + first : command);
		for await (const data of control) process.stdout.write(data);
		return;
	}
	throw Error("Expected serve, status or approve");
}
main().catch(() => {
	console.error(
		"HoBo could not open the phone control. Verify the sandbox and pinned release.",
	);
	process.exit(1);
});
