package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadDotEnv(t *testing.T) {
	p := filepath.Join(t.TempDir(), ".env")
	os.WriteFile(p, []byte("# c\nLL_A=1\nLL_B=\"two words\"\nexport LL_C = 3\nLL_SET=file\nbad line\n"), 0o600)
	t.Setenv("LL_SET", "env")
	for _, k := range []string{"LL_A", "LL_B", "LL_C"} {
		t.Cleanup(func() { os.Unsetenv(k) })
	}
	if err := loadDotEnv(p); err != nil {
		t.Fatal(err)
	}
	for k, want := range map[string]string{"LL_A": "1", "LL_B": "two words", "LL_C": "3", "LL_SET": "env"} {
		if got := os.Getenv(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}
	if err := loadDotEnv(filepath.Join(t.TempDir(), "none")); err != nil {
		t.Errorf("missing file: %v", err)
	}
}
