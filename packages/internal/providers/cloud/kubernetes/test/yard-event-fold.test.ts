import { describeYardEventFold } from "@hobo/testing-conformance/cloud";
import {
	KUBERNETES_EVENT_STORE_RESOLVER_ID,
	kubernetesEventStoreFoldDescriptor,
	normalizeKubernetesYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "kubernetes",
	resolverId: KUBERNETES_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeKubernetesYardSignal,
	descriptor: kubernetesEventStoreFoldDescriptor,
	progress: ["namespace.created"],
	provisioned: ["deployment.created"],
	provisionedKey: "uid",
	readyKey: "uid",
	defaultRegion: "in-cluster",
	readySignal: "deployment.available",
});
