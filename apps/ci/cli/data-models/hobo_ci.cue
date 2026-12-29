package hobo_ci

#SecretStore: "infisical" | "1password"

#GithubConnectionConfig: {
	relayUrl:    =~"^https://[^/?#]+$"
	owner:       =~"^[A-Za-z0-9-]{1,39}$"
	ownerId:     int & >0
	secretStore: #SecretStore
}

#GithubConnectionStep: {
	id:      "github-app"
	outcome: "created" | "unchanged" | "would-create"
	detail:  string
}

#GithubAppCredentialRefs: {
	store:      #SecretStore
	references: [...=~"^(infisical|op)://"] & [_, _, _, _, _]
}
