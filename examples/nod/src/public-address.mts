import {
	createHash,
	randomBytes,
	randomUUID,
	X509Certificate,
} from "node:crypto";
import type { Resolver } from "node:dns/promises";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cueParser, type Parsed } from "@hobo/core/cue";
import { isJsonObject, isJsonString, parseJsonValue } from "@hobo/core/json";
import { canonicalDomain, domainClaim } from "@hobo/management/operations";

import type { PublicAddress as AddressRecord } from "./_generated/cue/nod_address/types.ts";
import { PublicAddress as validateAddress } from "./_generated/cue/nod_address/validate.ts";

const addressParser = cueParser<"PublicAddress", AddressRecord>(
	"PublicAddress",
	validateAddress,
);

export type PublicAddress = Parsed<"PublicAddress", AddressRecord>;

export interface AddressChange {
	readonly baseDomain?: string | undefined;
	readonly acmeDirectory?: string | undefined;
	readonly acmeRoot?: string | undefined;
}

const recordOf = (home: string) =>
	join(home, "local-containers", "nod-address.json");

export function hostOf({
	baseDomain,
	proof,
}: Pick<PublicAddress, "baseDomain" | "proof">) {
	const label = createHash("sha256").update(proof).digest("hex").slice(0, 20);
	return canonicalDomain(`nod-${label}.${baseDomain}`);
}

export const originOf = (address: PublicAddress | undefined) =>
	address?.active ? `https://${hostOf(address)}` : undefined;

const readIfPresent = (path: string) =>
	readFile(path, "utf8").catch((error) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	});

export async function readAddress(home: string) {
	const text = await readIfPresent(recordOf(home));
	return text === undefined ? undefined : addressParser.parse(JSON.parse(text));
}

export const thisProject = join(import.meta.dirname, "..");

export async function approvedOrigin(home: string, projectDir = thisProject) {
	const id = createHash("sha256")
		.update(await realpath(projectDir))
		.digest("hex");
	const text = await readIfPresent(
		join(home, "local-containers", `${id}.json`),
	);
	const approval = text === undefined ? undefined : parseJsonValue(text);
	return isJsonObject(approval) && isJsonString(approval.publicOrigin)
		? approval.publicOrigin
		: undefined;
}

export type ServedAddress = Pick<
	PublicAddress,
	"certificateAuthority" | "proof"
> & { readonly host: string };

export async function servedAddress(
	home: string,
	projectDir = thisProject,
): Promise<ServedAddress | undefined> {
	const origin = await approvedOrigin(home, projectDir);
	if (origin === undefined) return undefined;
	const kept = await readAddress(home);
	if (!kept)
		throw new Error(
			"The record of Nod’s public address is missing. Prepare Nod again with --base-domain.",
		);
	const { certificateAuthority, proof } = kept;
	return {
		host: new URL(origin).hostname,
		proof,
		...(certificateAuthority && { certificateAuthority }),
	};
}

export async function saveAddress(home: string, address: PublicAddress) {
	const path = recordOf(home);
	const temporary = `${path}.${randomUUID()}`;
	try {
		await writeFile(temporary, JSON.stringify(address), {
			flag: "wx",
			mode: 0o600,
		});
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function readRoot(path: string) {
	const text = await readFile(path, "utf8");
	try {
		if (text.split("-----BEGIN CERTIFICATE-----").length === 2)
			return new X509Certificate(text).toString();
	} catch {}
	throw new Error("--acme-root needs a PEM file that holds one certificate.");
}

async function certificateAuthority(
	{ acmeDirectory, acmeRoot }: AddressChange,
	kept: PublicAddress | undefined,
) {
	if (!acmeDirectory) {
		if (acmeRoot !== undefined)
			throw new Error("--acme-root needs --acme-directory.");
		return acmeDirectory === undefined && kept?.certificateAuthority
			? { certificateAuthority: kept.certificateAuthority }
			: {};
	}
	return {
		certificateAuthority: {
			directory: acmeDirectory,
			...(acmeRoot !== undefined && {
				root: await readRoot(acmeRoot),
			}),
		},
	};
}

export async function changeAddress(
	home: string,
	change: AddressChange,
	resolver?: Pick<Resolver, "resolveTxt">,
) {
	const kept = await readAddress(home);
	if (change.baseDomain === undefined) {
		if (change.acmeDirectory !== undefined || change.acmeRoot !== undefined)
			throw new Error("--acme-directory and --acme-root need --base-domain.");
		return kept;
	}
	if (change.baseDomain === "")
		return kept && addressParser.parse({ ...kept, active: false });
	const next = addressParser.parse({
		schemaVersion: "hobo.nod-address/v1",
		baseDomain: canonicalDomain(change.baseDomain),
		proof: kept?.proof ?? randomBytes(32).toString("hex"),
		active: true,
		...(await certificateAuthority(change, kept)),
	});
	const host = hostOf(next);
	if (kept?.active && hostOf(kept) === host) return next;
	switch (await domainClaim(host, next.proof, resolver)) {
		case "foreign":
			throw new Error(
				`_hobo.${host} already holds a TXT record for another owner, or the base domain answers every name with one. HoBo did not take this address. Remove that record or choose another --base-domain.`,
			);
		case "unreadable":
			throw new Error(
				`DNS for _hobo.${host} did not answer, so HoBo cannot tell whether the address is free. Check the connection, then prepare again.`,
			);
	}
	if (!kept) await saveAddress(home, { ...next, active: false });
	return next;
}

export function dnsRecords(address: PublicAddress) {
	const host = hostOf(address);
	return [
		`_hobo.${host}  TXT  ${address.proof}`,
		`${host}  A or AAAA  <this server's public address>`,
	];
}
