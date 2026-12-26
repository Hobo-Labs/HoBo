package localcontainers

import "strings"

#LocalContainerAsset: {
	path!:   string
	sha256!: =~"^[a-f0-9]{64}$"
}

#LocalContainerDestination: {
	minFreeDiskMib!: int & >=0 & <=1073741824
	adoptedVolumes!: [...=~"^[a-z][a-z0-9-]{0,62}$"]
}

#PublicOrigin: strings.MaxRunes(261) & =~"^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$"

#LocalContainerApproval: {
	schemaVersion!: "hobo.local-containers/v1"
	projectDir!:    string
	composeSha256!: =~"^[a-f0-9]{64}$"
	images!:        {[=~"^[a-z][a-z0-9-]{0,62}$"]: =~"^sha256:[a-f0-9]{64}$"}
	assets!:        {[=~"^[A-Z][A-Z0-9_]{0,63}$"]: #LocalContainerAsset}
	files!:         {[string]: =~"^[a-f0-9]{64}$"}
	trialSeconds?:  int & >=60 & <=604800
	socketService?: =~"^[a-z][a-z0-9-]{0,62}$"
	secrets!:       {[=~"^[A-Z][A-Z0-9_]{0,63}$"]: "hex" | "base64"}
	accessSecret?:  =~"^[A-Z][A-Z0-9_]{0,63}$"
	destination?:   #LocalContainerDestination
	publicOrigin?:  #PublicOrigin
}
