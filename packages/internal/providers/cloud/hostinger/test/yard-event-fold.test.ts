import { describeYardEventFold } from "@hobo/testing-conformance/cloud";
import {
	HOSTINGER_EVENT_STORE_RESOLVER_ID,
	hostingerEventStoreFoldDescriptor,
	normalizeHostingerYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "hostinger",
	resolverId: HOSTINGER_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeHostingerYardSignal,
	descriptor: hostingerEventStoreFoldDescriptor,
	progress: ["dns.zone.created"],
	provisioned: ["vps.created"],
	provisionedKey: "virtualMachineId",
	readyKey: "virtualMachineId",
	defaultRegion: "phx",
	readySignal: "vps.running",
});
