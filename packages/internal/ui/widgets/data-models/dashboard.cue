package dashboard_widgets

import (
	"list"
	"strings"
)

#WidgetKind: "status" | "count" | "timeseries" | "table" | "log"
#ToolName:   string & =~"^[a-z][a-z0-9]*(-[a-z0-9]+)*$" & strings.MaxRunes(64)

#Widget: {
	id:     string & =~"^[a-z0-9][a-z0-9-]{0,63}$"
	kind:   #WidgetKind
	title:  string & !="" & strings.MaxRunes(80)
	source: #ToolName
	span?:  1 | 2 | 3 | 4
}

#Dashboard: {
	title:   string & !="" & strings.MaxRunes(80)
	widgets: [...#Widget] & list.MinItems(1) & list.MaxItems(24)
}
