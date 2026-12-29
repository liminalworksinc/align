// Prints the syntax tree of a Rego file, as OPA's own parser reads it, before any compiler step.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/open-policy-agent/opa/v1/ast"
)

func main() {
	src, err := os.ReadFile(os.Args[1])
	if err == nil {
		var m *ast.Module
		if m, err = ast.ParseModuleWithOpts("policy.rego", string(src), ast.ParserOptions{RegoVersion: ast.RegoV1}); err == nil {
			err = json.NewEncoder(os.Stdout).Encode(m)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
