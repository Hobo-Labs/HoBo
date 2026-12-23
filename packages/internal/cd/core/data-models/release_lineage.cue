package releaselineage

#Digest: =~"^sha256:[0-9a-f]{64}$"
#Label:  =~"^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$"
#Name:   =~"^[A-Za-z0-9][A-Za-z0-9_+:./-]{0,255}$" & !~"://"

#VerifiedRevision: {
	releaseId: #Digest
	planId:    #Digest
	version:   #Label
	revision:  #Name
}
#PreviousRevision: {
	releaseId:   #Digest
	planId:      #Digest
	version:     #Label
	revision:    #Name
	restoredBy?: #Digest
}
#ReleaseBreach: {
	reason!:   "HEALTH_BREACH"
	previous?: #PreviousRevision
}
#WindowHold: "OUTSIDE_WINDOW"
