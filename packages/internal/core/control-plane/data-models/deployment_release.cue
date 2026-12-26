package deployment_release

#ReleaseSubject: {
	application!:  string & =~"^[a-z][a-z0-9-]{0,62}$"
	deploymentId!: string & !=""
	tenant!:       string & !=""
}

#ReleaseAdmitted: {
	application!:  string & =~"^[a-z][a-z0-9-]{0,62}$"
	deploymentId!: string & !=""
	tenant!:       string & !=""
	bundle!:       string & =~"^sha256:[a-f0-9]{64}$"
	version!:      int & >=1 & <=2147483647
	vacatedAt!:    int & >=0 & <=9007199254740991
}
