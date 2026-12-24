package release_age

import "strings"

#Exception: {
	package:  =~"^(@[a-z0-9._-]+/)?[a-zA-Z0-9._-]+$"
	version:  =~"^[0-9]+\\.[0-9]+\\.[0-9]+([-+][0-9A-Za-z.+-]+)?$"
	advisory: =~"^(GHSA(-[23456789cfghjmpqrvwx]{4}){3}|CVE-[0-9]{4}-[0-9]{4,})$"
	reason:   string & strings.MinRunes(30)
}

exceptions: [...#Exception]
exceptions: []
