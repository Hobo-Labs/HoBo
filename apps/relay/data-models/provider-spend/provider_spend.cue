package vercel

import "time"

#RelayProviderSpend: {
	coveredThrough:    string & time.Time
	monthSpentMicros?: number & >=0
	readAtMs:          number & >0
}
