import type {
	FetchHandler,
	HoboRuntimeHost,
	PrivateServeResult,
	RuntimeEnsureContext,
	RuntimeEnsureResult,
	ServePrivateContext,
} from "@hobo/core";

import {
	createKubectlKubernetesClient,
	KubectlUnavailableError,
	type KubernetesClient,
} from "./kubernetes-client.js";
import { deploymentManifests, sanitizeK8sName } from "./oci-pack.js";

export interface OciContainerDependency {
	readonly resourceName: string;
	readonly image: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly port?: number;
}

export interface OciRuntimeHostOptions {
	readonly kubernetes?: KubernetesClient;
	readonly namespace?: string;
	readonly containerDependencies?: readonly OciContainerDependency[];
}

export class OciPrivateComponentUnsupportedError extends Error {
	readonly code = "HOBO_OCI_PRIVATE_COMPONENT_UNSUPPORTED";
	constructor(resourceNames: readonly string[]) {
		super(
			`The oci host can't run private components yet: ${resourceNames.map((name) => `'${name}'`).join(", ")}. It runs container images only. Use the local host instead: HOBO_YARD_HOST=local.`,
		);
		this.name = "OciPrivateComponentUnsupportedError";
	}
}

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

function proxyHandler(k8s: KubernetesClient, service: string): FetchHandler {
	return async (request) => {
		const url = new URL(request.url);
		const carriesBody = request.method !== "GET" && request.method !== "HEAD";
		const proxied = await k8s.httpProxy({
			service,
			method: request.method,
			path: `${url.pathname}${url.search}`,
			// oxlint-disable-next-line anti-slop-hobo/no-unstripped-header-forward
			headers: Object.fromEntries(request.headers.entries()),
			...(carriesBody
				? {
						bodyBase64: Buffer.from(await request.arrayBuffer()).toString(
							"base64",
						),
					}
				: undefined),
		});
		const headers = (proxied.headerList ?? Object.entries(proxied.headers)).map(
			([name, value]): [string, string] => [name, value],
		);
		if (NULL_BODY_STATUSES.has(proxied.status)) {
			return new Response(null, { status: proxied.status, headers });
		}
		if (proxied.bodyBase64 !== undefined) {
			return new Response(Buffer.from(proxied.bodyBase64, "base64"), {
				status: proxied.status,
				headers,
			});
		}
		if (proxied.json !== undefined) {
			return Response.json(proxied.json, {
				status: proxied.status,
				headers: proxied.headers,
			});
		}
		return new Response(proxied.text ?? "", {
			status: proxied.status,
			headers: proxied.headers,
		});
	};
}

function claimK8sName(
	claimed: Map<string, string>,
	resourceName: string,
): string {
	const name = sanitizeK8sName(resourceName);
	const owner = claimed.get(name);
	if (owner !== undefined) {
		throw new Error(
			`runtime-oci: resources '${owner}' and '${resourceName}' both map to Kubernetes name '${name}'; give each resource a distinct name`,
		);
	}
	claimed.set(name, resourceName);
	return name;
}

export function createOciRuntimeHost(
	options: OciRuntimeHostOptions = {},
): HoboRuntimeHost {
	const namespace = options.namespace ?? "hobo-dev";

	function clientFor(
		ctx: RuntimeEnsureContext | ServePrivateContext,
	): KubernetesClient {
		if (options.kubernetes) return options.kubernetes;
		return createKubectlKubernetesClient({
			namespace,
			env: ctx.env ?? process.env,
		});
	}

	return {
		kind: "oci",
		async ensure(ctx: RuntimeEnsureContext): Promise<RuntimeEnsureResult> {
			const emit = ctx.emitProgress ?? (() => {});
			emit(
				`hobo: ensuring oci kubernetes host (kubectl transport) namespace=${namespace}`,
			);
			let kubectlNote = "kubectl client equip skipped (injected transport)";
			let equippedBin: string | undefined;
			if (!options.kubernetes) {
				try {
					const { ensureKubectlBinary } = await import("./kubectl-ensure.js");
					const bin = await ensureKubectlBinary({
						hoboHome: ctx.hoboHome,
						...(ctx.env !== undefined ? { env: ctx.env } : undefined),
						download: true,
						emitProgress: emit,
					});
					equippedBin = bin.binPath;
					kubectlNote = `kubectl client equipped source=${bin.source} version=${bin.version}`;
				} catch (err) {
					kubectlNote = `kubectl equip failed: ${err instanceof Error ? err.message : String(err)}`;
				}
			}
			const k8s = clientFor({
				...ctx,
				env: {
					...(ctx.env ?? process.env),
					...(equippedBin !== undefined
						? { HOBO_KUBECTL_BIN: equippedBin }
						: undefined),
				},
			});
			const probe = await k8s.probe();
			const ready =
				probe.ready ||
				equippedBin !== undefined ||
				options.kubernetes !== undefined;
			const notes = [
				...probe.notes,
				kubectlNote,
				`namespace=${namespace}`,
				"runs container images only; private components need another host",
				ready && !probe.clusterReachable
					? "client ready; cluster not required for ensure (servePrivate needs cluster)"
					: ready
						? "client and cluster ready"
						: "oci host not ready",
			];
			return {
				kind: "oci",
				ready,
				notes,
				details: {
					mode: "kubectl",
					namespace,
					clusterReachable: probe.clusterReachable,
					clientVersion: probe.clientVersion ?? null,
					kubectlBin: equippedBin ?? probe.kubectlBin,
					transport: k8s.transport.name,
					clientEquipped:
						equippedBin !== undefined ||
						probe.ready ||
						options.kubernetes !== undefined,
				},
			};
		},
		async servePrivate(ctx: ServePrivateContext): Promise<PrivateServeResult> {
			const emit = ctx.emitProgress ?? (() => {});
			if (ctx.privateComponents.length > 0) {
				throw new OciPrivateComponentUnsupportedError(
					ctx.privateComponents.map((component) => component.resourceName),
				);
			}
			const k8s = clientFor(ctx);
			const probe = await k8s.probe();
			if (!probe.ready) {
				throw new KubectlUnavailableError(
					`The oci host couldn't run kubectl. Install it, or set HOBO_KUBECTL_BIN to its path. Notes: ${probe.notes.join("; ")}`,
				);
			}
			if (!probe.clusterReachable) {
				throw new KubectlUnavailableError(
					`oci host requires a reachable Kubernetes cluster. Notes: ${probe.notes.join("; ")}`,
				);
			}

			const handlers = new Map<string, FetchHandler>();
			const imageRefs: string[] = [];
			const closes: Array<() => Promise<void>> = [];
			const scheduled: string[] = [];
			const claimedNames = new Map<string, string>();

			try {
				for (const dep of options.containerDependencies ?? []) {
					const name = claimK8sName(claimedNames, dep.resourceName);
					const port = dep.port ?? 8080;
					const manifests = deploymentManifests({
						resourceName: dep.resourceName,
						imageRef: dep.image,
						namespace,
						...(dep.env !== undefined ? { bindleEnv: dep.env } : undefined),
						...(ctx.bindleEnv !== undefined
							? {
									bindleEnv: {
										...dep.env,
										...ctx.bindleEnv,
									},
								}
							: dep.env !== undefined
								? { bindleEnv: dep.env }
								: undefined),
						containerPort: port,
						labels: { "hobo.dev/dependency": "container" },
					});
					await k8s.apply(manifests);
					scheduled.push(name);
					imageRefs.push(dep.image);
					await k8s.waitReady(name);
					const pf = await k8s.portForward(name, port);
					closes.push(pf.close);
					const invoke = proxyHandler(k8s, name);
					handlers.set(dep.resourceName, invoke);
					emit(
						`hobo: oci dependency container ${dep.resourceName} image=${dep.image} → ${pf.loopbackUrl}`,
					);
				}
			} catch (error) {
				await Promise.all(closes.map((c) => c()));
				for (const name of scheduled) {
					await k8s.delete(name).catch(() => undefined);
				}
				throw error;
			}

			return {
				kind: "oci",
				handlers,
				isolation: {
					isolateBoundary: "kubernetes_oci",
					privateSandboxes: handlers.size,
					details: {
						namespace,
						imageRefs,
						client: "kubectl",
						transport: k8s.transport.name,
						clusterReachable: true,
					},
				},
				close: async () => {
					await Promise.all(closes.map((c) => c()));
					for (const name of scheduled) {
						await k8s.delete(name).catch(() => undefined);
					}
				},
			};
		},
	};
}

export async function ensureOciRuntime(
	ctx: RuntimeEnsureContext,
	options?: OciRuntimeHostOptions,
): Promise<RuntimeEnsureResult> {
	return createOciRuntimeHost(options).ensure(ctx);
}
