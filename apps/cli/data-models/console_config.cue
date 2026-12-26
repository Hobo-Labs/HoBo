package console

#HttpsOrigin: =~"^https://[a-z0-9.-]{1,253}(:[1-9][0-9]{0,4})?$"
#HttpsUrl:    =~"^https://[a-z0-9.-]{1,253}(:[1-9][0-9]{0,4})?(/[A-Za-z0-9._~/-]{0,511}[A-Za-z0-9_~-])?$"
#Text:        =~"^[^\\p{C}]{1,256}$"

#OwnerSecret: =~"^owner://[A-Z][A-Z0-9_]{0,127}$"

#ProviderName: =~"^[a-z0-9-]{1,40}$" & !="callback"

#ConsoleProvider: {
	name!:         #ProviderName
	kind!:         "oidc" | "atproto"
	issuer!:       #HttpsUrl
	clientId!:     #Text
	clientSecret?: #OwnerSecret
	scopes?:       [...#Text]
}

#ConsolePerson: {
	principal!: #Text
	tenant!:    #Text
}

#ConsoleClaim: {
	tenant!: #Text
	issuer!: #HttpsUrl
	claim!:  #Text
	equals!: #Text
}

#ConsoleMarketplace: {
	registry!: #HttpsOrigin | =~"^http://(localhost|127\\.0\\.0\\.1):[1-9][0-9]{0,4}$"
	trust!:    #Text
}

#ConsoleConfig: {
	v!:              1
	origin!:         #HttpsOrigin | =~"^http://localhost:[1-9][0-9]{0,4}$"
	signIn!:         [#ConsoleProvider, ...#ConsoleProvider]
	people?:         [...#ConsolePerson]
	claims?:         [...#ConsoleClaim]
	operatorTenant?: #Text
	marketplace?:    #ConsoleMarketplace
}
