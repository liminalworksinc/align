// Runs Rego artifacts in the real OPA engine. Reads jobs, one JSON object a line, from standard input:
// {"artifact": path, "cases": path, "out": path}. Writes one line per case to out.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime"
	"sync"

	"github.com/open-policy-agent/opa/v1/ast"
	"github.com/open-policy-agent/opa/v1/rego"
)

type job struct{ Artifact, Cases, Out string }

func fail(path string, err error) {
	b, _ := json.Marshal(map[string]string{"loadError": err.Error()})
	_ = os.WriteFile(path, append(b, '\n'), 0o600)
}

func run(j job) {
	src, err := os.ReadFile(j.Artifact)
	if err != nil {
		fail(j.Out, err)
		return
	}
	ctx := context.Background()
	q, err := rego.New(
		rego.Query(`x = {"result": data.align.policy.result, "fired": {"permit": sort(data.align.policy.fired_permit), "forbid": sort(data.align.policy.fired_forbid), "status": data.align.policy.fired_status}}`),
		rego.Module("policy.rego", string(src)), rego.SetRegoVersion(ast.RegoV1)).PrepareForEval(ctx)
	if err != nil {
		fail(j.Out, err)
		return
	}
	raw, err := os.ReadFile(j.Cases)
	if err != nil {
		fail(j.Out, err)
		return
	}
	lines := bytes.Split(bytes.TrimRight(raw, "\n"), []byte("\n"))
	res := make([][]byte, len(lines))
	work := make(chan int, 1024)
	var wg sync.WaitGroup
	for w := 0; w < runtime.NumCPU(); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range work {
				res[i] = one(ctx, q, lines[i])
			}
		}()
	}
	for i := range lines {
		work <- i
	}
	close(work)
	wg.Wait()
	_ = os.WriteFile(j.Out, append(bytes.Join(res, []byte("\n")), '\n'), 0o600)
}

// The answer to a line that OPA cannot read as a request: the policy is never asked, so nothing is permitted.
var malformed = []byte(`{"fired":{"forbid":[],"permit":[],"status":"malformed"},"result":{"decision":"deny","reasons":[],"status":"malformed"}}`)

func one(ctx context.Context, q rego.PreparedEvalQuery, line []byte) []byte {
	bad := func(m string) []byte {
		b, _ := json.Marshal(map[string]string{"error": m})
		return b
	}
	d := json.NewDecoder(bytes.NewReader(line))
	d.UseNumber() // as OPA itself reads input
	var in any
	if err := d.Decode(&in); err != nil {
		return malformed
	}
	if _, err := d.Token(); err != io.EOF { // text after the request
		return malformed
	}
	v, err := ast.InterfaceToValue(in)
	if err != nil { // a number such as 1e1000000, which OPA does not take in at all
		return malformed
	}
	rs, err := q.Eval(ctx, rego.EvalParsedInput(v))
	if err != nil {
		return bad(err.Error())
	}
	if len(rs) != 1 {
		return bad("no result")
	}
	b, err := json.Marshal(rs[0].Bindings["x"])
	if err != nil {
		return bad(err.Error())
	}
	return b
}

func main() {
	s := bufio.NewScanner(os.Stdin)
	s.Buffer(make([]byte, 1<<20), 1<<24)
	for s.Scan() {
		var j job
		if err := json.Unmarshal(s.Bytes(), &j); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		run(j)
		fmt.Println(j.Out)
	}
}
