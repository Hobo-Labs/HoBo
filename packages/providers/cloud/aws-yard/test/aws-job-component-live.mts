import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import {
	instantiateJobAsync,
	JOB_WIT_INTERFACE,
	type JobAsyncImports,
} from "@hobo/runtime-core/job-wit-host";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createAwsBatchJobSubmitter } from "../src/aws-batch-job.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const queueName = process.argv[2];
const definitionName = process.argv[3];
if (!endpoint || !caPath || !queueName || !definitionName)
	throw new Error("emulator settings missing");
const url = new URL(endpoint);
if (
	url.protocol !== "https:" ||
	!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
)
	throw new Error("AWS emulator must use loopback HTTPS");
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const witRoot = resolve(packageRoot, "../../../runtime/wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const { componentize } = await import(
	pathToFileURL(requireFromWit.resolve("componentize-qjs")).href
);
const { transpile, writeFiles } = await import(
	pathToFileURL(requireFromWit.resolve("@bytecodealliance/jco-transpile")).href
);
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-job-component-"));
try {
	const original = await readFile(
		join(witRoot, "wit/deps/hobo-job/hobo-job.wit"),
		"utf8",
	);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`${original}\nworld bridge-test { import job; export run: async func() -> string; }\n`,
	);
	const guest = `import { submit } from '${JOB_WIT_INTERFACE}';
export async function run() {
 const result = await submit({attemptId:'component_attempt_1234',payload:new Uint8Array([3,2,1])});
 if (result.tag !== 'accepted') return result.tag;
 return result.val.receipt;
}`;
	const built = await componentize({
		witPath,
		jsSource: guest,
		world: "bridge-test",
		stubWasi: true,
	});
	const binary = join(directory, "probe.wasm");
	await writeFile(binary, built.component);
	const compiled = await transpile(binary, {
		name: "probe",
		instantiation: "async",
		asyncMode: "jspi",
		asyncImports: [`${JOB_WIT_INTERFACE}#submit`],
		asyncExports: ["run"],
		wasiShim: false,
	});
	await writeFiles(compiled.files, { baseDir: directory });
	const { instantiate } = await import(
		pathToFileURL(join(directory, "probe.js")).href
	);
	const layer = Layer.mergeAll(
		Endpoint.of(endpoint),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		NodeHttpClient.layerUndiciOptions({
			connect: { ca: await readFile(caPath), servername: "localhost" },
		}),
	);
	const epoch = `sha256:${"a".repeat(64)}`;
	const submitter = createAwsBatchJobSubmitter({
		grant: {
			queueName,
			definitionName,
			definitionRevision: "1",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: epoch,
			grantEpoch: epoch,
		},
		verify: () => true,
		layer,
	});
	const factory = (imports: JobAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest,
		imports: [JOB_WIT_INTERFACE],
		instantiate: factory,
	};
	const definition = bindle("job-app", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		const web = b
			.web((context) => async () => {
				const host = awsHttpBindings(context).jobWit("worker");
				const started = await instantiateJobAsync(host, {
					component,
					verify: (candidate, selected) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						selected === host,
				});
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(worker);
		return { worker, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		applicationName: "web",
		stores: { worker: submitter },
		verifyBinding: (claim) =>
			claim.kind === "job" &&
			claim.grant.queueName === queueName &&
			claim.grant.definitionName === definitionName,
	});
	const response = await app.fetch(new Request("https://app.test"));
	const receipt = await response.text();
	if (response.status !== 200 || !/^[A-Za-z0-9-]{1,128}$/u.test(receipt))
		throw new Error(`job component result: ${response.status}: ${receipt}`);
	process.stdout.write(`aws-job-component:${receipt}\n`);
} finally {
	await rm(directory, { recursive: true, force: true });
}
