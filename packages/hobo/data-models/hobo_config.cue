package hobo

#HoboConfig: {
	"$schema"?: string
	relay:      #HoboRelay
}

#HoboRelayOrigin: string & =~"^https://[a-z0-9.-]+(:[0-9]{1,5})?$"

#HoboRelay: {
	origin: #HoboRelayOrigin
	ci?:    #HoboRelayOrigin
	cd?:    #HoboRelayOrigin
}
