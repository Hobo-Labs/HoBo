import { parseIsoInstant, parseScheduleId } from "@hobo-labs/core";
import { mapBindleToAlchemy } from "@hobo-labs/iac-alchemy";
import { existingExternalConnection } from "@hobo-labs/iac-alchemy/existing-connection";
import {
	createRivetHttpSchedulerApplication,
	createRivetSchedulerActor,
} from "@hobo-labs/iac-alchemy-rivet";
import { createRivetBindleKvMappers } from "@hobo-labs/iac-alchemy-rivet/bindle-kv-mapper";
import { Yard as awsYard } from "@hobo-labs/yard-aws";
import { awsFargateContainerMappers } from "@hobo-labs/yard-aws/container";
import { Yard as cloudflareYard } from "@hobo-labs/yard-cloudflare";
import { cloudflareContainerMapper } from "@hobo-labs/yard-cloudflare/container-mapper";
import { describeCloudflarePrimitiveSupport } from "@hobo-labs/yard-cloudflare/mappers";

/* oxlint-disable anti-slop/no-runtime-typeof */
if (
	![
		awsYard,
		cloudflareYard,
		mapBindleToAlchemy,
		existingExternalConnection,
		createRivetBindleKvMappers,
		awsFargateContainerMappers,
		cloudflareContainerMapper,
		describeCloudflarePrimitiveSupport,
	].every((value) => typeof value === "function")
)
	throw new Error("Staged IaC SDK exports are unavailable");
/* oxlint-enable anti-slop/no-runtime-typeof */

const [container, external] = describeCloudflarePrimitiveSupport([
	{ factory: "container", allowVerbs: [] },
	{ factory: "external", allowVerbs: [] },
]);
if (
	container?.status !== "unsupported" ||
	!container.reason.includes("@hobo-labs/yard-cloudflare/container-mapper") ||
	external?.status !== "unsupported" ||
	!external.reason.includes("@hobo-labs/iac-alchemy/existing-connection")
)
	throw new Error("Staged IaC SDK support discovery is incomplete");

const scheduler = createRivetSchedulerActor({
	actorName: "clock",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 2,
	maxInFlight: 1,
	authorize: () => true,
	verifyFire: () => true,
	onFire: () => {},
});
const application = createRivetHttpSchedulerApplication({
	actorName: "web",
	scheduler,
	transport: {
		every: async () => ({ tag: "denied", val: "unsupported" }),
		cron: async ({ scheduleId, expression }) => ({
			tag: "ok",
			val: {
				scheduleId: parseScheduleId(scheduleId),
				expression,
				nextFireAt: parseIsoInstant("2026-06-26T03:00:00.000Z"),
				deduped: false,
			},
		}),
	},
	verifyScope: () => true,
	authorizeHttp: () => true,
	verifySchedule: () => true,
	maxInFlight: 1,
	timeoutMs: 1000,
	application: () => async () => new Response(null),
});
const cron = await application.wit.cron({
	scheduleId: "daily",
	expr: "0 3 * * *",
});
if (
	cron.tag !== "ok" ||
	cron.val.scheduleId !== "daily" ||
	cron.val.expr !== "0 3 * * *"
)
	throw new Error("Staged Rivet SDK cron binding is unavailable");
