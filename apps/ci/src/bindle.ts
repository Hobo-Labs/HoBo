import { redisCompatible } from "@hobo/data-kv";
import { bindle, cadence, continuity } from "@hobo-labs/sdk";

export const RELAY_RESOURCES = Object.freeze({
	http: "relay",
	queue: "hobo-ci",
	intake: "hobo-ci-intake",
	steps: "hobo-ci-lease-steps",
	usage: "hobo-ci-plan-usage",
	schedule: "hobo-ci-repair",
	cache: "cache",
	config: "config",
} as const);

export const RELAY_REPAIR_SCHEDULE = Object.freeze({
	name: RELAY_RESOURCES.schedule,
	cron: "*/15 * * * *",
	topic: RELAY_RESOURCES.queue,
} as const);

export const relayCache: ReturnType<typeof redisCompatible.store> =
	redisCompatible.store({
		ttl: true,
		atomicIncrement: true,
		atomicCompareAndSet: true,
	});

export { relayConfig, relayConfigService } from "../config/relay.js";

export const RELAY_CONTINUITY = Object.freeze({
	cache: continuity({ tier: "rebuildable" }),
	queue: continuity({ tier: "rebuildable" }),
	intake: continuity({ tier: "rebuildable" }),
	steps: continuity({ tier: "rebuildable" }),
	usage: continuity({ tier: "rebuildable" }),
	config: continuity({ tier: "rebuildable" }),
});

export default bindle("hobo-ci-relay", (b) => {
	const cache = b
		.kv()
		.allow("get", "set", "delete")
		.with(RELAY_CONTINUITY.cache);
	const configService = b
		.secret()
		.allow("access")
		.with(RELAY_CONTINUITY.config);
	const queue = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.queue);
	const intake = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.intake);
	const steps = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.steps);
	const usage = b
		.queue()
		.allow("enqueue", "dequeue")
		.with(RELAY_CONTINUITY.usage);
	const schedule = b
		.schedule()
		.dependsOn(queue)
		.with(cadence(RELAY_REPAIR_SCHEDULE.cron));
	const http = b
		.api()
		.dependsOn(cache, configService, queue, intake, steps, usage);
	return {
		[RELAY_RESOURCES.http]: http,
		[RELAY_RESOURCES.queue]: queue,
		[RELAY_RESOURCES.intake]: intake,
		[RELAY_RESOURCES.steps]: steps,
		[RELAY_RESOURCES.usage]: usage,
		[RELAY_RESOURCES.schedule]: schedule,
		[RELAY_RESOURCES.cache]: cache,
		[RELAY_RESOURCES.config]: configService,
	};
});
