import {
	platformCandidates,
	sandboxSettings,
	selectSandboxDrivers,
} from "../../src/sandbox/index.js";

const [image = "", cacheDir = ""] = process.argv.slice(2);
const settings = {
	...sandboxSettings(process.env, process.geteuid?.() ?? 0),
	cacheDir,
};
const [driver] = await selectSandboxDrivers(
	await platformCandidates(process.platform, () => undefined, settings),
	undefined,
);
if (driver === undefined) throw new Error("no sandbox driver on this host");
const sandbox = await driver.create({
	orderId: "killed",
	image,
	limits: { memoryMb: 128, cpus: 1, pids: 64, diskMb: 32 },
	egressProxyUrl: "http://127.0.0.1:9",
	readOnlyMounts: [],
	hostDocker: false,
	fence: async () => true,
});
await sandbox.exec({
	argv: ["sh", "-c", "echo running; sleep 1000"],
	env: { JOB_DATA: "left-behind" },
	signal: new AbortController().signal,
	onOutput: (chunk) => process.stdout.write(chunk),
});
