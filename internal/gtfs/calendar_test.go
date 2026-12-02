package gtfs

import "testing"

type mapRow map[string]string

func (m mapRow) Get(c string) string { return m[c] }

func TestCalendar(t *testing.T) {
	c := NewCalendar(20261201, 20261231)
	c.AddCalendarRow(mapRow{"service_id": "wk", "monday": "1", "tuesday": "1", "wednesday": "1", "thursday": "1", "friday": "1",
		"saturday": "0", "sunday": "0", "start_date": "20260101", "end_date": "20271231"})
	c.AddCalendarDateRow(mapRow{"service_id": "wk", "date": "20261208", "exception_type": "2"}) // Tue removed
	c.AddCalendarDateRow(mapRow{"service_id": "wk", "date": "20261206", "exception_type": "1"}) // Sun added
	c.AddCalendarDateRow(mapRow{"service_id": "only", "date": "20261210", "exception_type": "1"})
	c.AddCalendarDateRow(mapRow{"service_id": "wk", "date": "20270105", "exception_type": "2"}) // out of range

	for _, tc := range []struct {
		id   string
		d    Day
		want bool
	}{
		{"wk", 20261202, true},  // Wednesday
		{"wk", 20261205, false}, // Saturday
		{"wk", 20261208, false}, // removed
		{"wk", 20261206, true},  // added
		{"only", 20261210, true},
		{"only", 20261211, false},
		{"wk", 20270105, false}, // outside range
		{"wk", 20261130, false}, // outside range
		{"unknown", 20261202, false},
	} {
		if got := c.Active(tc.id, tc.d); got != tc.want {
			t.Errorf("Active(%s, %d) = %v, want %v", tc.id, tc.d, got, tc.want)
		}
	}
	if len(c.exceptions) != 3 {
		t.Errorf("stored %d exceptions, want 3", len(c.exceptions))
	}
}
