import { NODATA, NOTFOUND, Resolver } from "node:dns/promises";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { domainClaim } from "@hobo/management/operations";

import type { ServedAddress } from "./public-address.mts";

export const ownerHeader = "x-hobo-owner";

export type AddressCheck =
	| Readonly<{ ready: true }>
	| Readonly<{
			ready: false;
			cause: "dns" | "owner" | "connection" | "certificate" | "origin";
			reason: string;
	  }>;

export interface Lookups extends Pick<Resolver, "resolveTxt"> {
	resolve4(host: string): Promise<string[]>;
	resolve6(host: string): Promise<string[]>;
}

export const failed = (
	cause: Extract<AddressCheck, { ready: false }>["cause"],
	reason: string,
): AddressCheck => ({ ready: false, cause, reason });

const codeOf = (error: Error) => ("code" in error ? String(error.code) : "");

async function records(lookup: Promise<string[]>) {
	try {
		return await lookup;
	} catch (error) {
		const code = error instanceof Error ? codeOf(error) : "";
		if (code === NODATA || code === NOTFOUND) return [];
		throw error;
	}
}

function certificateProblem(code: string, host: string) {
	switch (code) {
		case "CERT_HAS_EXPIRED":
			return `The certificate for ${host} has expired. Check that ports 80 and 443 reach this server, so that the proxy can renew it.`;
		case "CERT_NOT_YET_VALID":
			return `The certificate for ${host} is not valid yet. Check the clock on this server.`;
		case "ERR_TLS_CERT_ALTNAME_INVALID":
			return `The server answered with a certificate for another name, not ${host}.`;
		case "DEPTH_ZERO_SELF_SIGNED_CERT":
		case "SELF_SIGNED_CERT_IN_CHAIN":
		case "UNABLE_TO_GET_ISSUER_CERT":
		case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
		case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
			return `The certificate for ${host} does not lead to a trusted authority.`;
	}
	if (code === "EPROTO" || /^(?:ERR_SSL|CERT)_/u.test(code))
		return `${host} has no usable certificate yet. Check that ports 80 and 443 reach this server, then wait for the proxy to get one.`;
	return undefined;
}

function answer(
	host: string,
	ip: string,
	port: number,
	ca: string | undefined,
	signal: AbortSignal,
) {
	return new Promise<IncomingMessage>((resolve, reject) => {
		const sent = request(
			{
				host: ip,
				port,
				servername: host,
				path: "/api/session",
				headers: {
					host,
					origin: `https://${host}`,
					accept: "application/json",
				},
				agent: false,
				rejectUnauthorized: true,
				...(ca !== undefined && { ca }),
				signal,
			},
			(response) => {
				response.on("error", () => undefined);
				response.destroy();
				resolve(response);
			},
		);
		sent.on("error", reject);
		sent.end();
	});
}

export async function checkAddress(
	{ certificateAuthority, host, proof }: ServedAddress,
	{
		port = 443,
		resolver = new Resolver({ timeout: 1000, tries: 2 }),
		signal,
		waitMs = 7000,
	}: {
		readonly port?: number;
		readonly resolver?: Lookups;
		readonly signal?: AbortSignal;
		readonly waitMs?: number;
	} = {},
): Promise<AddressCheck> {
	const limit = AbortSignal.any([
		...(signal ? [signal] : []),
		AbortSignal.timeout(waitMs),
	]);
	const expired = limit.aborted
		? Promise.resolve(undefined)
		: once(limit, "abort").then(() => undefined);
	const lookups = Promise.all([
		domainClaim(host, proof, resolver),
		Promise.all([
			records(resolver.resolve4(host)),
			records(resolver.resolve6(host)),
		]).then(
			(lists) => lists.flat(),
			() => undefined,
		),
	]);
	const [claim = "unreadable", found] =
		(await Promise.race([lookups, expired])) ?? [];
	if (claim === "unreadable" || !found)
		return failed("dns", `DNS for ${host} did not answer.`);
	if (claim === "foreign")
		return failed(
			"owner",
			`The TXT record at _hobo.${host} belongs to another owner.`,
		);
	if (claim === "vacant")
		return failed(
			"dns",
			`Create the TXT record _hobo.${host} that shows this address is yours.`,
		);
	if (!found.length)
		return failed(
			"dns",
			`Point an A or AAAA record for ${host} at this server.`,
		);
	const checks = await Promise.all(
		found.map((ip) =>
			answer(host, ip, port, certificateAuthority?.root, limit).then(
				({ headers, statusCode }): AddressCheck => {
					if (headers[ownerHeader] !== proof)
						return failed(
							"owner",
							`${host} at ${ip} is served by something other than this installation.`,
						);
					if ([403, 502, 503].includes(statusCode ?? 0))
						return failed(
							"origin",
							`Nod does not answer for https://${host}. Run hobo down, then hobo up, and check again.`,
						);
					if (
						statusCode !== 401 ||
						headers["content-type"]?.split(";")[0] !== "application/json"
					)
						return failed(
							"origin",
							`https://${host} answered without Nod's sign-in check.`,
						);
					return { ready: true };
				},
				(error): AddressCheck => {
					const problem =
						error instanceof Error && certificateProblem(codeOf(error), host);
					return problem
						? failed("certificate", problem)
						: failed(
								"connection",
								`${host} at ${ip} did not answer on port ${port}.`,
							);
				},
			),
		),
	);
	return checks.find(({ ready }) => !ready) ?? { ready: true };
}
