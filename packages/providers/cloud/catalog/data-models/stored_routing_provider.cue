package catalog

#StoredRoutingProvider: {
	legacyProvider?: 0
	providerId:      string & =~"^\\S(?:[\\s\\S]*\\S)?$"
} | {
	legacyProvider: 1
	providerId?:    "" | "simple"
} | {
	legacyProvider: 2
	providerId?:    "" | "cloudflare"
} | {
	legacyProvider: 3
	providerId?:    "" | "funnel"
} | {
	legacyProvider: 4
	providerId?:    "" | "vercel"
} | {
	legacyProvider: 5
	providerId?:    "" | "lakebed"
} | {
	legacyProvider: 6
	providerId?:    "" | "other"
}
