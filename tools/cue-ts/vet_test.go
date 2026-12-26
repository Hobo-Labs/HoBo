package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestVetFixtures(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	files := []string{write("types.cue", "package p\n#Count: int & >0"), write("record.cue", "package p\n#Record: {n: #Count}")}
	good := write("valid.json", `{"n":1}`)
	bad := write("invalid.json", `{"n":-1}`)
	malformed := write("malformed.json", `{"n":`)
	valid := fixtureGroup{files, "#Record", []string{good}, true}
	invalid := fixtureGroup{files, "#Record", []string{bad}, false}
	for _, tc := range []struct {
		name string
		last fixtureGroup
		want bool
	}{
		{"repeated valid after invalid", valid, true},
		{"unexpected pass", fixtureGroup{files, "#Record", []string{good}, false}, false},
		{"unexpected failure", fixtureGroup{files, "#Record", []string{good, bad}, true}, false},
		{"invalid JSON", fixtureGroup{files, "#Record", []string{malformed}, false}, false},
		{"absent definition", fixtureGroup{files, "#Missing", []string{bad}, false}, false},
		{"invalid selector", fixtureGroup{files, "#not-a-name", []string{bad}, false}, false},
		{"incomplete value", fixtureGroup{files, "#Record", []string{write("missing.json", "{}")}, true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input, err := json.Marshal([]fixtureGroup{valid, invalid, tc.last})
			if err != nil {
				t.Fatal(err)
			}
			got, err := vetFixtures(dir, bytes.NewReader(input))
			if err != nil || got != tc.want {
				t.Fatalf("vetFixtures = %v, %v; want %v", got, err, tc.want)
			}
		})
	}
}
