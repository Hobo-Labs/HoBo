package repo_root

#ToolSource: "override" | "cache" | "path"

#ResolvedTool: {
	tool:    string & =~"^[a-z][a-z0-9-]*$"
	version: string & =~"^v[0-9]+\\.[0-9]+\\.[0-9]+$"
	source:  #ToolSource
	path:    string & !=""
}
