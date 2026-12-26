package hobo

#HostingName:       =~"^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$"
#HostingStoreEntry: =~"^[A-Z][A-Z0-9_]{0,127}$"

#HostingStorageDatabase: {
	tenantId:         =~"^[^\\p{Cc}\\p{Z}]([^\\p{Cc}]{0,198}[^\\p{Cc}\\p{Z}])?$"
	resource:         #HostingName
	databaseUrlEntry: #HostingStoreEntry
}

#HostingHost: {
	v!:       1
	tenant:   #HostingName
	origin:   =~"^https://[^/?#@ ]{1,253}$"
	storage!: [...#HostingStorageDatabase]
}
