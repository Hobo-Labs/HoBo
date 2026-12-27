export const MANIFEST_IDS = Object.freeze({
	aws: "@hobo/cloud-aws",
	azure: "@hobo/cloud-azure",
	gcp: "@hobo/cloud-gcp",
	cloudflare: "@hobo/cloud-cloudflare",
	digitalocean: "@hobo/cloud-digitalocean",
	hetzner: "@hobo/cloud-hetzner",
	hostinger: "@hobo/cloud-hostinger",
	kubernetes: "@hobo/cloud-kubernetes",
	netlify: "@hobo/cloud-netlify",
	vercel: "@hobo/cloud-vercel",
	railway: "@hobo/cloud-railway",
	npm: "@hobo/cloud-npm",
	"oci-registry": "@hobo/cloud-oci-registry",
	github: "@hobo/cloud-github",
	neon: "@hobo/data-neon",
	prisma: "@hobo/data-prisma-postgres",
	upstash: "@hobo/data-upstash",
	lakebed: "@hobo/cloud-lakebed",
	convex: "@hobo/data-convex",
	flux: "@hobo/cloud-flux",
	webernetes: "@hobo/cloud-webernetes",
	"browser-wasm": "@hobo/cloud-browser-wasm",
});

const NATIVE_IDS = new Map<string, string>();
for (const [native, manifest] of Object.entries(MANIFEST_IDS))
	NATIVE_IDS.set(manifest, native);

export const catalogDecisionId = (provider: string): string =>
	NATIVE_IDS.get(provider) ?? provider;
