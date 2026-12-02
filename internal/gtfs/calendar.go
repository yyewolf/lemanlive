package gtfs

import "strconv"

type weekly struct {
	days       [7]bool // indexed by time.Weekday
	start, end Day
}

type exception struct {
	service string
	day     Day
}

// Calendar answers which service ids run on a day. It only keeps exception
// days inside the range given to NewCalendar.
type Calendar struct {
	from, to   Day
	weekly     map[string]weekly
	exceptions map[exception]bool // true = added, false = removed
}

// NewCalendar returns a Calendar that answers for days in [from, to].
func NewCalendar(from, to Day) *Calendar {
	return &Calendar{
		from:       from,
		to:         to,
		weekly:     make(map[string]weekly),
		exceptions: make(map[exception]bool),
	}
}

func parseDay(s string) (Day, bool) {
	if len(s) != 8 {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return Day(n), true
}

// AddCalendarRow records a calendar.txt row.
func (c *Calendar) AddCalendarRow(r Row) {
	start, ok1 := parseDay(r.Get("start_date"))
	end, ok2 := parseDay(r.Get("end_date"))
	if !ok1 || !ok2 {
		return
	}
	var w weekly
	w.start, w.end = start, end
	for i, name := range [7]string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"} {
		w.days[i] = r.Get(name) == "1"
	}
	c.weekly[r.Get("service_id")] = w
}

// AddCalendarDateRow records a calendar_dates.txt row (exception_type 1 add, 2 remove).
func (c *Calendar) AddCalendarDateRow(r Row) {
	d, ok := parseDay(r.Get("date"))
	if !ok || d < c.from || d > c.to {
		return
	}
	switch r.Get("exception_type") {
	case "1":
		c.exceptions[exception{r.Get("service_id"), d}] = true
	case "2":
		c.exceptions[exception{r.Get("service_id"), d}] = false
	}
}

// Active reports whether serviceID runs on d. Days outside the range are never active.
func (c *Calendar) Active(serviceID string, d Day) bool {
	if d < c.from || d > c.to {
		return false
	}
	if add, ok := c.exceptions[exception{serviceID, d}]; ok {
		return add
	}
	w, ok := c.weekly[serviceID]
	if !ok || d < w.start || d > w.end {
		return false
	}
	return w.days[d.weekday()]
}
