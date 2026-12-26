import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const settings = `[ca]
default_ca = test
[test]
new_certs_dir = .
database = index.txt
rand_serial = yes
unique_subject = no
default_md = sha256
policy = names
copy_extensions = copy
[names]
commonName = supplied
`;

export function testAuthority() {
	const directory = mkdtempSync(join(tmpdir(), "nod-certificates-"));
	const openssl = (...args: readonly string[]) =>
		execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
	const newKey = [
		"-nodes",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
	];
	const read = (name: string) => readFileSync(join(directory, name), "utf8");
	writeFileSync(join(directory, "ca.cnf"), settings);
	writeFileSync(join(directory, "index.txt"), "");
	openssl(
		...["req", "-x509", ...newKey, "-days", "1", "-subj", "/CN=Nod test"],
		...["-keyout", "ca.key", "-out", "ca.pem"],
	);
	return {
		root: read("ca.pem"),
		issue(name: string, until = "20991231235959Z") {
			openssl(
				...["req", "-new", ...newKey, "-subj", "/CN=leaf"],
				...["-addext", `subjectAltName=DNS:${name}`],
				...["-keyout", "leaf.key", "-out", "leaf.csr"],
			);
			openssl(
				...["ca", "-batch", "-notext", "-config", "ca.cnf"],
				...["-keyfile", "ca.key", "-cert", "ca.pem"],
				...["-startdate", "20200101000000Z", "-enddate", until],
				...["-in", "leaf.csr", "-out", "leaf.pem"],
			);
			return { cert: read("leaf.pem"), key: read("leaf.key") };
		},
		[Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }),
	};
}
