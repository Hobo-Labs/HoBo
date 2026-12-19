import { createConnectionHealthChangedEvent } from "../../src/index.js";

export const degraded = createConnectionHealthChangedEvent({
	connectionId: "connection:typed",
	tenant: "tenant-a",
	status: "expired",
});

export const lifted = createConnectionHealthChangedEvent({
	connectionId: "connection:typed",
	tenant: "tenant-a",
	// @ts-expect-error
	status: "active",
});
