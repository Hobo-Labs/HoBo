import {
	DURABLE_MESSAGING_WIT_INTERFACE,
	DURABLE_QUEUE_WIT_INTERFACE,
} from "@hobo/core";
import {
	type AsyncComponentStart,
	startAsyncComponentSet,
} from "./bindle-async-component.js";
import {
	type AsyncBucketWitHost,
	BINDLE_BUCKET_WIT_INTERFACE,
	type BindleBucketAsyncImports,
} from "./bindle-bucket-host.js";
import {
	type AsyncKvWitHost,
	BINDLE_KV_WIT_INTERFACE,
	type BindleKvAsyncImports,
} from "./bindle-kv-host.js";
import type { BindleQueueAsyncImports } from "./bindle-queue-component.js";
import type {
	DurableMessagingAsyncImports,
	DurableMessagingWitHost,
} from "./durable-messaging-host.js";
import type { DurableQueueWitHost } from "./durable-queue-host.js";

export type BindleStorageAsyncImports = BindleKvAsyncImports &
	BindleBucketAsyncImports;
export interface BindleStorageAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleStorageAsyncImports) => T | Promise<T>;
}
export interface BindleStorageAsyncHosts {
	readonly kv: AsyncKvWitHost;
	readonly bucket: AsyncBucketWitHost;
}

export function instantiateBindleStorageAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	options: {
		readonly component: BindleStorageAsyncComponent<T>;
		readonly verify: (
			component: BindleStorageAsyncComponent<T>,
			hosts: BindleStorageAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
		],
		"bindle_storage",
	);
}

export type BindleStorageQueueAsyncImports = BindleStorageAsyncImports &
	BindleQueueAsyncImports;
export interface BindleStorageQueueAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleStorageQueueAsyncImports,
	) => T | Promise<T>;
}
export interface BindleStorageQueueAsyncHosts extends BindleStorageAsyncHosts {
	readonly queue: DurableQueueWitHost;
}
export function instantiateBindleStorageQueueAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	queue: DurableQueueWitHost,
	options: {
		readonly component: BindleStorageQueueAsyncComponent<T>;
		readonly verify: (
			component: BindleStorageQueueAsyncComponent<T>,
			hosts: BindleStorageQueueAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket, queue });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
			{
				host: queue,
				interfaceName: DURABLE_QUEUE_WIT_INTERFACE,
				alias: "hobo:queue/queue",
			},
		],
		"bindle_storage_queue",
	);
}

export type BindleMessagingStorageAsyncImports =
	BindleStorageQueueAsyncImports & DurableMessagingAsyncImports;
export interface BindleMessagingStorageAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleMessagingStorageAsyncImports,
	) => T | Promise<T>;
}
export interface BindleMessagingStorageAsyncHosts
	extends BindleStorageQueueAsyncHosts {
	readonly topics: DurableMessagingWitHost;
}
export function instantiateBindleMessagingStorageAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	queue: DurableQueueWitHost,
	topics: DurableMessagingWitHost,
	options: {
		readonly component: BindleMessagingStorageAsyncComponent<T>;
		readonly verify: (
			component: BindleMessagingStorageAsyncComponent<T>,
			hosts: BindleMessagingStorageAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket, queue, topics });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
			{
				host: queue,
				interfaceName: DURABLE_QUEUE_WIT_INTERFACE,
				alias: "hobo:queue/queue",
			},
			{
				host: topics,
				interfaceName: DURABLE_MESSAGING_WIT_INTERFACE,
				alias: "hobo:durable-messaging/messaging",
			},
		],
		"bindle_messaging_storage",
	);
}
