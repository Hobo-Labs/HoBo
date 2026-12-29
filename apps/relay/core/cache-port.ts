import type { EphemeralStatePort } from "@hobo-labs/core";
import type { FleetUsageUnit } from "@hobo-labs/engine/matching/routing";
import type { CacheBackendBinding } from "../config/cache.js";

export type CacheUsage = Readonly<Partial<Record<FleetUsageUnit, number>>>;

export type OpenedCacheBackend = Readonly<{
	binding: CacheBackendBinding;
	state: EphemeralStatePort;
	units: readonly FleetUsageUnit[];
	usage(): CacheUsage;
	close(): Promise<void>;
}>;

export type CostTables = Readonly<{
	libsql: Readonly<
		Record<
			string,
			Readonly<{ rowsReadMax: number; rowsWrittenMax: number; perKey?: true }>
		>
	>;
	blob: Readonly<
		Record<
			string,
			Readonly<{ simple: number; advanced: number; perKey?: true }>
		>
	>;
}>;
