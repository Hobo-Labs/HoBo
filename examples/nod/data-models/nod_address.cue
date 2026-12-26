package nod_address

import "strings"

#CertificateAuthority: {
	directory!: strings.MaxRunes(2048) & =~"^https://[A-Za-z0-9._:/~-]+$"
	root?:      strings.MaxRunes(65536) & =~"^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n*$"
}

#PublicAddress: {
	schemaVersion!:        "hobo.nod-address/v1"
	baseDomain!:           strings.MaxRunes(228) & =~"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$"
	proof!:                =~"^[0-9a-f]{64}$"
	active!:               bool
	certificateAuthority?: #CertificateAuthority
}
