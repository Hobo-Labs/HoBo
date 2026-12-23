package data_models

#SignInRequest: {
	userId: string & !=""
}

#Session: {
	token:  string & !=""
	userId: string & !=""
}

#RecordDraft: {
	text: string & =~"\\S"
}

#PrivateRecord: {
	id:      string & !=""
	ownerId: string & !=""
	text:    string & =~"\\S"
}

#PrivateRecordList: {
	ownerId: string & !=""
	records: [...#PrivateRecord]
}
