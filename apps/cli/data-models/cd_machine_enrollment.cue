package controller

import "list"

#MachineEnrollment: {
	targetId:     #Hash
	releaseId:    #Hash
	memberKey:    #Id
	reconcilerId: #Id
	spec: {
		schemaVersion!: "hobo.application/v1"
		kind!:          "static"
		bindle:         #Id
		version:        #Id
		platform:       "portable" | "linux" | "darwin" | "win32"
		arch:           "universal" | "arm64" | "x64"
		entry:          string
		files!:         [...string] & list.MinItems(1) & list.MaxItems(254) & list.UniqueItems()
	}
	files!: [...{
		path:   string
		size:   #Count & <=67108864
		digest: #Hash
	}] & list.MinItems(1) & list.MaxItems(254)
	yardBinding: {
		station:             #Id
		junction:            #Id
		yard:                #Id
		provider!:           "hobo-application"
		productId!:          "hobo.application/v1"
		binding:             string & !=""
		configurationDigest: #Hash
		service:             #Id
		kind!:               "static"
		freight:             #Hash
		artifactDigest:      #Hash
	}
}
