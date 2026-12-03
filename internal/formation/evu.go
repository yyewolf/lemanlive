// Package formation looks up the real composition of Swiss trains.
package formation

import "lemanlive/internal/gtfs"

// evuByAgency maps a GTFS agency_id of the Swiss feed (cache/ch.zip,
// agency.txt) to the operator code the Train Formation Service expects.
var evuByAgency = map[string]string{
	"11":   "SBBP",   // Schweizerische Bundesbahnen SBB
	"33":   "BLSP",   // BLS AG (bls)
	"82":   "SOB",    // Schweizerische Südostbahn (sob)
	"65":   "THURBO", // THURBO
	"53":   "TPF",    // Transports publics fribourgeois
	"72":   "RhB",    // Rhätische Bahn
	"86":   "ZB",     // Zentralbahn
	"29":   "MBC",    // Transports de la région Morges-Bière-Cossonay
	"68":   "OeBB",   // Oensingen-Balsthal-Bahn
	"44":   "TRN",    // Transports Publics Neuchâtelois SA (cmn)
	"73":   "TRN",    // Transports Publics Neuchâtelois SA (rvt)
	"9014": "VDBB",   // Verein Dampfbahn Bern
	"78":   "SZU",    // Sihltal-Zürich-Uetliberg-Bahn
}

// EVU returns the operator code for a trip of the given GTFS agency and mode.
// Only rail is looked up; other modes and unmapped agencies give false.
func EVU(agencyID string, mode gtfs.Mode) (string, bool) {
	if mode != gtfs.ModeRail {
		return "", false
	}
	evu, ok := evuByAgency[agencyID]
	return evu, ok
}
