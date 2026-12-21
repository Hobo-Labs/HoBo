import {
	type BinaryWriteOptions,
	fromBinary as decode,
	toBinary as encode,
	type Message,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { read, write } from "./protobuf-codec.js";

const readWithProtobufJs = new Set([
	"hobo.backend_routing.ApprovedMove",
	"hobo.fleet.AuditCheckpoint",
	"hobo.fleet.AuditEntries",
	"hobo.fleet.AuditEntry",
	"hobo.broker.CapacityDemand",
	"hobo.broker.CapacitySupply",
	"hobo.fleet.Claim",
	"hobo.fleet.ConnectProof",
	"hobo.fleet.FleetRecord",
	"hobo.fleet.FleetView",
	"hobo.management.HostLease",
	"hobo.fleet.KeyBundle",
	"hobo.fleet.MemberControl",
	"hobo.fleet.MemberRecord",
	"hobo.fleet.Observation",
	"hobo.runtime.replay.ReplayDivergence",
	"hobo.fleet.RotationStatement",
	"hobo.fleet.SessionGrant",
	"hobo.fleet.SignedEnvelope",
	"hobo.fleet.TrustRecord",
	"hobo.fleet.WitnessedEnvelope",
	"hobo.fleet.WorkLogChunk",
	"hobo.fleet.WorkOffer",
	"hobo.fleet.WorkOrder",
	"hobo.fleet.WorkReceipt",
]);
const writeWithProtobufJs = new Set([
	"hobo.runtime.agent.v1.AgentDecision",
	"hobo.runtime.agent.v1.AgentOperation",
	"hobo.runtime.agent.v1.AgentProposal",
	"hobo.backend_routing.ApprovedMove",
	"hobo.fleet.AuditCheckpoint",
	"hobo.fleet.AuditEntries",
	"hobo.fleet.AuditEntry",
	"hobo.broker.CapacityDemand",
	"hobo.fleet.Claim",
	"hobo.fleet.ConnectProof",
	"hobo.management.HostLease",
	"hobo.management.HostSample",
	"hobo.fleet.KeyBundle",
	"hobo.fleet.MemberControl",
	"hobo.backend_routing.MoveSnapshot",
	"hobo.fleet.SessionTicket",
	"hobo.fleet.SignedEnvelope",
	"hobo.fleet.WitnessedEnvelope",
	"hobo.fleet.WorkLogChunk",
	"hobo.fleet.WorkReceipt",
	"hobo.fleet.WorkSubmissionRequest",
	"hobo.fleet.WorkSubmission",
	"hobo.fleet_agent.v1.WorkerRecoveryPoint",
	"hobo.fleet_agent.v1.WorkerRelease",
]);

export function fromBinary<T extends Message>(
	schema: GenMessage<T>,
	bytes: Uint8Array,
): T {
	return readWithProtobufJs.has(schema.typeName)
		? read(schema, bytes)
		: decode(schema, bytes);
}
export function toBinary<T extends Message>(
	schema: GenMessage<T>,
	message: T,
	options?: Partial<BinaryWriteOptions>,
) {
	return writeWithProtobufJs.has(schema.typeName)
		? write(schema, message, options)
		: encode(schema, message, options);
}
