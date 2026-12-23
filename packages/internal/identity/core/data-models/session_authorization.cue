package session_authorization

#Text:    string & !=""
#Instant: int & >=0 & <=9007199254740991
#Version: int & >=1 & <=9007199254740991

#SessionActor: {
	kind!: "user" | "service" | "workload" | "agent"
	id!:   #Text
	...
}

#SessionScope: {
	port!:     #Text
	resource!: #Text
	verbs!:    [...#Text]
	...
}

#SessionDelegation: {
	expiresAtMs!: #Instant
	revoked!:     bool
	scope!:       [...#SessionScope]
	...
}

#SessionRequest: {
	issuer!:   #Text
	audience!: #Text
	relay!:    #Text
	tenant!:   #Text
	project!:  #Text
	owner!:    #Text
	actor!:    #SessionActor
	version!:  #Version
	handle!:   #Text
	port!:     #Text
	resource!: #Text
	verb!:     #Text
	...
}

#EndUserSessionGrant: {
	issuer!:      #Text
	audience!:    #Text
	relay!:       #Text
	tenant!:      #Text
	project!:     #Text
	owner!:       #Text
	actor!:       #SessionActor
	version!:     #Version
	expiresAtMs!: #Instant
	revoked!:     bool
	scope!:       [...#SessionScope]
	delegation?:  #SessionDelegation
	...
}
