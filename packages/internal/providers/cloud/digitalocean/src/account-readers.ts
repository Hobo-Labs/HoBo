import { type HttpTransport, ResolverError } from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import { compareCodeUnits } from "@hobo/core/order";
import {
	assertListPages,
	type DigitalOceanResolverOptions,
	expectOk,
	nestedRecord,
	optionalBoolean,
	optionalInteger,
	optionalString,
	PAGE_SIZE,
	resolveToken,
	send,
} from "./resolvers.js";

export interface DigitalOceanReadOptions
	extends Pick<
		DigitalOceanResolverOptions,
		"resolveCredential" | "maxListPages"
	> {
	readonly transport: HttpTransport;
	readonly credentialRef: string;
}

export interface DigitalOceanDropletSize {
	readonly slug: string;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
	readonly hourlyUsdMicros: number;
	readonly monthlyUsdMicros: number;
	readonly regions: readonly string[];
	readonly available: boolean;
}

export interface DigitalOceanAccount {
	readonly uuid: string;
	readonly teamUuid?: string;
	readonly status: "active" | "warning" | "locked";
	readonly dropletLimit: number;
}

function unreadable(detail: string): ResolverError {
	return new ResolverError("RESOLVER_OUTPUT_UNPARSEABLE", detail);
}

function usdMicrosRoundedUp(value: JsonValue | undefined): number | undefined {
	if (!isJsonNumber(value) || value <= 0) return undefined;
	const match = /^(\d+)(?:\.(\d+))?$/u.exec(String(value));
	if (match === null) return undefined;
	const [, whole = "", fraction = ""] = match;
	const micros =
		Number(`${whole}${fraction.slice(0, 6).padEnd(6, "0")}`) +
		(/[1-9]/u.test(fraction.slice(6)) ? 1 : 0);
	return Number.isSafeInteger(micros) ? micros : undefined;
}

function quotableSize(record: JsonObject): DigitalOceanDropletSize | undefined {
	const slug = optionalString(record, "slug");
	const vcpus = optionalInteger(record, "vcpus");
	const memoryMb = optionalInteger(record, "memory");
	const diskGb = optionalInteger(record, "disk");
	const hourlyUsdMicros = usdMicrosRoundedUp(record.price_hourly);
	const monthlyUsdMicros = usdMicrosRoundedUp(record.price_monthly);
	const available = optionalBoolean(record, "available");
	const { regions } = record;
	if (
		slug === undefined ||
		vcpus === undefined ||
		memoryMb === undefined ||
		diskGb === undefined ||
		hourlyUsdMicros === undefined ||
		monthlyUsdMicros === undefined ||
		available === undefined ||
		!Array.isArray(regions) ||
		!regions.every(isJsonString)
	)
		return undefined;
	return Object.freeze({
		slug,
		vcpus,
		memoryMb,
		diskGb,
		hourlyUsdMicros,
		monthlyUsdMicros,
		regions: Object.freeze([...regions].sort(compareCodeUnits)),
		available,
	});
}

export async function readDropletSizes(
	options: DigitalOceanReadOptions,
): Promise<readonly DigitalOceanDropletSize[]> {
	const maxListPages = assertListPages(options.maxListPages);
	const token = await resolveToken(options, options.resolveCredential);
	const sizes = new Map<string, DigitalOceanDropletSize>();
	let listed = 0;
	for (let page = 1; page <= maxListPages; page += 1) {
		const { sizes: items } = expectOk(
			await send(
				{ transport: options.transport, token },
				{ method: "GET", path: `/v2/sizes?page=${page}&per_page=${PAGE_SIZE}` },
			),
			"digitalocean list sizes",
		);
		if (!Array.isArray(items) || !items.every(isJsonObject))
			throw unreadable(
				"digitalocean list sizes: the answer holds no readable list of sizes",
			);
		listed += items.length;
		for (const size of items.map(quotableSize)) {
			if (size === undefined) continue;
			if (sizes.has(size.slug))
				throw unreadable(
					`digitalocean list sizes: ${size.slug} is listed twice, so its price is ambiguous`,
				);
			sizes.set(size.slug, size);
		}
		if (items.length < PAGE_SIZE) {
			if (listed > 0 && sizes.size === 0)
				throw unreadable(
					"digitalocean list sizes: no listed size has a usable price, capacity and region list",
				);
			return Object.freeze(
				[...sizes.values()].sort((left, right) =>
					compareCodeUnits(left.slug, right.slug),
				),
			);
		}
	}
	throw new ResolverError(
		"RESOLVER_PROVIDER_REJECTED",
		`digitalocean list sizes: read ${maxListPages} pages without reaching the end; raise maxListPages`,
	);
}

export async function readDigitalOceanAccount(
	options: Omit<DigitalOceanReadOptions, "maxListPages">,
): Promise<DigitalOceanAccount> {
	const token = await resolveToken(options, options.resolveCredential);
	const account = nestedRecord(
		expectOk(
			await send(
				{ transport: options.transport, token },
				{ method: "GET", path: "/v2/account" },
			),
			"digitalocean read account",
		),
		"account",
	);
	const uuid = optionalString(account, "uuid");
	const teamUuid = optionalString(nestedRecord(account, "team"), "uuid");
	const status = optionalString(account, "status");
	const dropletLimit = optionalInteger(account, "droplet_limit");
	if (
		uuid === undefined ||
		dropletLimit === undefined ||
		(status !== "active" && status !== "warning" && status !== "locked")
	)
		throw unreadable(
			"digitalocean read account: the answer holds no usable uuid, status or droplet_limit; the token needs the account:read and droplet:read scopes",
		);
	return Object.freeze({
		uuid,
		...(teamUuid === undefined ? undefined : { teamUuid }),
		status,
		dropletLimit,
	});
}
