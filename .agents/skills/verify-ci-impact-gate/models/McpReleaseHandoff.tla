---------------------------- MODULE McpReleaseHandoff ----------------------------
EXTENDS FiniteSets
CONSTANTS VerifyCli, RequireChecks, SkipWorkspaceSetup, VerifyLoadedImage, ReuseMatchingImage
VARIABLES receipt, sdk, cached, loadResult, source, built, checked, published, setup
vars == <<receipt, sdk, cached, loadResult, source, built, checked, published, setup>>

Receipts == {"missing", "stale", "corrupt", "verified"}
Checks == {"config", "version"}
Init ==
  /\ receipt \in Receipts
  /\ sdk \in BOOLEAN
  /\ cached \in {"missing", "stale", "matching"}
  /\ loadResult \in {"matching", "other"}
  /\ source = "none"
  /\ built = FALSE
  /\ checked = {}
  /\ published = FALSE
  /\ setup = FALSE

Prepare ==
  /\ ~SkipWorkspaceSetup /\ ~setup /\ ~built
  /\ setup' = TRUE
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, source, built, checked, published>>
Load ==
  /\ source = "none"
  /\ receipt = "verified" \/ ~VerifyCli
  /\ IF cached = "matching" /\ ReuseMatchingImage THEN source' = "cache"
     ELSE /\ loadResult = "matching" \/ ~VerifyLoadedImage
          /\ source' = "loaded"
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, built, checked, published, setup>>
Build ==
  /\ ~built /\ source # "none"
  /\ SkipWorkspaceSetup \/ setup
  /\ built' = TRUE
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, source, checked, published, setup>>
Check(check) ==
  /\ built /\ check \in Checks \ checked
  /\ checked' = checked \cup {check}
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, source, built, published, setup>>
Publish ==
  /\ built /\ ~published
  /\ checked = Checks \/ ~RequireChecks
  /\ published' = TRUE
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, source, built, checked, setup>>

Next == Prepare \/ Load \/ Build \/ (\E check \in Checks : Check(check)) \/ Publish
Spec == Init /\ [][Next]_vars
VerifiedCli == built => receipt = "verified"
PreservesLiveChecks == published => checked = Checks
NoWorkspaceSetup == ~setup
MatchingImage == source = "loaded" => loadResult = "matching"
MaximalImageReuse == receipt = "verified" /\ cached = "matching" /\ source # "none" => source = "cache"
==================================================================================
