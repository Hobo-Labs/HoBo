import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { repoPath } from "@hobo/repo-root";
import { onTestFinished } from "vitest";

export const KEYED = "keyed-order";
export const UNKEYED = "unkeyed-order";

export const GENERATED_APP_NODE_ARGS: readonly string[] = [
	"--import",
	repoPath(import.meta.url, "scripts/lib/ts-loader.mts"),
	"--import",
	repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
];

export async function effectSink() {
	const deliveries: { order: string; pid: number }[] = [];
	const unanswered: ServerResponse[] = [];
	const claimants: ServerResponse[] = [];
	let answering = false;
	const arrivals = new Map<number, PromiseWithResolvers<void>>();
	const arrival = (count: number) => {
		const known = arrivals.get(count) ?? Promise.withResolvers<void>();
		arrivals.set(count, known);
		return known;
	};
	const server = createServer(async (request, response) => {
		if (request.url === "/claim") {
			claimants.push(response);
			if (claimants.length >= 2)
				for (const claimant of claimants) claimant.end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += String(chunk);
		deliveries.push(JSON.parse(body));
		if (answering) response.end("applied");
		else unanswered.push(response);
		arrival(deliveries.length).resolve();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		deliveries,
		delivered: (count: number) => arrival(count).promise,
		answer() {
			answering = true;
			for (const response of unanswered.splice(0)) response.end("applied");
		},
		pidsOf: (order: string) =>
			deliveries.filter((d) => d.order === order).map(({ pid }) => pid),
	};
}

export function startHost(
	root: string,
	sink: string,
	role: "hold" | "run" | "sweep" | "settle",
	clockAheadMs = 0,
) {
	const child = spawn(
		process.execPath,
		[
			...GENERATED_APP_NODE_ARGS,
			join(root, "host.ts"),
			role,
			sink,
			String(clockAheadMs),
		],
		{ cwd: root, stdio: ["ignore", "pipe", "pipe"] },
	);
	onTestFinished(() => void child.kill("SIGKILL"));
	const lines: string[] = [];
	let stderr = "";
	const swept = Promise.withResolvers<void>();
	const lostClaim = Promise.withResolvers<void>();
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	createInterface({ input: child.stdout }).on("line", (line) => {
		lines.push(line);
		if (line === "swept") swept.resolve();
		if (line === "claim-taken") lostClaim.resolve();
	});
	const closed = once(child, "close");
	void closed.then(() => swept.reject(new Error(`${role} ended: ${stderr}`)));
	swept.promise.catch(() => undefined);
	return {
		pid: child.pid,
		swept: swept.promise,
		lostClaim: lostClaim.promise,
		async kill() {
			child.kill("SIGKILL");
			await closed;
			return child.signalCode;
		},
		async finish() {
			await closed;
			if (child.exitCode !== 0) throw new Error(`${role} failed: ${stderr}`);
			return lines;
		},
	};
}

export const HOST_SOURCE = `import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { configureGeneratedRuntime, createGeneratedRuntime } from "./src/_generated/api-tree.js";
import { registerWorkflow, runWorkflow, type GeneratedWorkflowName } from "./src/_generated/workflows.js";
const [role, sink = "", clockAheadMs] = process.argv.slice(2);
const systemNow = Date.now;
Date.now = () => systemNow() + Number(clockAheadMs);
const journal = createRuntimeLocalEventStore({dataDir:join(process.cwd(),".state")});
const store: typeof journal = role !== "sweep" ? journal : {...journal, async append(streamId, events, options) {
  if (!events.some(event => event.type === "run.ExecutionClaimed")) return journal.append(streamId,events,options);
  await fetch(sink+"/claim",{method:"POST"});
  const appended = await journal.append(streamId,events,options);
  console.log(appended.appended.length > 0 ? "claim-recorded" : "claim-taken");
  return appended;
}};
const runtime = createGeneratedRuntime({store,tenant:"tenant-a",project:"project-a"});
configureGeneratedRuntime(runtime);
async function deliver(order: unknown) {
  const response = await fetch(sink,{method:"POST",body:JSON.stringify({order,pid:process.pid})});
  return response.text();
}
registerWorkflow("ticket.triage",deliver,{idempotent:true});
registerWorkflow("incident.restore",deliver);
const orders: readonly (readonly [GeneratedWorkflowName, string])[] = [["ticket.triage","${KEYED}"],["incident.restore","${UNKEYED}"]];
async function report() {
  for (const [name, order] of orders) {
    const outcome = await runWorkflow(name,order,order).then(run => String(run.result), (error: Error) => error.name);
    console.log(order+":"+outcome);
  }
}
if (role === "hold") await Promise.all(orders.map(([name, order]) => runWorkflow(name,order,order)));
else if (role === "sweep") {
  const events = new Set<string>();
  const sweeper = runtime.createWorkflowSweeper({onEvent: event => {
    const seen = event.kind+":"+String(event.runId).split("/").at(-1);
    if (!events.has(seen)) console.log(seen);
    events.add(seen);
  }});
  for (let sweep = 0; sweep < 3; sweep++) { await sweeper.sweep(); await pause(20); }
  console.log("swept");
  const stop = sweeper.start(20);
  while ((await runtime.inspectWorkflow("ticket.triage","${KEYED}")).state !== "completed") await pause(20);
  await stop();
  for (const [name, order] of orders) console.log(order+":"+(await runtime.inspectWorkflow(name,order)).state);
} else {
  if (role === "settle") await runtime.settleWorkflow("incident.restore","${UNKEYED}",0,{kind:"completed",result:"settled"});
  await report();
}
runtime.close();
store.close();
`;
