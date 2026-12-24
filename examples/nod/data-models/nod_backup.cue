package nod_backup

import "list"

#Digest:       =~"^sha256:[0-9a-f]{64}$"
#Revision:     =~"^[0-9a-f]{40}$"
#Bytes:        int & >=1 & <=1125899906842624
#Milliseconds: int & >=1 & <=9007199254740991
#Service:      "browser" | "inference" | "ingress" | "model-api" | "postgres" | "runtime" | "server" | "workspace"

#BackupArchiveHeader: {
	format!: "hobo-nod-backup"
	keyRef:  =~"^owner://[A-Za-z0-9_.-]{1,180}$"
	keyId:   #Digest
	salt:    =~"^[0-9a-f]{64}$"
}

#BackupItem: {
	bytes:  #Bytes
	sha256: #Digest
}

#BackupManifest: {
	capturedAtMs:  #Milliseconds
	revision:      #Revision
	architecture!: "amd64"
	images: {
		browser:     #Digest
		inference:   #Digest
		ingress:     #Digest
		"model-api": #Digest
		postgres:    #Digest
		runtime:     #Digest
		server:      #Digest
		workspace:   #Digest
	}
	project:             =~"^hobo-[0-9a-f]{20}$"
	composeSha256:       #Digest
	vaultKeyFingerprint: #Digest
	runningServices!:    [...#Service] & list.UniqueItems()
	items: {
		".env":                   #BackupItem
		"postgres.dump":          #BackupItem
		"server-data.tar.gz":     #BackupItem
		"workspace-data.tar.gz":  #BackupItem
		"workspace-tools.tar.gz": #BackupItem
		"browser-data.tar.gz":    #BackupItem
		"source-commit":          #BackupItem
		complete: {
			bytes!:  24
			sha256!: "sha256:b94341b79ee08d3027adf1023f20cfa676d8f7de8b22afa9702dc8d3cc45a5a5"
		}
	}
}

#BackupRecord: {
	archive:      #Digest
	bytes:        #Bytes
	capturedAtMs: #Milliseconds
	downtimeMs:   (int & >=0 & <=9007199254740991) | null
}

#BackupFailureReason: "busy" | "capture" | "changed" | "clock" | "disk-full" | "interrupted" | "key" | "not-running" | "services" | "unexpected"
#CopyFailureReason:   "destination" | "disk-full" | "interrupted" | "unverified"

#BackupStarted: {
	type!: "nod.BackupStarted"
	data: {
		startedAtMs:      #Milliseconds
		runningServices!: [...#Service] & list.UniqueItems()
	}
}

#BackupServicesRestored: {
	type!: "nod.BackupServicesRestored"
	data: restoredAtMs: #Milliseconds
}

#BackupCompleted: {
	type!: "nod.BackupCompleted"
	data: {
		archive:       #Digest
		bytes:         #Bytes
		capturedAtMs:  #Milliseconds
		completedAtMs: #Milliseconds
		downtimeMs:    (int & >=0 & <=9007199254740991) | null
		retain:        int & >=1 & <=1000
		kept:          int & >=1 & <=1000000
		nextDueAtMs:   #Milliseconds | null
	}
}

#BackupFailed: {
	type!: "nod.BackupFailed"
	data: {
		failedAtMs: #Milliseconds
		reason:     #BackupFailureReason
	}
}

#BackupCopied: {
	type!: "nod.BackupCopied"
	data: {
		archive:    #Digest
		copiedAtMs: #Milliseconds
		place:      "directory" | "ssh"
	}
}

#BackupCopyFailed: {
	type!: "nod.BackupCopyFailed"
	data: {
		archive:    #Digest
		failedAtMs: #Milliseconds
		reason:     #CopyFailureReason
	}
}

#Count: int & >=0 & <=9007199254740991

#BackupRestoreLoaded: {
	type!: "nod.BackupRestoreLoaded"
	data: {
		archive:           #Digest
		capturedAtMs:      #Milliseconds
		startedAtMs:       #Milliseconds
		loadedAtMs:        #Milliseconds
		sourceStoppedAtMs: #Milliseconds | null
		lastChangeAtMs:    #Milliseconds | null
		messages:          #Count
		sealedValues:      #Count
	}
}

#BackupRestoreVerified: {
	type!: "nod.BackupRestoreVerified"
	data: {
		archive:           #Digest
		capturedAtMs:      #Milliseconds
		startedAtMs:       #Milliseconds
		loadedAtMs:        #Milliseconds
		sourceStoppedAtMs: #Milliseconds | null
		lastChangeAtMs:    #Milliseconds | null
		messages:          #Count
		sealedValues:      #Count
		verifiedAtMs:      #Milliseconds
		leftovers:         #Count
	}
}

#BackupEvent: #BackupStarted | #BackupServicesRestored | #BackupCompleted | #BackupFailed | #BackupCopied | #BackupCopyFailed | #BackupRestoreLoaded | #BackupRestoreVerified
