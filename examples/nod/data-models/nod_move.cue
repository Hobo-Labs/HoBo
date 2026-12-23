package nod_move

import "list"

#Digest:       =~"^sha256:[0-9a-f]{64}$"
#Revision:     =~"^[0-9a-f]{40}$"
#Label:        =~"^[a-z0-9][a-z0-9-]{0,63}$"
#Bytes:        int & >=0 & <=1125899906842624
#Milliseconds: int & >=0 & <=31622400000
#MicrosRate:   int & >=0 & <=100000000000
#GBRate:       int & >=0 & <=1000000000
#Micros:       int & >=0 & <=9007199254740991

#MoveSource: {
	id:            #Label
	microsPerHour: #MicrosRate | null
	owner:         "verified" | "unverified"
	installation:  "self-hosted" | "hobo-local" | "desktop" | "other" | "unknown"
	database:      "bundled" | "external" | "unknown"
	revision:      #Revision | null
	volumeBytes: {
		"postgres-data":   #Bytes | null
		"server-data":     #Bytes | null
		"workspace-data":  #Bytes | null
		"workspace-tools": #Bytes | null
		"browser-data":    #Bytes | null
	}
}

#MoveDestination: {
	id:                  #Label
	microsPerHour:       #MicrosRate | null
	freshInstallation:   bool
	requirementsChecked: bool
	bundleRevision:      #Revision | null
	availableBytes:      #Bytes | null
}

#MoveBackup: {
	revision: #Revision
	digest:   #Digest
	fileBytes: {
		"postgres.dump":          #Bytes
		"server-data.tar.gz":     #Bytes
		"workspace-data.tar.gz":  #Bytes
		"workspace-tools.tar.gz": #Bytes
		"browser-data.tar.gz":    #Bytes
	}
	restoreVerified: bool
}

#MoveRoute: {
	digest:         #Digest
	domainVerified: bool
	dnsTtlMs:       #Milliseconds
}

#MoveLimits: {
	approvedDowntimeMs:  #Milliseconds | null
	maintenanceWindowMs: #Milliseconds
	overlapMs:           #Milliseconds
	budgetMicros:        #Micros
	egressMicrosPerGB:   #GBRate | null
}

#MoveFacts: {
	source:      #MoveSource
	destination: #MoveDestination
	backup:      #MoveBackup | null
	route:       #MoveRoute | null
	limits:      #MoveLimits
}

#MoveActions: {
	due!: [...#Label]
	ran!: [...#Label]
}

#MoveWrites: {
	acknowledged!: [...#Digest] & list.UniqueItems() & list.MinItems(1)
	readBack!:     [...#Digest]
}

#MoveWorkspace: {
	source:      #Digest
	destination: #Digest
}

#MoveOverlap: {
	elapsedMs:                #Milliseconds
	sourceMicrosPerHour:      #MicrosRate | null
	destinationMicrosPerHour: #MicrosRate | null
}

#MoveRecord: {
	approvedDowntimeMs: #Milliseconds | null
	transferredBytes:   #Bytes | null
	writes:             #MoveWrites | null
	workspace:          #MoveWorkspace | null
	vaultReadable:      bool | null
	activeSchedulers:   (int & >=0 & <=16) | null
	actions:            #MoveActions | null
	overlap:            #MoveOverlap | null
}
