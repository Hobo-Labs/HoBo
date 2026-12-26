package nod_export

#Digest:       =~"^sha256:[0-9a-f]{64}$"
#Revision:     =~"^[0-9a-f]{40}$"
#ExportId:     =~"^[0-9a-f]{16}$"
#Bytes:        int & >=1 & <=1125899906842624
#Milliseconds: int & >=1 & <=9007199254740991

#ExportManifest: {
	format!:      "hobo-nod-export"
	exportId:     #ExportId
	createdAtMs:  #Milliseconds
	capturedAtMs: #Milliseconds
	source: {
		repository:    =~"^https://"
		revision:      #Revision
		tree:          #Revision
		architecture!: "amd64"
	}
	recoveryEntry: =~"^HOBO_[0-9A-F]{16}_NOD_EXPORT_[0-9A-F]{16}$"
	archive: {
		name!:  "nod-backup.tar.age"
		bytes:  #Bytes
		sha256: #Digest
	}
	images: {
		server:    #Digest
		workspace: #Digest
		browser:   #Digest
	}
}

#ExportCreated: {
	type!: "nod.ExportCreated"
	data: {
		exportId:     #ExportId
		backup:       #Digest
		archive:      #Digest
		sums:         #Digest
		owner:        #Digest
		bytes:        #Bytes
		capturedAtMs: #Milliseconds
		createdAtMs:  #Milliseconds
		expiresAtMs:  #Milliseconds
	}
}

#ExportRetrieved: {
	type!: "nod.ExportRetrieved"
	data: {
		exportId:      #ExportId
		place:         "directory" | "ssh"
		retrievedAtMs: #Milliseconds
	}
}

#ExportRefusalReason: "damaged" | "destination" | "expired" | "key" | "revoked"

#ExportRefused: {
	type!: "nod.ExportRefused"
	data: {
		exportId:    #ExportId
		reason:      #ExportRefusalReason
		refusedAtMs: #Milliseconds
	}
}

#ExportExpired: {
	type!: "nod.ExportExpired"
	data: {
		exportId:    #ExportId
		removedAtMs: #Milliseconds
	}
}

#ExportRevoked: {
	type!: "nod.ExportRevoked"
	data: {
		exportId:    #ExportId
		revokedAtMs: #Milliseconds
	}
}

#ExportEvent: #ExportCreated | #ExportRetrieved | #ExportRefused | #ExportExpired | #ExportRevoked
