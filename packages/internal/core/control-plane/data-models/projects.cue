package projects

#RecordId:     =~"^[a-z0-9][a-z0-9-]{0,63}$"
#ProjectId:    =~"^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$" & !~"^(?:did|subject):"
#ProjectName:  =~"^[^\\p{C}\\p{Z}](?:[^\\p{C}\\p{Zl}\\p{Zp}]{0,94}[^\\p{C}\\p{Z}])?$"
#Description:  =~"^[^\\p{C}\\p{Zl}\\p{Zp}]{0,280}$"
#ResourceName: =~"[^\\n]"
#Reason:       =~"^[^\\p{C}\\p{Zl}\\p{Zp}]{1,500}$"

#ProjectCreated: {
	organization: #RecordId
	project:      #ProjectId
	name:         #ProjectName
}

#ProjectRenamed: {
	organization: #RecordId
	project:      #ProjectId
	name:         #ProjectName
}

#ProjectConfigured: {
	organization: #RecordId
	project:      #ProjectId
	description!: #Description
	protected!:   bool
}

#ProjectArchived: {
	organization: #RecordId
	project:      #ProjectId
}

#ProjectRestored: {
	organization: #RecordId
	project:      #ProjectId
}

#ProjectDeletionRequested: {
	organization: #RecordId
	project:      #ProjectId
	deletion:     #RecordId
}

#ProjectDeletionFailed: {
	organization:     #RecordId
	project:          #ProjectId
	deletion:         #RecordId
	reason:           #Reason
	destroyed!:       [...#ResourceName]
	remaining!:       [...#ResourceName]
	missingEvidence!: [...#ResourceName]
}

#ProjectTornDown: {
	organization: #RecordId
	project:      #ProjectId
	deletion:     #RecordId
	destroyed!:   [...#ResourceName]
}

#ProjectDeleted: {
	organization: #RecordId
	project:      #ProjectId
	deletion:     #RecordId
}
