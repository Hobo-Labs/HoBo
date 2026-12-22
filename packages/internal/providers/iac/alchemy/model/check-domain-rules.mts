import * as Verify from "@alchemy.run/domain/Verify";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { ProviderConnection } from "../dist/domain/broker/ProviderConnection.aggregate.js";
import { JobDispatch } from "../dist/domain/ci/JobDispatch.aggregate.js";
import { checkCommands } from "./routing-report.mts";

const report = await Effect.runPromise(
	Verify.aggregate(ProviderConnection, {
		source: new URL(
			"../dist/domain/broker/ProviderConnection.aggregate.js",
			import.meta.url,
		),
		lock: new URL("./ProviderConnection.rules.json", import.meta.url),
		require: {
			proved: [
				"boundExactlyWhenInitialized",
				"reasonOnlyOnRevocation",
				"immutableBinding",
				"authorization",
				"revocation",
			],
		},
	}).pipe(Effect.provide(NodeServices.layer)),
);
checkCommands(report.proof, [
	"AuthorizeProviderConnection",
	"RevokeProviderConnection",
]);
console.log(Verify.render(report));

const jobs = await Effect.runPromise(
	Verify.aggregate(JobDispatch, {
		source: new URL(
			"../dist/domain/ci/JobDispatch.aggregate.js",
			import.meta.url,
		),
		lock: new URL("./JobDispatch.rules.json", import.meta.url),
		require: {
			proved: [
				"queueBeforeBinding",
				"completeBoundSlot",
				"terminalJobsDoNotRestart",
			],
		},
	}).pipe(Effect.provide(NodeServices.layer)),
);
checkCommands(jobs.proof, [
	"ObserveJobDispatch",
	"BindRunnerStart",
	"CompleteJobDispatch",
	"FailJobDispatch",
	"ExpireJobDispatch",
]);
console.log(Verify.render(jobs));
