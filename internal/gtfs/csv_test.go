package gtfs

import (
	"errors"
	"strings"
	"testing"
)

const bom = "\xEF\xBB\xBF"

func TestReadCSV_BOMAndQuotes(t *testing.T) {
	cases := []struct {
		name, in string
		want     map[string]string
	}{
		{"routes", bom + "route_id,agency_id,route_short_name,route_long_name,route_desc,route_type\n" +
			`"91-10-A-j26-1","78","S10","","S","109"` + "\n",
			map[string]string{"route_id": "91-10-A-j26-1", "route_short_name": "S10", "route_long_name": "", "route_type": "109", "nope": ""}},
		{"trips", bom + "route_id,service_id,trip_id,trip_headsign,trip_short_name,direction_id,block_id,original_trip_id,hints\n" +
			`"91-10-A-j26-1","TA+x1m00",".ojp-91-10-A.1.TA.1.j26","Zürich HB","12794","0","","ch:1:sjyid:100058:12794-001","2 NF"` + "\n",
			map[string]string{"service_id": "TA+x1m00", "trip_id": ".ojp-91-10-A.1.TA.1.j26", "trip_headsign": "Zürich HB", "hints": "2 NF"}},
		{"stop_times", bom + "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n" +
			`".ojp-91-1.1.TA.1.j26","05:32:00","05:32:00","ch:1:sloid:88776:1:3","1","0","0"` + "\n",
			map[string]string{"trip_id": ".ojp-91-1.1.TA.1.j26", "arrival_time": "05:32:00", "stop_id": "ch:1:sloid:88776:1:3", "stop_sequence": "1"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			n := 0
			skipped, err := ReadCSV(strings.NewReader(c.in+`"short","row"`+"\n"), func(r Row) error {
				n++
				for k, v := range c.want {
					if got := r.Get(k); got != v {
						t.Errorf("Get(%q) = %q, want %q", k, got, v)
					}
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if n != 1 || skipped != 1 {
				t.Errorf("rows = %d skipped = %d, want 1 and 1", n, skipped)
			}
		})
	}
}

func TestReadCSV_BareQuoteSkipped(t *testing.T) {
	in := "a,b\n1,x\"y\n2,ok\n"
	var got []string
	skipped, err := ReadCSV(strings.NewReader(in), func(r Row) error {
		got = append(got, r.Get("a"))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if skipped != 1 || len(got) != 1 || got[0] != "2" {
		t.Errorf("skipped = %d got = %v", skipped, got)
	}
}

func TestReadCSV_FnErrorStops(t *testing.T) {
	boom := errors.New("boom")
	n := 0
	_, err := ReadCSV(strings.NewReader("a\n1\n2\n"), func(Row) error { n++; return boom })
	if !errors.Is(err, boom) || n != 1 {
		t.Errorf("err = %v n = %d", err, n)
	}
}
