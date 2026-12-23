package yard_attestation

#YardAttestation: {
	schema!:       "hobo.cd.yard-attestation/v1"
	yardId!:       string & =~"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,252}$"
	engineDigest!: string & =~"^sha256:[0-9a-f]{64}$"
	attestedAtMs!: int & >=0 & <=9007199254740991
}
