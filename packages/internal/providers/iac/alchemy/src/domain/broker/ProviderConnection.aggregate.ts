import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { ConnectionLifecycleState, ProviderConnectionId } from "./ids.js";

export class ConnectionAlreadyRevoked extends Domain.Rejection(
	"ConnectionAlreadyRevoked",
	{
		providerId: Schema.String,
	},
) {}

export class ConnectionNotAuthorized extends Domain.Rejection(
	"ConnectionNotAuthorized",
	{
		status: ConnectionLifecycleState,
	},
) {}

export class ConnectionRebindRefused extends Domain.Rejection(
	"ConnectionRebindRefused",
	{
		providerId: Schema.String,
	},
) {}

export class ProviderConnectionAuthorized extends Domain.Event(
	"ProviderConnectionAuthorized",
	{
		providerId: Schema.String,
		stationId: Schema.String,
		scopeRef: Schema.String,
	},
) {}

export class ProviderConnectionRevoked extends Domain.Event(
	"ProviderConnectionRevoked",
	{
		providerId: Schema.String,
		reason: Schema.String,
	},
) {}

export class AuthorizeProviderConnection extends Domain.Command(
	"AuthorizeProviderConnection",
	{
		input: {
			aggregateId: ProviderConnectionId,
			providerId: Schema.String,
			stationId: Schema.String,
			scopeRef: Schema.String,
		},
		events: [ProviderConnectionAuthorized],
		rejects: [ConnectionAlreadyRevoked, ConnectionRebindRefused],
	},
	{ description: "Authorize a station-scoped provider connection." },
) {}

export class RevokeProviderConnection extends Domain.Command(
	"RevokeProviderConnection",
	{
		input: { aggregateId: ProviderConnectionId, reason: Schema.String },
		events: [ProviderConnectionRevoked],
		rejects: [ConnectionNotAuthorized, ConnectionAlreadyRevoked],
	},
	{ description: "Permanently revoke an authorized provider connection." },
) {}

const binding = {
	providerId: Schema.String,
	stationId: Schema.String,
	scopeRef: Schema.String,
};
const ProviderConnectionState = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("uninitialized"),
		providerId: Schema.Null,
		stationId: Schema.Null,
		scopeRef: Schema.Null,
		revocationReason: Schema.Null,
	}),
	Schema.Struct({
		status: Schema.Literal("authorized"),
		...binding,
		revocationReason: Schema.Null,
	}),
	Schema.Struct({
		status: Schema.Literal("revoked"),
		...binding,
		revocationReason: Schema.String,
	}),
]);

export class ProviderConnection extends Domain.Aggregate("ProviderConnection", {
	id: ProviderConnectionId,
	state: ProviderConnectionState,
	initial: {
		status: "uninitialized" as const,
		providerId: null,
		stationId: null,
		scopeRef: null,
		revocationReason: null,
	},
	keyOf: (command) => command.aggregateId,
	commands: [AuthorizeProviderConnection, RevokeProviderConnection],
	invariants: {
		boundExactlyWhenInitialized: (state) =>
			state.status === "uninitialized"
				? state.providerId === null &&
					state.stationId === null &&
					state.scopeRef === null
				: state.providerId !== null &&
					state.stationId !== null &&
					state.scopeRef !== null,
		reasonOnlyOnRevocation: (state) =>
			(state.status === "revoked") === (state.revocationReason !== null),
	},
	transitions: {
		immutableBinding: ({ before, after }) =>
			before.status === "uninitialized" ||
			(after.providerId === before.providerId &&
				after.stationId === before.stationId &&
				after.scopeRef === before.scopeRef),
		authorization: ({ before, command, after, events }) =>
			command._tag !== "AuthorizeProviderConnection" ||
			(before.status !== "revoked" &&
				after.status === "authorized" &&
				after.providerId === command.providerId &&
				after.stationId === command.stationId &&
				after.scopeRef === command.scopeRef &&
				events.length === (before.status === "authorized" ? 0 : 1)),
		revocation: ({ before, command, after }) =>
			command._tag !== "RevokeProviderConnection" ||
			(before.status === "authorized" &&
				after.status === "revoked" &&
				after.revocationReason === command.reason),
	},
	decide: {
		AuthorizeProviderConnection: (state, cmd) => {
			if (state.status === "revoked") {
				return new ConnectionAlreadyRevoked({
					providerId: state.providerId,
				});
			}
			if (state.status === "authorized") {
				if (
					state.providerId === cmd.providerId &&
					state.stationId === cmd.stationId &&
					state.scopeRef === cmd.scopeRef
				) {
					return [];
				}
				return new ConnectionRebindRefused({
					providerId: state.providerId,
				});
			}
			return [
				new ProviderConnectionAuthorized({
					providerId: cmd.providerId,
					stationId: cmd.stationId,
					scopeRef: cmd.scopeRef,
				}),
			];
		},
		RevokeProviderConnection: (state, cmd) => {
			if (state.status === "revoked") {
				return new ConnectionAlreadyRevoked({
					providerId: state.providerId,
				});
			}
			if (state.status !== "authorized") {
				return new ConnectionNotAuthorized({ status: state.status });
			}
			return [
				new ProviderConnectionRevoked({
					providerId: state.providerId,
					reason: cmd.reason,
				}),
			];
		},
	},
	evolve: {
		ProviderConnectionAuthorized: (_, event) => ({
			revocationReason: null,
			status: "authorized" as const,
			providerId: event.providerId,
			stationId: event.stationId,
			scopeRef: event.scopeRef,
		}),
		ProviderConnectionRevoked: (state, event) =>
			state.status !== "authorized"
				? state
				: {
						...state,
						status: "revoked" as const,
						revocationReason: event.reason,
					},
	},
}) {}
