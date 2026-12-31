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
		package:  "minimatch"
		version:  "11.0.26"
		advisory: "GHSA-p9q2-3w37-w9wr"
		reason:   "first minimatch line fixing the production DoS advisories in #8577; every fixed version was published on 2026-12-25, so none is seven days old yet"
	},
	{
		package:  "@isaacs/nonrecursive-glob-match"
		version:  "1.1.13"
		advisory: "GHSA-69rp-mmxg-f33g"
		reason:   "minimatch 11.0.26 requires nonrecursive-glob-match ^1.1.13, the line fixing the DFA cache eviction bypass in #8577; no fixed version is seven days old yet"
	},
	{
		package:  "glob"
		version:  "15.0.14"
		advisory: "GHSA-w4g8-mp59-hhc3"
		reason:   "first glob fixing the childrenIgnored bypass in #8577, reached in production through cacache; every fixed version was published on 2026-12-25 or later"
	},
	{
		package:  "tar"
		version:  "8.2.2"
		advisory: "GHSA-q375-c72j-q2hj"
		reason:   "first tar with no known advisory: 8.2.1 fixes the Windows drive-root bypass in #8577 but still matches GHSA-h4px-73qx-fmc4, and 8.2.2 came out on 2026-12-27"
	},
]
