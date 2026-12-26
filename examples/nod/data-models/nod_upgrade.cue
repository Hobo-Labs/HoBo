package nod_upgrade

#Digest:       =~"^sha256:[0-9a-f]{64}$"
#Revision:     =~"^[0-9a-f]{40}$"
#Project:      =~"^[0-9a-f]{64}$"
#Folder:       =~"^/"
#Milliseconds: int & >=1 & <=9007199254740991
#Count:        int & >=0 & <=9007199254740991

#UpgradeObservation: {
	messages:      #Count
	historySha256: #Digest
	files:         #Count
	filesSha256:   #Digest
	sealedValues:  #Count
	credentials:   #Count
	channels:      #Count
	channelsOn:    #Count
	schemaSha256:  #Digest
}

#UpgradeImages: {
	server:    #Digest
	workspace: #Digest
	browser:   #Digest
}

#UpgradeFailureReason: "channels" | "credentials" | "files" | "history" | "injected" | "interrupted" | "owner-session" | "scheduler" | "start"

#UpgradeCanaryCreated: {
	type!: "nod.UpgradeCanaryCreated"
	data: {
		project:     #Project
		createdAtMs: #Milliseconds
	}
}

#UpgradePrepared: {
	type!: "nod.UpgradePrepared"
	data: {
		revision:     #Revision
		images:       #UpgradeImages
		preparedAtMs: #Milliseconds
		validUntilMs: #Milliseconds
	}
}

#UpgradeStarted: {
	type!: "nod.UpgradeStarted"
	data: {
		project:        #Project
		folder:         #Folder
		recoveryFolder: #Folder
		from:           #Revision
		to:             #Revision
		images:         #UpgradeImages
		canary:         bool
		stoppingAtMs:   #Milliseconds
	}
}

#UpgradeMigrationStarted: {
	type!: "nod.UpgradeMigrationStarted"
	data: {
		project:     #Project
		archive:     #Digest
		archivePath: #Folder
		before:      #UpgradeObservation
		startedAtMs: #Milliseconds
	}
}

#UpgradeUndone: {
	type!: "nod.UpgradeUndone"
	data: {
		project:    #Project
		undoneAtMs: #Milliseconds
	}
}

#UpgradeVerified: {
	type!: "nod.UpgradeVerified"
	data: {
		project:      #Project
		after:        #UpgradeObservation
		migrated:     bool
		downtimeMs:   #Count
		verifiedAtMs: #Milliseconds
	}
}

#UpgradeFailed: {
	type!: "nod.UpgradeFailed"
	data: {
		project:     #Project
		reason:      #UpgradeFailureReason
		stoppedAtMs: #Milliseconds
	}
}

#UpgradeRecovered: {
	type!: "nod.UpgradeRecovered"
	data: {
		project:          #Project
		recoveredProject: #Project
		after:            #UpgradeObservation
		downtimeMs:       #Count
		recoveredAtMs:    #Milliseconds
	}
}

#UpgradeEvent: #UpgradeCanaryCreated | #UpgradePrepared | #UpgradeStarted | #UpgradeMigrationStarted | #UpgradeUndone | #UpgradeVerified | #UpgradeFailed | #UpgradeRecovered
