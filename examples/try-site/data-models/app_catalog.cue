package app_catalog

import "strings"

#AppId:    =~"^[a-z0-9]+(-[a-z0-9]+)*$" & strings.MaxRunes(64)
#Title:    =~"^[^<>\\p{C}\\p{Z}]([^<>\\p{C}\\p{Zl}\\p{Zp}]*[^<>\\p{C}\\p{Z}])?$" & strings.MaxRunes(64)
#Line:     =~"^[^<>\\p{C}\\p{Z}]([^<>\\p{C}\\p{Zl}\\p{Zp}]*[^<>\\p{C}\\p{Z}])?$" & strings.MaxRunes(400)
#Revision: =~"^[0-9a-f]{40}$"
#WebLink:  =~"^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~/#?&=%-]*)?$" & strings.MaxRunes(300)
#RecipeId: =~"^recipe\\.[a-z0-9]+(-[a-z0-9]+)*(\\.[a-z0-9]+(-[a-z0-9]+)*)*/v[1-9][0-9]*$"

#Page: {
	anchor:    #AppId
	group:     "web" | "interactive"
	order:     int & >=0 & <=9999
	icon:      #AppId
	source:    #Title
	heading:   #Title
	intro:     #Line
	startNote: #Line
}

#Sample: {
	input:  #Line
	result: #Line
}

#DataFlow: {
	what: #Line
	goes: #Line
}

#UntestedResources: {
	status!: "not-tested"
	note:    #Line
}

#TestedResources: {
	status!:  "tested"
	target:   #AppId
	revision: #Revision
	date:     =~"^([0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))|([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)-02-29)$"
	cpus:     int & >=1 & <=1024
	memoryMb: int & >=1 & <=16777216
	diskMb:   int & >=1 & <=1073741824
	record:   #WebLink
}

#MinimumResources: #UntestedResources | #TestedResources

#SetupDecision: {
	question: #Line
	options!: [#Line, #Line, ...#Line]
	standard: #Line
}

#HealthProbe: {
	target: #AppId
	path:   =~"^/[A-Za-z0-9._~/-]*$"
	status: int & >=200 & <=499
}

#Probed: {
	status!: "probed"
	probes!: [#HealthProbe, ...#HealthProbe]
}

#Unprobed: {
	status!: "none"
	reason:  #Line
}

#Health: #Probed | #Unprobed

#CredentialReference: {
	name:      #Title
	reference: =~"^owner://[A-Z][A-Z0-9_]{0,127}$"
	purpose:   #Line
	scope:     "shared" | "per-install"
}

#SupportDocument: {
	path:     =~"^([a-z0-9][A-Za-z0-9._-]*/)*[A-Za-z0-9][A-Za-z0-9_-]*\\.md$"
	section?: =~"^[a-z0-9][a-z0-9_-]*$"
}

#SourcePath: =~"^([a-z0-9][A-Za-z0-9._-]*/)+[A-Za-z0-9][A-Za-z0-9._-]*$" & strings.MaxRunes(200)

#Link: {
	title: #Title
	url:   #WebLink
}

#Upstream: {
	repository: #WebLink
	revision:   #Revision
}

#ListingTarget: {
	id:        #AppId
	name:      #Title
	offer:     #Line
	evidence!: {...}
	source?:   [#SourcePath, ...#SourcePath]
}

#AppListing: {
	schemaVersion!:   "hobo.app-listing/v1"
	id:               #AppId
	title:            #Title
	outcome:          #Line
	page:             #Page
	sample:           #Sample
	data!:            [#DataFlow, ...#DataFlow]
	requirements!:    [#Line, ...#Line]
	minimumResources: #MinimumResources
	setup!:           [...#SetupDecision]
	health!:          #Health
	credentials!:     [...#CredentialReference]
	firstUse!:        [#Line, ...#Line]
	how:              #Line
	links!:           [...#Link]
	support:          #SupportDocument
	recipes!:         [...#RecipeId]
	targets!:         [#ListingTarget, ...#ListingTarget]
	upstream?:        #Upstream
}
