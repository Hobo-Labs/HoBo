import * as Domain from "@alchemy.run/domain";
import type { SqliteDriver } from "@hobo/storage-sqlite";
import {
	createSqliteDomainPlatform,
	type SqliteDomainPlatformOptions,
} from "@hobo/storage-sqlite/domain-platform";
import * as Layer from "effect/Layer";
import { CiFleet, CiFleetHandlers } from "../../domain/ci/index.js";
import type { RunnerBackendService } from "./rivet.js";

export {
	type AcquireCiLeaseInput,
	type CiFleetRivetHostOptions,
	type CiStationLeaseEvent,
	type CiStationLeaseRecord,
	type CiStationLeaseRegistryOptions,
	type CiStationLeaseStatus,
	type CompleteCiLeaseInput,
	createCiFleetRivetLayer,
	createCiStationLeaseRegistry,
	type RunnerBackendService,
} from "./rivet.js";

export function createCiFleetInMemoryLayer<BackendErr, BackendReq>(
	runnerBackend: Layer.Layer<RunnerBackendService, BackendErr, BackendReq>,
) {
	return CiFleet.layer(CiFleetHandlers).pipe(
		Layer.provide(Layer.merge(Domain.InMemory, runnerBackend)),
	);
}

export function createCiFleetSqliteLayer<BackendErr, BackendReq>(
	driver: SqliteDriver,
	runnerBackend: Layer.Layer<RunnerBackendService, BackendErr, BackendReq>,
	options?: SqliteDomainPlatformOptions,
) {
	return CiFleet.layer(CiFleetHandlers).pipe(
		Layer.provide(
			Layer.merge(createSqliteDomainPlatform(driver, options), runnerBackend),
		),
	);
}
