package dependency_advisories

import (
	"strings"
	"time"
)

#Exception: {
	advisory: =~"^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$"
	package:  =~"^(@[a-z0-9._-]+/)?[a-z0-9._-]+$"
	reason:   string & strings.MinRunes(30)
	expires:  time.Format("2006-01-02")
}

exceptions: [...#Exception]
exceptions: [
	{
		advisory: "GHSA-mrhx-c7xc-m3w5"
		package:  "zod"
		reason:   "@agentv/core 4.42.4, the latest release, needs zod 3, which has no fixed version. It validates evaluation configs written by our own developers and is not part of a deployed service."
		expires:  "2027-03-31"
	},
]
