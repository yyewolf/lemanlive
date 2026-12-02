package gtfs

import (
	"testing"
	"time"
)

func TestParseTime(t *testing.T) {
	for _, c := range []struct {
		in  string
		sec int32
		ok  bool
	}{
		{"05:32:00", 19920, true},
		{"25:10:00", 90600, true},
		{"99:59:59", 359999, true},
		{"5:3", 0, false},
		{"", 0, false},
		{"aa:bb:cc", 0, false},
		{"05:61:00", 0, false},
	} {
		sec, ok := ParseTime(c.in)
		if sec != c.sec || ok != c.ok {
			t.Errorf("ParseTime(%q) = %d, %v", c.in, sec, ok)
		}
	}
}

func TestMidnight_DST(t *testing.T) {
	zurich, err := time.LoadLocation("Europe/Zurich")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		d    Day
		want string
	}{
		{20261202, "2026-12-01T23:00:00Z"},
		{20270328, "2027-03-27T22:00:00Z"},
		{20271031, "2027-10-30T23:00:00Z"},
	} {
		if got := c.d.Midnight(zurich).UTC().Format(time.RFC3339); got != c.want {
			t.Errorf("Midnight(%d) = %s, want %s", c.d, got, c.want)
		}
	}
}

func TestDayOfAndAdd(t *testing.T) {
	zurich, _ := time.LoadLocation("Europe/Zurich")
	if d := DayOf(time.Date(2026, 12, 1, 23, 30, 0, 0, time.UTC), zurich); d != 20261202 {
		t.Errorf("DayOf = %d", d)
	}
	if d := Day(20261231).Add(1); d != 20270101 {
		t.Errorf("Add(1) = %d", d)
	}
	if d := Day(20270301).Add(-1); d != 20270228 {
		t.Errorf("Add(-1) = %d", d)
	}
}
