import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	canonicalJson,
	type HttpTransport,
	type ResolveRequest,
	type ResourceResolver,
} from "@hobo-labs/core";
import { AZURE_CONTAINER_APPS_PRODUCT_ID } from "@hobo-labs/platform-sdk/providers/azure";
import {
	GCP_CLOUD_RUN_JOB_PRODUCT_ID,
	GCP_CLOUD_RUN_PRODUCT_ID,
} from "@hobo-labs/platform-sdk/providers/gcp";
import { KUBERNETES_DEPLOYMENT_PRODUCT_ID } from "@hobo-labs/platform-sdk/providers/kubernetes";
import { cloneAsJson } from "./json.js";

type Call = Parameters<HttpTransport>[0];
export const NATIVE_ROUTE_PROBE = "hobo-destination-probe";

function route(call: Call) {
	const url = new URL(call.url);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.hash ||
		url.href.includes(NATIVE_ROUTE_PROBE)
	)
		throw new Error("Invalid native destination.");
	return url;
}

function digest(request: ResolveRequest, call: Call) {
	if (call.method !== "GET" && call.method !== "HEAD")
		throw new Error("Native observation cannot mutate a resource.");
	return sha256Digest(
		Buffer.from(
			canonicalJson(
				cloneAsJson({ request, method: call.method, url: route(call).href }),
			),
		),
	);
}

export async function nativeProjectionDigest(
	request: ResolveRequest,
	read: NonNullable<ResourceResolver["read"]>,
) {
	const stop = new Error("Native destination resolved.");
	let pin: string | undefined;
	try {
		await read(request, async (call) => {
			pin = digest(request, call);
			throw stop;
		});
	} catch (error) {
		if (error === stop && pin) return pin;
	}
	throw new Error("Cannot establish the native resolver destination.");
}

export function nativeWorkload(productId: string) {
	if (productId === KUBERNETES_DEPLOYMENT_PRODUCT_ID) return "deployment";
	if (productId === GCP_CLOUD_RUN_PRODUCT_ID) return "serviceId";
	if (productId === GCP_CLOUD_RUN_JOB_PRODUCT_ID) return "jobId";
	if (productId === AZURE_CONTAINER_APPS_PRODUCT_ID) return "containerApp";
	return undefined;
}

function allowedRequest(
	productId: string,
	read: URL,
	call: Call,
	submitted: boolean,
) {
	const url = route(call);
	if (url.origin !== read.origin || call.method === "DELETE") return false;
	if (url.href === read.href) return true;
	const collection = read.pathname.slice(0, read.pathname.lastIndexOf("/"));
	const name = read.pathname.slice(collection.length + 1);
	const workload = nativeWorkload(productId);
	if (workload === "deployment")
		return (
			call.method === "POST" &&
			url.pathname === collection &&
			!url.search &&
			!read.search
		);
	if (workload === "serviceId" || workload === "jobId") {
		if (call.method === "POST")
			return (
				url.pathname === collection && url.search === `?${workload}=${name}`
			);
		if (call.method === "PATCH")
			return (
				url.pathname === read.pathname &&
				url.searchParams.size === 1 &&
				url.searchParams.has("updateMask")
			);
		const location = collection.slice(0, collection.lastIndexOf("/"));
		return (
			submitted &&
			call.method === "GET" &&
			url.pathname.startsWith(`${location}/operations/`)
		);
	}
	return (
		workload === "containerApp" &&
		submitted &&
		call.method === "GET" &&
		url.pathname.startsWith(`${read.pathname.split("/resourceGroups/")[0]}/`) &&
		/\/operations?(?:statuses|results)?\//iu.test(url.pathname)
	);
}

export function nativeDestination(request: ResolveRequest, expected?: string) {
	let read: URL | undefined;
	let submitted = false;
	return {
		beginRead() {
			read = undefined;
			submitted = false;
		},
		confirmRead() {
			if (expected !== undefined && !read)
				throw new Error("Native resolver did not observe its destination.");
		},
		authorize(call: Call, readOnly: boolean) {
			if (expected === undefined) return;
			if (readOnly) {
				if (digest(request, call) !== expected)
					throw new Error("Native resolver destination or request changed.");
				read = route(call);
				return;
			}
			if (
				!read ||
				!allowedRequest(request.ref.productId, read, call, submitted)
			)
				throw new Error("Native resolver left the approved destination.");
			if (call.method !== "GET" && call.method !== "HEAD") submitted = true;
		},
	};
}
