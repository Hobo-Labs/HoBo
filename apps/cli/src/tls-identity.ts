import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";

export function certificateServes(
	cert: string,
	origin: string,
	nowMs: number,
): boolean {
	const certificate = new X509Certificate(cert);
	const hostname = new URL(origin).hostname.replace(/^\[|\]$/gu, "");
	return (
		(isIP(hostname)
			? certificate.checkIP(hostname)
			: certificate.checkHost(hostname)) !== undefined &&
		nowMs >= Date.parse(certificate.validFrom) &&
		nowMs < Date.parse(certificate.validTo)
	);
}
