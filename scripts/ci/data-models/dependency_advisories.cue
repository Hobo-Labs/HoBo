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
exceptions: []
