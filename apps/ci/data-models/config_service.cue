package ci

#RelayConfigService: {
	access:         "read-only"
	holds:          ["config-document", "secrets"]
	authentication: "workload-identity"
	refreshSeconds: int & >0 & <=4294967295
}
