package timetable

// FeedConfig describes one GTFS feed. Task 4 adds the loader.
type FeedConfig struct {
	ID          string `yaml:"id"`
	Name        string `yaml:"name"`
	StaticURL   string `yaml:"static_url"`
	RealtimeURL string `yaml:"realtime_url"`
	AuthHeader  string `yaml:"auth_header"`
	AuthPrefix  string `yaml:"auth_prefix"`
	AuthEnv     string `yaml:"auth_env"`
	PollSeconds int    `yaml:"poll_seconds"`
	Attribution string `yaml:"attribution"`
}
