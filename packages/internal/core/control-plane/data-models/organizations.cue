package organizations

#RecordId:     =~"^[a-z0-9][a-z0-9-]{0,63}$"
#DisplayName:  =~"^[^\\p{C}\\p{Z}](?:[^\\p{C}\\p{Zl}\\p{Zp}]{0,78}[^\\p{C}\\p{Z}])?$"
#Principal:    =~"^(?:did:[a-z0-9]+:[A-Za-z0-9._:%-]{1,180}|subject:[a-f0-9]{64}|[^\\p{Cc}/]{1,253}/[^\\p{Cc}]{1,255})$"
#ProjectId:    =~"^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$" & !~"^(?:did|subject):"
#Role:         "owner" | "operator" | "viewer"
#InvitedRole:  "operator" | "viewer"
#CodeDigest:   =~"^[a-f0-9]{64}$"
#Milliseconds: int & >0 & <=8640000000000000

#Member: {
	principal: #Principal
	role:      #Role
}

#Workspace: {
	id:        #RecordId
	name:      #DisplayName
	projects!: [...#ProjectId]
}

#Invitation: {
	id:          #RecordId
	role:        #InvitedRole
	codeDigest:  #CodeDigest
	inviter:     #Principal
	expiresAtMs: #Milliseconds
}

#Organization: {
	id:           #RecordId
	name:         #DisplayName
	members:      [#Member, ...#Member]
	workspaces!:  [...#Workspace]
	invitations!: [...#Invitation]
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

#MemberInvited: {
	organization: #RecordId
	invitation:   #Invitation
}

#InvitationAccepted: {
	organization: #RecordId
	invitation:   #RecordId
	principal:    #Principal
}

#InvitationCancelled: {
	organization: #RecordId
	invitation:   #RecordId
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
