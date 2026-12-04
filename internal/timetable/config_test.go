package timetable

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestLoadConfig(t *testing.T) {
	cfgs, err := LoadConfig("../../feeds.yaml")
	if err != nil {
		t.Fatal(err)
	}
	want := FeedConfig{
		ID: "ch", Name: "Switzerland",
		StaticURL:   "https://data.opentransportdata.swiss/dataset/timetable-2026-gtfs2020/permalink",
		RealtimeURL: "https://api.opentransportdata.swiss/la/gtfs-rt",
		AuthHeader:  "Authorization", AuthPrefix: "Bearer ", AuthEnv: "OTD_API_KEY",
		PollSeconds: 30, Attribution: "Data: opentransportdata.swiss",
		Traces: []TraceConfig{{
			URL:      "https://vector.sitg.ge.ch/arcgis/rest/services/TPG_LIGNES/FeatureServer/0/query?where=1%3D1&outFields=LIGNE&outSR=4326&geometryPrecision=6&f=geojson",
			Operator: "Transports Publics Genevois", LineProperty: "LIGNE", Attribution: "Line traces: SITG",
		}},
	}
	if len(cfgs) != 1 || !reflect.DeepEqual(cfgs[0], want) {
		t.Errorf("got %+v", cfgs)
	}
}

func TestLoadConfig_Errors(t *testing.T) {
	dir := t.TempDir()
	write := func(body string) string {
		p := filepath.Join(dir, "f.yaml")
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	if _, err := LoadConfig(filepath.Join(dir, "missing.yaml")); err == nil {
		t.Error("missing file: want error")
	}
	if _, err := LoadConfig(write("feeds: [")); err == nil {
		t.Error("bad yaml: want error")
	}
	if _, err := LoadConfig(write("feeds:\n  - id: a\n")); err == nil {
		t.Error("no static_url: want error")
	}
	if _, err := LoadConfig(write("feeds:\n  - {id: a, static_url: x}\n  - {id: a, static_url: y}\n")); err == nil {
		t.Error("duplicate id: want error")
	}
}
