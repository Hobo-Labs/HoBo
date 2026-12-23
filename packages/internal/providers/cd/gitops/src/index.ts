export * from "./_generated/gitops_pb.js";
export type { PublicationChanges } from "./changes.js";
export {
	PUBLISHER_SCHEMA,
	type PublisherConfig,
	parsePublisherConfig,
} from "./config.js";
export {
	cdEngineRegistrations,
	createCdEngineRegistryFromGitops,
	mergePublisherRegistryIntoCdEngines,
} from "./engine-registry.js";
export {
	argoVerdict,
	ENGINE_CREDENTIAL_SCOPE,
	type EngineVerdict,
	fluxVerdict,
	type ObserveArgoSelectorOptions,
	observeArgoApplicationsBySelector,
	observeEngine,
	type TriggerArgoSyncOptions,
	triggerArgoSync,
} from "./engines/index.js";
export type { EngineTarget } from "./engines/target.js";
export {
	GITOPS_FAILURES,
	GitopsError,
	type GitopsFailureCode,
} from "./errors.js";
export {
	createBitbucketClient,
	createGiteaClient,
	createGitHostClient,
	createGitHubClient,
	createGitLabClient,
	type FileChange,
	GIT_CREDENTIAL_SCOPE,
	type GitHostClient,
	type PullRequestInfo,
	type PullRequestMergeMethod,
	type PullRequestState,
	type RemoteFile,
} from "./hosts/index.js";
export {
	type Call,
	hostFailure,
	ok,
	parseJson,
	send,
	token,
} from "./http.js";
export { isJsonObject, isJsonString } from "./json.js";
export {
	createGitopsPublisher,
	createPublisherRegistry,
	type GitopsPublisher,
	type GitopsPublisherOptions,
	type PublisherRegistry,
	publisherTarget,
} from "./publisher.js";
export {
	createPublisherRealizer,
	type PublisherRealizerOptions,
} from "./realizer.js";
export {
	canonicalJson,
	type EngineDocumentRef,
	k8sName,
	MAX_SET_DOCUMENT_BYTES,
	type RenderedFile,
	type RenderedPublication,
	type ResolvedSet,
	renderPublication,
	sha256Digest,
	stableDocument,
} from "./render.js";
export {
	applyJsonPathUpdate,
	applyKustomizeImageUpdate,
	applyManifestUpdateStep,
	applyYamlScalarUpdate,
	type JsonPathUpdateStep,
	type KustomizeImageUpdateStep,
	type ManifestUpdateStep,
	type YamlScalarUpdateStep,
} from "./updaters.js";
