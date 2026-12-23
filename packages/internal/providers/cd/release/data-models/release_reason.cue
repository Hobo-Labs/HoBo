package release

#releaseBuildCredentialRef: string & !~"[\\r\\n]" & =~"^(github-app://[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}|owner://[A-Z][A-Z0-9_]{0,63})$"
#releaseBuildScope:         string & !~"[\\r\\n]" & (=~"^release-probe$" | =~"^cd-realize:[a-z0-9][a-z0-9-]{0,62}(/[a-z0-9][a-z0-9-]{0,62})?$")

#reconcileReasonStructuredScope: {
	credentialRef:  #releaseBuildCredentialRef
	requestedScope: #releaseBuildScope
	detailKind:     "scope-not-allowed" | "credential-unresolved" | "missing-GITHUB_REPOSITORY" | "missing-GITHUB_TOKEN"
}

#reconcileReasonStructuredRepositoryMismatch: {
	credentialRef:  #releaseBuildCredentialRef
	requestedScope: #releaseBuildCredentialRef
	detailKind:     "repository-mismatch"
}

#reconcileReasonStructuredGithubPages: {
	credentialRef:  #releaseBuildCredentialRef
	requestedScope: #releaseBuildScope
	detailKind:     "github-credential-rejected" | "github-permission-missing" | "github-rate-limited" | "github-pages-disabled" | "github-pages-source-mismatch" | "github-ref-not-fast-forward" | "github-pages-build-errored" | "github-pages-deployment-failed" | "github-pages-artifact-unavailable" | "github-file-too-large" | "github-reply-lost"
}

#reconcileReasonStructuredGithubPagesHttpStatus: {
	credentialRef:  #releaseBuildCredentialRef
	requestedScope: #httpStatusScope
	detailKind:     "github-http-status"
}

#httpStatusScope: string & !~"[\\r\\n]" & =~"^(GET|HEAD|POST|PUT|PATCH|DELETE):[1-5][0-9]{2}$"

#reconcileReasonStructuredOci:
	{
		credentialRef:  #releaseBuildCredentialRef
		requestedScope: "foreign-host"
		detailKind:     "oci-upload-foreign-host"
	} | {
		credentialRef:  #releaseBuildCredentialRef
		requestedScope: "blob-upload-path"
		detailKind:     "oci-upload-path"
	} | {
		credentialRef:  #releaseBuildCredentialRef
		requestedScope: #httpStatusScope
		detailKind:     "oci-http-status"
	} | {
		credentialRef:  #releaseBuildCredentialRef
		requestedScope: "over-transport-bound"
		detailKind:     "oci-blob-size"
	} | {
		credentialRef:  #releaseBuildCredentialRef
		requestedScope: "post-upload"
		detailKind:     "oci-blob-not-observed"
	} | {
		credentialRef:  #releaseBuildCredentialRef
		requestedScope: #releaseBuildScope
		detailKind:     "oci-credential-refused"
	}

#reconcileReasonStructured:
	#reconcileReasonStructuredScope |
		#reconcileReasonStructuredRepositoryMismatch |
		#reconcileReasonStructuredGithubPages |
		#reconcileReasonStructuredGithubPagesHttpStatus |
		#reconcileReasonStructuredOci

ReasonStructuredDetail: #reconcileReasonStructured

#ReleaseBuildFields: #reconcileReasonStructured
