import { spawnSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromJson, toJson } from "@bufbuild/protobuf";
import { repoPath } from "@hobo/repo-root";
import { describe, expect, it, onTestFinished } from "vitest";
import { GeneratedResourceSnapshotSchema } from "../src/_generated/project_codegen_pb.js";
import { writeFixtureProject } from "../src/fixture.js";
import { runCodegen } from "../src/run-codegen.js";
import {
	CLAIMS_SOURCE,
	effectSink,
	GENERATED_APP_NODE_ARGS,
	HOST_SOURCE,
	KEYED,
	startHost,
	UNKEYED,
} from "./support/generated-hosts.js";
import { checkProject } from "./support/typescript-project.js";

const LEASE_LAPSED_MS = 360_000;

async function buildApp(
	root: string,
	entry: string,
	source: string,
): Promise<void> {
	const written = await runCodegen({ projectRoot: root, check: false });
	await expect(
		runCodegen({ projectRoot: root, check: true }),
	).resolves.toMatchObject({ mode: "check" });
	await writeFile(join(root, "package.json"), '{"type":"module"}');
	await mkdir(join(root, "node_modules/@hobo"), { recursive: true });
	for (const [name, path] of [
		["core", "packages/internal/core/kernel"],
		["runtime-core", "packages/internal/runtime/core"],
		["runtime-local", "packages/internal/runtime/local"],
	] as const) {
		await symlink(
			repoPath(import.meta.url, path),
			join(root, "node_modules/@hobo", name),
			"dir",
		);
	}
	await symlink(
		repoPath(import.meta.url, "node_modules/@types"),
		join(root, "node_modules/@types"),
		"dir",
	);
	await writeFile(join(root, entry), source);
	const files = written.written
		.filter((path) => path.endsWith(".ts"))
		.map((path) => join(root, path));
	files.push(join(root, entry));
	await checkProject(root, files, {
		noEmit: true,
		types: ["node"],
		skipLibCheck: false,
	});
}

describe("generated executable API on the existing durable runtime", () => {
	it("compiles, persists resources, delivers subscriptions, dispatches handlers and resumes workflows after reopen", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-generated-execution-"));
		try {
			await writeFixtureProject(root);
			const resourceFile = join(root, ".hobo/sources/zod/resources.json");
			const resourceMetadata = JSON.parse(await readFile(resourceFile, "utf8"));
			resourceMetadata.resources.ticket.fields.details = {
				type: "object",
				fields: {
					tags: { type: "array", items: { type: "string" } },
					active: { type: "boolean" },
				},
			};
			await writeFile(resourceFile, JSON.stringify(resourceMetadata));
			const bindleFile = join(root, "hobo.bindle.json");
			const bindleMetadata = JSON.parse(await readFile(bindleFile, "utf8"));
			bindleMetadata.bindles[0].workflows.push("a/b", "a");
			bindleMetadata.bindles[0].steps = [
				"ticket.validate",
				"ticket.enrich",
				"ticket.invalid",
			];
			await writeFile(bindleFile, JSON.stringify(bindleMetadata));
			await buildApp(root, "exercise.ts", harness);
			const result = spawnSync(
				process.execPath,
				[...GENERATED_APP_NODE_ARGS, join(root, "exercise.ts")],
				{ cwd: root, encoding: "utf8", timeout: 30_000 },
			);
			expect(result.error?.message).toBeUndefined();
			expect(result.stderr).not.toContain("Error");
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("DURABLE_GENERATED_API_PASS");
			const snapshotLine = result.stdout
				.split("\n")
				.find((line) => line.startsWith("RESOURCE_SNAPSHOT:"));
			expect(snapshotLine).toBeDefined();
			if (!snapshotLine)
				throw new Error("Execution did not expose its persisted snapshot");
			const snapshot = JSON.parse(
				snapshotLine.slice("RESOURCE_SNAPSHOT:".length),
			);
			const wire = fromJson(GeneratedResourceSnapshotSchema, snapshot);
			expect(toJson(GeneratedResourceSnapshotSchema, wire)).toEqual(snapshot);
			expect(() =>
				fromJson(GeneratedResourceSnapshotSchema, { entries: [] }),
			).toThrow();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 45_000);

	it("recovers the runs of a killed host once and leaves an unkeyed effect in doubt", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-generated-kill-"));
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		await writeFixtureProject(root);
		await buildApp(root, "host.ts", HOST_SOURCE);
		const sink = await effectSink();
		const holder = startHost(root, sink.url, "hold");
		await sink.delivered(2);

		const refused = startHost(root, sink.url, "run").finish();
		const repeated = sink.delivered(3).then(() => "an effect was repeated");
		expect(await Promise.race([refused, repeated])).toEqual([
			`${KEYED}:WorkflowRunClaimed`,
			`${UNKEYED}:WorkflowRunClaimed`,
		]);
		expect(sink.deliveries).toHaveLength(2);
		expect(await holder.kill()).toBe("SIGKILL");

		const survivors = [1, 2].map(() =>
			startHost(root, sink.url, "sweep", LEASE_LAPSED_MS),
		);
		await Promise.all([
			sink.delivered(3),
			...survivors.map(({ swept }) => swept),
		]);
		await Promise.race([
			sink.delivered(4),
			...survivors.map(({ lostClaim }) => lostClaim),
		]);
		sink.answer();
		const reports = await Promise.all(survivors.map((host) => host.finish()));

		expect(reports.flat()).toContain(`woken:${KEYED}`);
		for (const report of reports) {
			expect(report).toContain(`in-doubt:${UNKEYED}`);
			expect(report).toContain(`${KEYED}:completed`);
			expect(report).toContain(`${UNKEYED}:in-doubt`);
		}
		const [first, second, ...more] = sink.pidsOf(KEYED);
		expect(first).toBe(holder.pid);
		expect(survivors.map(({ pid }) => pid)).toContain(second);
		expect(more).toEqual([]);
		expect(sink.pidsOf(UNKEYED)).toEqual([holder.pid]);

		expect(
			await startHost(root, sink.url, "run", LEASE_LAPSED_MS).finish(),
		).toEqual([`${KEYED}:applied`, `${UNKEYED}:WorkflowInDoubt`]);
		expect(
			await startHost(root, sink.url, "settle", LEASE_LAPSED_MS).finish(),
		).toEqual([`${KEYED}:applied`, `${UNKEYED}:settled`]);
		expect(sink.deliveries).toHaveLength(3);
	}, 60_000);

	it.each([
		["tells the caller that loses a claim who holds the run", "race"],
		["accepts its own write when the store answers a retry", "retry"],
	])(
		"%s",
		async (_, scenario) => {
			const root = await mkdtemp(join(tmpdir(), "hobo-generated-claim-"));
			onTestFinished(() => rm(root, { recursive: true, force: true }));
			await writeFixtureProject(root);
			await buildApp(root, "claims.ts", CLAIMS_SOURCE);
			const result = spawnSync(
				process.execPath,
				[...GENERATED_APP_NODE_ARGS, join(root, "claims.ts"), scenario],
				{ cwd: root, encoding: "utf8", timeout: 30_000 },
			);
			expect(result.stderr).not.toContain("Error");
			expect(result.stdout.trim()).toBe("claims hold");
			expect(result.status).toBe(0);
		},
		45_000,
	);
});

const harness = `import assert from "node:assert/strict";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { api, configureGeneratedRuntime, createGeneratedRuntime } from "./src/_generated/api-tree.js";
import { useTicketQuery, useTicketSubscription } from "./src/_generated/hooks.js";
import { registerStep, invokeStep } from "./src/_generated/steps.js";
import { registerWorkflow, runWorkflow } from "./src/_generated/workflows.js";
const dataDir = join(process.cwd(), ".state");
let store = createRuntimeLocalEventStore({dataDir});
let runtime = createGeneratedRuntime({store,tenant:"tenant-a",project:"project-a"});
let unconfigure = configureGeneratedRuntime(runtime);
const ticket = {id:"t-1",title:"first",priority:"normal" as const, details:{tags:["new"],active:true}};
const observed: string[] = [];
const unsubscribe = useTicketSubscription(value => {observed.push(value.title);});
await api.resources.ticket.put(ticket.id,ticket);
for(let attempt=0;observed.length===0 && attempt<100;attempt++) await new Promise(resolve=>setTimeout(resolve,5));
assert.deepEqual(await useTicketQuery(),[ticket]);
assert.deepEqual(observed,["first"]);
assert.deepEqual(await api.resources.ticket.get("t-1"),ticket);
assert.equal((await useTicketQuery({limit:0})).length,0);
const sparseTags: string[] = [];
sparseTags.length = 1;
await assert.rejects(()=>api.resources.ticket.put("sparse",{...ticket,details:{...ticket.details,tags:sparseTags}}),/sparse arrays/);
assert.equal(store.getStreamHead?.("generated/tenant-a/project-a/support/resource/ticket")?.revision,1);
assert.deepEqual(await useTicketQuery(),[ticket]);
// @ts-expect-error Deliberately send a runtime-invalid enum across the generated parser boundary.
await assert.rejects(()=>api.resources.ticket.put("invalid",{...ticket,priority:"not-an-enum"}));
assert.equal((await useTicketQuery()).length,1);
unsubscribe();
await api.resources.ticket.put("t-2",{...ticket,id:"t-2",title:"second"});
await new Promise(resolve=>setTimeout(resolve,10));
assert.deepEqual(observed,["first"]);
const resourceStream = "generated/tenant-a/project-a/support/resource/ticket";
const snapshot = await store.loadSnapshot<unknown>(resourceStream);
assert.ok(snapshot);
assert.equal(snapshot.seq,2);
assert.deepEqual(snapshot.state,{values:{"t-1":ticket,"t-2":{...ticket,id:"t-2",title:"second"}}});
console.log("RESOURCE_SNAPSHOT:"+JSON.stringify(snapshot.state));
let effects = 0;
registerStep("ticket.validate", input => {effects++;return {...input,title:input.title+":validated"};});
registerStep("ticket.enrich", input => {effects++;return {...input,details:{...input.details,tags:[...input.details.tags,"enriched"]}};});
assert.equal((await invokeStep("ticket.validate",ticket)).title,"first:validated");
// @ts-expect-error Runtime test verifies an implementation that violates its output contract is rejected.
registerStep("ticket.invalid", input => ({...input,title:42}));
const beforeInvalid = (await useTicketQuery()).length;
await assert.rejects(()=>invokeStep("ticket.invalid",ticket));
assert.equal((await useTicketQuery()).length,beforeInvalid);
registerWorkflow("ticket.triage",["ticket.validate","ticket.enrich"]);
const first = await runWorkflow("ticket.triage",ticket,"stable-run");
assert.deepEqual(first.result,{...ticket,title:"first:validated",details:{tags:["new","enriched"],active:true}});
assert.equal(effects,3);
await assert.rejects(()=>invokeStep("unregistered" as "ticket.validate",ticket));
await assert.rejects(()=>runWorkflow("incident.restore","input"));
registerWorkflow("a/b", input => String(input)+":first");
registerWorkflow("a", input => String(input)+":second");
assert.equal((await runWorkflow("a/b","one","c")).result,"one:first");
assert.equal((await runWorkflow("a","two","b/c")).result,"two:second");
const legacyStream = "run/generated/tenant-a/project-a/support/a%2Fb/legacy-args";
await store.append(legacyStream,[
  {type:"run.Started",v:1,data:{seed:"legacy",workflowName:"a/b",args:null}},
  {type:"run.Completed",v:1,data:{result:"from-journal"}},
],{expectedSeq:0,actor:{kind:"service",id:"legacy"},tenant:"tenant-a",project:"project-a"});
assert.equal((await runWorkflow("a/b",null,"legacy-args")).result,"from-journal");
const third = {...ticket,id:"t-3",title:"third"};
const changed = {...ticket,id:"t-2",title:"updated from tail"};
await store.append(resourceStream,[
  {type:"generated.ResourcePut",v:1,data:{key:"t-3",value:third}},
  {type:"generated.ResourceRemoved",v:1,data:{key:"t-1"}},
  {type:"generated.ResourcePut",v:1,data:{key:"t-2",value:changed}},
],{expectedSeq:2,actor:{kind:"service",id:"tail-writer"},tenant:"tenant-a",project:"project-a"});
assert.equal((await store.loadSnapshot(resourceStream))?.seq,2);
runtime.close();unconfigure();store.close();
store = createRuntimeLocalEventStore({dataDir});
const reopenedStore = store;
const resourceReads: (number | undefined)[] = [];
let snapshotLoads = 0;
const observedStore = {...store,
  read(streamId: string, fromSeq?: number) { if(streamId === resourceStream) resourceReads.push(fromSeq); return reopenedStore.read(streamId,fromSeq); },
  async loadSnapshot<S>(streamId: string) { if(streamId === resourceStream) snapshotLoads++; return reopenedStore.loadSnapshot<S>(streamId); },
};
runtime = createGeneratedRuntime({store:observedStore,tenant:"tenant-a",project:"project-a"});
unconfigure = configureGeneratedRuntime(runtime);
assert.deepEqual(await useTicketQuery(),[changed,third]);
assert.ok(snapshotLoads > 0);
assert.deepEqual(resourceReads,[3]);
assert.equal(await api.resources.ticket.get("t-1"),undefined);
assert.deepEqual(await api.resources.ticket.get("t-2"),changed);
await store.snapshot(resourceStream,{values:{bad:{...ticket,title:42}}},5);
await assert.rejects(()=>useTicketQuery(),/title/);
assert.equal(store.getStreamHead?.(resourceStream)?.revision,5);
await store.snapshot(resourceStream,{values:{"t-2":changed,"t-3":third}},5);
assert.deepEqual(await useTicketQuery(),[changed,third]);
registerStep("ticket.validate",()=>{throw new Error("completed effect re-executed");});
registerStep("ticket.enrich",()=>{throw new Error("completed effect re-executed");});
registerWorkflow("ticket.triage",["ticket.validate","ticket.enrich"]);
const workflowStream = "run/generated/tenant-a/project-a/support/ticket.triage/stable-run";
const workflowRevision = store.getStreamHead?.(workflowStream)?.revision;
assert.ok(workflowRevision);
const resumed = await runWorkflow("ticket.triage",ticket,"stable-run");
assert.deepEqual(resumed.result,first.result);
assert.equal(store.getStreamHead?.(workflowStream)?.revision,workflowRevision);
await assert.rejects(()=>runWorkflow("ticket.triage",{...ticket,title:"changed-input"},"stable-run"),/different input/);
assert.equal(await api.resources.ticket.remove("t-2"),true);
assert.equal(await api.resources.ticket.remove("t-2"),false);
assert.deepEqual(await useTicketQuery(),[third]);
assert.deepEqual((await store.loadSnapshot(resourceStream))?.state,{values:{"t-3":third}});
const anotherTenant = createGeneratedRuntime({store,tenant:"tenant-b",project:"project-a"});
assert.deepEqual(await anotherTenant.resource("ticket").query(),[]);
registerWorkflow("a/b", input => String(input)+":recovered", {idempotent:true});
registerWorkflow("a", input => String(input)+":second");
async function interrupt(name: "a" | "a/b", stream: string, idempotencyKey?: string) {
  await store.append(stream,[
    {type:"run.Started",v:1,data:{seed:"stopped",workflowName:name,args:"job"}},
    {type:"run.StepScheduled",v:1,data:{name,index:0,...(idempotencyKey === undefined ? {} : {idempotencyKey})}},
  ],{expectedSeq:0,actor:{kind:"service",id:"stopped-host"},tenant:"tenant-a",project:"project-a"});
}
await interrupt("a/b","run/generated/tenant-a/project-a/support/a%2Fb/keyed","a/b");
await interrupt("a","run/generated/tenant-a/project-a/support/a/unkeyed");
await interrupt("a/b","run/generated/tenant-a/project-b/support/a%2Fb/foreign","a/b");
const unready = createGeneratedRuntime({store,tenant:"tenant-a",project:"project-c"});
unready.registerWorkflow("ticket.triage",["ticket.validate","ticket.enrich"]);
unready.registerStep("ticket.validate", input => input);
await assert.rejects(()=>unready.runWorkflow("ticket.triage",{...ticket},"unready"),/one of its steps/);
assert.equal(store.getStreamHead?.("run/generated/tenant-a/project-c/support/ticket.triage/unready")?.revision ?? 0,0);
unready.close();
const swept: string[] = [];
await runtime.createWorkflowSweeper({onEvent: event => {swept.push(event.kind+":"+event.runId);}}).sweep();
assert.deepEqual(swept.sort(),["in-doubt:generated/tenant-a/project-a/support/a/unkeyed","woken:generated/tenant-a/project-a/support/a%2Fb/keyed"]);
assert.equal((await runtime.inspectWorkflow("a","unkeyed")).state,"in-doubt");
await assert.rejects(()=>runWorkflow("a","job","unkeyed"),/outcome|doubt/);
await runtime.settleWorkflow("a","unkeyed",0,{kind:"completed",result:"job:settled"});
assert.equal((await runWorkflow("a","job","unkeyed")).result,"job:settled");
for(let attempt=0;(await runtime.inspectWorkflow("a/b","keyed")).state!=="completed" && attempt<200;attempt++) await new Promise(resolve=>setTimeout(resolve,5));
assert.equal((await runWorkflow("a/b","job","keyed")).result,"job:recovered");
anotherTenant.close();runtime.close();unconfigure();store.close();
console.log("DURABLE_GENERATED_API_PASS");
`;
