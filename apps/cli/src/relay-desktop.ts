import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { relayProjectDirFor } from "./ci-up-relay.js";
import { freePort } from "./free-port.js";
import { OwnerDeviceFailure, ownerFailure } from "./owner-device-failure.js";
import { runOwnerDevice } from "./owner-device-session.js";

interface Desktop {
	args: readonly string[];
	interactive: boolean;
	signal: AbortSignal;
	open: (url: string) => void;
	emit: (line: string) => void;
}

async function mainRevision(cwd: string, signal: AbortSignal) {
	const { stdout } = await promisify(execFile)(
		"git",
		["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"],
		{ cwd, signal, timeout: 15000 },
	);
	return stdout.trim();
}

export async function runRelayDesktop(
	desktop: Desktop,
	run = runOwnerDevice,
	resolveRevision = mainRevision,
) {
	const { args, signal, emit } = desktop;
	if (!desktop.interactive) {
		emit("Open a private terminal on the desktop that will run HoBo.");
		return 1;
	}
	const reuse = args.length === 1 && args[0] === "--reuse-only";
	if (args.length && !reuse) {
		emit("Usage: pnpm -C apps/cli run relay:desktop [--reuse-only]");
		return 1;
	}
	let checking = true;
	try {
		const cwd = relayProjectDirFor(dirname(import.meta.dirname));
		if (!cwd) throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
		const revision = await resolveRevision(cwd, signal);
		checking = false;
		const port = await freePort("127.0.0.1");
		const options: Parameters<typeof runOwnerDevice>[0] = {
			cwd,
			revision,
			port,
			origin: `http://127.0.0.1:${port}`,
			localDesktop: true,
			browserOpenTimeoutMs: 60_000,
			privatePreview: true,
			signal,
			invite(url) {
				emit(
					`Review main @ ${revision} in the browser on this desktop. Keep this terminal open.`,
				);
				try {
					desktop.open(url);
				} catch {
					throw new OwnerDeviceFailure("HOBO_OWNER_BROWSER_UNAVAILABLE");
				}
			},
			announce() {},
			report(status) {
				emit(`HoBo relay · ${status}`);
			},
		};
		if (reuse) options.storePolicy = "reuse-only";
		const receipts = await run(options);
		if (
			receipts.length !== 2 ||
			!receipts.every((item) => item.ok && item.code === "HOBO_CI_DEPLOYED")
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_DELIVERY_UNCERTAIN");
		emit("HoBo verified preview and production for the same build.");
		return 0;
	} catch (error) {
		const failure = ownerFailure(
			error instanceof Error ? error : undefined,
			checking ? "HOBO_OWNER_CHECKOUT_CHANGED" : "HOBO_OWNER_OPERATION_FAILED",
		);
		emit(`${failure.message} (${failure.code})`);
		return 1;
	}
}
