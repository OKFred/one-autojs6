package main

import (
	"path/filepath"
	"testing"
)

/** Confirm only an exact, absolute Android linker duplicate is recognized. */
func TestConfigPath(t *testing.T) {
	exe, err := filepath.Abs("./iphone-publish")
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		argv    []string
		android bool
		want    string
	}{
		{[]string{"./iphone-publish", "grant"}, false, "grant"},
		{[]string{"./iphone-publish", exe, "grant"}, true, "grant"},
		{[]string{"./iphone-publish", exe, "grant"}, false, ""},
		{[]string{"./iphone-publish", exe + "x", "grant"}, true, ""},
		{[]string{"./iphone-publish", "./iphone-publish", "grant"}, true, ""},
		{[]string{"./iphone-publish", exe, "grant", "extra"}, true, ""},
	} {
		if got := configPath(test.argv, test.android); got != test.want {
			t.Fatal("unexpected configuration argument")
		}
	}
}
