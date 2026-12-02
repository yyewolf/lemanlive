package gtfs

import "time"

// ParseTime parses "HH:MM:SS" with HH up to 99 into seconds. ok is false if malformed.
func ParseTime(s string) (sec int32, ok bool) {
	if len(s) != 8 || s[2] != ':' || s[5] != ':' {
		return 0, false
	}
	two := func(i int) (int32, bool) {
		a, b := s[i], s[i+1]
		if a < '0' || a > '9' || b < '0' || b > '9' {
			return 0, false
		}
		return int32(a-'0')*10 + int32(b-'0'), true
	}
	h, ok1 := two(0)
	m, ok2 := two(3)
	x, ok3 := two(6)
	if !ok1 || !ok2 || !ok3 || m > 59 || x > 59 {
		return 0, false
	}
	return h*3600 + m*60 + x, true
}

// Day is a calendar date encoded as YYYYMMDD.
type Day int32

// DayOf returns the date of t in loc.
func DayOf(t time.Time, loc *time.Location) Day {
	y, m, d := t.In(loc).Date()
	return Day(y*10000 + int(m)*100 + d)
}

func (d Day) civil() (int, time.Month, int) {
	return int(d) / 10000, time.Month(int(d) / 100 % 100), int(d) % 100
}

// Midnight is the service-day origin: local noon minus 12 h, which stays
// correct across DST changes.
func (d Day) Midnight(loc *time.Location) time.Time {
	y, m, dd := d.civil()
	return time.Date(y, m, dd, 12, 0, 0, 0, loc).Add(-12 * time.Hour)
}

// Add returns the day n days after d (n may be negative).
func (d Day) Add(n int) Day {
	y, m, dd := d.civil()
	t := time.Date(y, m, dd+n, 12, 0, 0, 0, time.UTC)
	return DayOf(t, time.UTC)
}

func (d Day) weekday() time.Weekday {
	y, m, dd := d.civil()
	return time.Date(y, m, dd, 12, 0, 0, 0, time.UTC).Weekday()
}
