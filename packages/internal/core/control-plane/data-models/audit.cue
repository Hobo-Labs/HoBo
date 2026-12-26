package audit

#Text:   =~"^[^\\p{C}]{1,200}$"
#Minute: =~"^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]$"
#Cursor: =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z~[0-9]{1,15}~[^\\p{C}]{1,512}$"

#PlainPrincipal: =~"^(?:did:[a-z0-9]+:[A-Za-z0-9._:%-]{1,180}|[A-Za-z0-9._-]{1,253}/[A-Za-z0-9._:%-]{1,255})$"

#AuditQuery: {
	actor?:       #Text
	resource?:    #Text
	action?:      #Text
	from?:        #Minute
	until?:       #Minute
	credentials?: bool
	before?:      #Cursor
}

#AuditActor: {
	kind: "user" | "agent" | "service" | "system"
	id:   string
}

#AuditResource: {
	kind: "organization" | "workspace" | "project" | "member" | "resource"
	id:   string
}

#AuditEvent: {
	id:          string
	at:          string
	action:      string
	actor:       #AuditActor
	onBehalfOf?: #AuditActor
	resource:    #AuditResource
	project?:    string
	role?:       "owner" | "operator" | "viewer"
}

#AuditPage: {
	events!: [...#AuditEvent]
	older?:  #Cursor
}
