package model_check

#Verdict: {
	outcome:   "pass" | "temporal" | "deadlock" | =~"^(invariant|action) \\S+$" | =~"^error \\S+$"
	distinct?: int & >=0
}
