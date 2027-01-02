package release_age

import "strings"

#Exception: {
	package:  =~"^(@[a-z0-9._-]+/)?[a-zA-Z0-9._-]+$"
	version:  =~"^[0-9]+\\.[0-9]+\\.[0-9]+([-+][0-9A-Za-z.+-]+)?$"
	advisory: =~"^(GHSA(-[23456789cfghjmpqrvwx]{4}){3}|CVE-[0-9]{4}-[0-9]{4,})$"
	reason:   string & strings.MinRunes(30)
}

exceptions: [...#Exception]
exceptions: [
	{
		package:  "tar"
		version:  "8.2.2"
		advisory: "GHSA-q375-c72j-q2hj"
		reason:   "first tar with no known advisory: 8.2.1 fixes the Windows drive-root bypass in #8577 but still matches GHSA-h4px-73qx-fmc4, and 8.2.2 came out on 2026-12-27"
	},
]
