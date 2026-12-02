package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/caarlos0/env/v11"
	"github.com/joho/godotenv"
)

func TestDotEnvLoad(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("LL_NEW=from-file\nLL_SET=from-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	// t.Setenv restores the original state at cleanup; Unsetenv makes LL_NEW unset for the test.
	t.Setenv("LL_NEW", "")
	os.Unsetenv("LL_NEW")
	t.Setenv("LL_SET", "from-env")

	if err := godotenv.Load(".env"); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("LL_NEW"); got != "from-file" {
		t.Errorf("LL_NEW = %q, want %q", got, "from-file")
	}
	if got := os.Getenv("LL_SET"); got != "from-env" {
		t.Errorf("LL_SET = %q, want %q (already-set variable must win)", got, "from-env")
	}
}

func TestConfigDefaultsAndOverride(t *testing.T) {
	// An empty value is treated as unset by env.Parse, so defaults apply regardless of the shell.
	for _, k := range []string{"LEMANLIVE_CACHE", "LEMANLIVE_FEEDS", "LEMANLIVE_ADDR"} {
		t.Setenv(k, "")
	}
	var c config
	if err := env.Parse(&c); err != nil {
		t.Fatal(err)
	}
	if c.Cache != "./cache" || c.Feeds != "./feeds.yaml" || c.Addr != ":8080" {
		t.Errorf("defaults = %+v", c)
	}
	t.Setenv("LEMANLIVE_ADDR", ":9")
	if err := env.Parse(&c); err != nil || c.Addr != ":9" {
		t.Errorf("override = %+v, %v", c, err)
	}
}
