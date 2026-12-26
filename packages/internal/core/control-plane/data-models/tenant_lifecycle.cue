package lifecycle

#TenantId:                =~"^[^\\p{Cc}]{1,200}$"
#SubjectRef:              =~"^[a-f0-9]{64}$"
#KeyId:                   =~"^[a-f0-9]{32}$"
#SealedBody:              =~"^[A-Za-z0-9_-]{38,}$"
#Instant:                 =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?Z$"
#EventCount:              int & >=0 & <=9007199254740991
#PathSegment:             string | (int & >=0)
#ExportDigest:            =~"^sha256:[a-f0-9]{64}$"
#TenantErasureStatement:  =~"^(?:backup:sha256:[a-f0-9]{64}|waiver:[^\\p{Cc}]{0,499}[^\\p{Cc}\\s])$"
#SubjectErasureStatement: =~"^request:[^\\p{Cc}\\s]{1,200}$"

#SealedEvent: {
	sealed:  =~"^hobo\\.sealed-event/v1$"
	key:     #KeyId
	body:    #SealedBody
	people?: [...#SubjectRef]
}

#PersonalValue: {
	path:    [#PathSegment, ...#PathSegment]
	subject: #SubjectRef
	key:     #KeyId
	body:    #SealedBody
}

#TenantClosed: {
	tenant:   #TenantId
	closedAt: #Instant
}

#TenantExported: {
	tenant:          #TenantId
	events:          #EventCount
	throughPosition: =~"^(0|[1-9][0-9]*)$"
	digest:          #ExportDigest
	exportedAt:      #Instant
}

#TenantErased: {
	tenant:         #TenantId
	statement:      #TenantErasureStatement
	shreddedAt:     #Instant
	unsealedEvents: #EventCount
}

#SubjectErased: {
	tenant:          #TenantId
	subject:         #SubjectRef
	statement:       #SubjectErasureStatement
	shreddedAt:      #Instant
	residualEvents?: #EventCount
}
