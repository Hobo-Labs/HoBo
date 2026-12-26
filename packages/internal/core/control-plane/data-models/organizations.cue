package organizations

#RecordId:    =~"^[a-z0-9][a-z0-9-]{0,63}$"
#DisplayName: =~"^[^\\p{C}\\p{Z}](?:[^\\p{C}\\p{Zl}\\p{Zp}]{0,78}[^\\p{C}\\p{Z}])?$"
#Principal:   =~"^(?:did:[a-z0-9]+:[A-Za-z0-9._:%-]{1,180}|subject:[a-f0-9]{64}|[^\\p{Cc}/]{1,253}/[^\\p{Cc}]{1,255})$"
#ProjectId:   =~"^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$" & !~"^(?:did|subject):"
#Role:        "owner" | "operator" | "viewer"

#Member: {
	principal: #Principal
	role:      #Role
}

#Workspace: {
	id:        #RecordId
	name:      #DisplayName
	projects!: [...#ProjectId]
}

#Organization: {
	id:          #RecordId
	name:        #DisplayName
	members:     [#Member, ...#Member]
	workspaces!: [...#Workspace]
}

#OrganizationCreated: {
	organization: #RecordId
	name:         #DisplayName
	owner:        #Principal
}

#OrganizationRenamed: {
	organization: #RecordId
	name:         #DisplayName
}

#MemberSet: {
	organization: #RecordId
	principal:    #Principal
	role:         #Role
}

#MemberRemoved: {
	organization: #RecordId
	principal:    #Principal
}

#WorkspaceCreated: {
	organization: #RecordId
	workspace:    #RecordId
	name:         #DisplayName
}

#WorkspaceRenamed: {
	organization: #RecordId
	workspace:    #RecordId
	name:         #DisplayName
}

#WorkspaceRemoved: {
	organization: #RecordId
	workspace:    #RecordId
}

#ProjectAssigned: {
	organization: #RecordId
	workspace:    #RecordId
	project:      #ProjectId
}

#ProjectUnassigned: {
	organization: #RecordId
	workspace:    #RecordId
	project:      #ProjectId
}
