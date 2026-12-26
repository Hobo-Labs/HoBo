package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"

	"cuelang.org/go/cue"
	"cuelang.org/go/cue/cuecontext"
	"cuelang.org/go/cue/load"
	cuejson "cuelang.org/go/encoding/json"
)

type fixtureGroup struct {
	Schemas     []string
	Definition  string
	Paths       []string
	ExpectValid bool
}

func vetFixtures(dir string, input io.Reader) (bool, error) {
	var groups []fixtureGroup
	if err := json.NewDecoder(input).Decode(&groups); err != nil {
		return false, err
	}
	ctx := cuecontext.New()
	roots := make(map[string]cue.Value)
	for _, group := range groups {
		key := strings.Join(group.Schemas, "\x00")
		root, ok := roots[key]
		if !ok {
			instances := load.Instances(group.Schemas, &load.Config{Dir: dir})
			if len(instances) != 1 || instances[0].Err != nil {
				return false, nil
			}
			root = ctx.BuildInstance(instances[0])
			roots[key] = root
		}
		selector := cue.ParsePath(group.Definition)
		if selector.Err() != nil {
			return false, nil
		}
		schema := root.LookupPath(selector)
		if !schema.Exists() {
			return false, nil
		}
		for _, path := range group.Paths {
			data, err := os.ReadFile(path)
			if err != nil {
				return false, err
			}
			expr, err := cuejson.Extract(path, data)
			if err != nil {
				return false, nil
			}
			value := ctx.BuildExpr(expr)
			if value.Err() != nil {
				return false, nil
			}
			valid := schema.Unify(value).Validate(cue.Concrete(true)) == nil
			if valid != group.ExpectValid {
				return false, nil
			}
		}
	}
	return true, nil
}
