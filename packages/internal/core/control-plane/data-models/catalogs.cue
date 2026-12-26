package catalogs

import "strings"

#OrganizationId: =~"^[a-z0-9][a-z0-9-]{0,63}$"
#EntryId:        =~"^[a-z0-9][a-z0-9._-]{0,63}$"
#SharedId:       =~"^[^\\p{C}\\p{Z}]{1,200}$"
#EntryKind:      "provider" | "template"
#Line:           =~"^[^\\p{C}\\p{Z}](?:[^\\p{C}\\p{Zl}\\p{Zp}]{0,238}[^\\p{C}\\p{Z}])?$"
#Title:          #Line & strings.MaxRunes(80)
#Reason:         "" | #Line
#Content:        strings.MinRunes(1) & strings.MaxRunes(20000)
#Digest:         =~"^sha256:[a-f0-9]{64}$"

#UnlistedState: "approved" | "blocked"
#DecidedState:  "approved" | "deprecated" | "blocked"
#PrivateState:  #DecidedState | "retired"
#EntryState:    "proposed" | #PrivateState

#CatalogEntry: {
	kind:    #EntryKind
	id:      #EntryId
	title:   #Title
	summary: #Reason
	content: #Content
	digest:  #Digest
}

#SharedDecision: {
	kind:   #EntryKind
	id:     #SharedId
	state:  #DecidedState
	reason: #Reason
}

#PrivateEntry: {
	entry:  #CatalogEntry
	state:  #EntryState
	reason: #Reason
}

#Catalog: {
	organization: #OrganizationId
	unlisted:     #UnlistedState
	shared!:      [...#SharedDecision]
	private!:     [...#PrivateEntry]
}

#UnlistedSet: {
	organization: #OrganizationId
	unlisted:     #UnlistedState
}

#SharedEntryDecided: {
	organization: #OrganizationId
	decision:     #SharedDecision
}

#PrivateEntryProposed: {
	organization: #OrganizationId
	entry:        #CatalogEntry
}

#PrivateEntryDecided: {
	organization: #OrganizationId
	kind:         #EntryKind
	id:           #EntryId
	digest:       #Digest
	state:        #PrivateState
	reason:       #Reason
}
