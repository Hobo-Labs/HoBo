package contributed_app

import "strings"

#AppId: =~"^[a-z0-9]+(-[a-z0-9]+)*$" & strings.MaxRunes(64)
#Name:  =~"^[^<>\\p{C}\\p{Z}]([^<>\\p{C}\\p{Zl}\\p{Zp}]*[^<>\\p{C}\\p{Z}])?$" & strings.MaxRunes(64)
#Line:  =~"^[^<>\\p{C}\\p{Z}]([^<>\\p{C}\\p{Zl}\\p{Zp}]*[^<>\\p{C}\\p{Z}])?$" & strings.MaxRunes(240)
#PublicName: #Name &
	!~"(?i)(verified|certified|official|endorsed)" &
	!~"[\\x{FF01}-\\x{FF5E}\\x{1D400}-\\x{1D7FF}\\x{2460}-\\x{24FF}]" &
	!~"\\p{Latin}.*[\\p{Cyrillic}\\p{Greek}]|[\\p{Cyrillic}\\p{Greek}].*\\p{Latin}"
#Version:   =~"^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$" & strings.MaxRunes(64)
#WebLink:   =~"^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~@/#?&=%-]*)?$" & strings.MaxRunes(300)
#Reference: =~"^owner://[A-Z][A-Z0-9_]{0,127}$" & !~"^owner://HOBO_"
#Folder:    =~"^(\\.|[A-Za-z0-9_][A-Za-z0-9._-]*(/[A-Za-z0-9_][A-Za-z0-9._-]*)*)$" & strings.MaxRunes(200)

#Contributor: {
	name: #PublicName
	url:  #WebLink
}

#Source: {
	repository: =~"^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9_~][A-Za-z0-9._-]*)+$" & strings.MaxRunes(300)
	revision:   =~"^[0-9a-f]{40}$"
}

#DataFlow: {
	what: #Line
	goes: #Line
}

#Setting: {
	question: #Line
	options!: [#Line, #Line, ...#Line]
	standard: #Line
}

#Credential: {
	name:      #Name
	reference: #Reference
	purpose:   #Line
}

#Output: {
	name:       #Name
	use:        #Line
	reference?: #Reference
}

#HealthProbe: {
	target: #AppId
	path:   =~"^/[A-Za-z0-9._~/-]*$" & strings.MaxRunes(200)
	status: int & >=200 & <=499
}

#Teardown: {
	removes!: [#Line, ...#Line]
	keeps!:   [...#Line]
}

#Notice: {
	subject: #Name
	license: #Name
	url:     #WebLink
}

#Evidence: {...}

#Target: {
	id:        #AppId
	name:      #Name
	offer:     #Line
	evidence!: #Evidence
}

#ContributedApp: {
	schemaVersion!:    "hobo.contributed-app/v1"
	id:                #AppId
	title:             #PublicName
	version:           #Version
	outcome:           #Line
	contributor!:      #Contributor
	support:           #WebLink
	folder:            #Folder
	source?:           #Source
	requirements!:     [#Line, ...#Line]
	settings!:         [...#Setting]
	credentials!:      [...#Credential]
	generatedSecrets!: [...#Credential]
	data!:             [#DataFlow, ...#DataFlow]
	targets!:          [#Target, ...#Target]
	health!:           [#HealthProbe, ...#HealthProbe]
	firstUse!:         [#Line, ...#Line]
	outputs!:          [#Output, ...#Output]
	teardown!:         #Teardown
	notices!:          [#Notice, ...#Notice]
}
