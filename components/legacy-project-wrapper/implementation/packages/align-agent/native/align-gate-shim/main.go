// Repository-only deny-only preview. A trusted caller, not the event, selects the policy file.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"unicode/utf16"
	"unicode/utf8"
)

const limit = 128 * 1024
const maxSafe = 9007199254740991

type obj = map[string]any

var action = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,127}$`)
var identity = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
var workstream = regexp.MustCompile(`^ws_[A-Za-z0-9][A-Za-z0-9_-]{0,92}$`)
var reads = []string{"read_file", "view_file", "list_directory", "list_dir", "find_by_name", "grep_search"}
var reasons = map[string]string{
	"native_delegation":        "Use the workstream's approved delegation route.",
	"planning_read_only":       "This planning action is not classified as a supported read-only inspection or confined artifact write.",
	"budget_unavailable":       "Current, scoped metered budget evidence is unavailable for this managed launch.",
	"budget_threshold_reached": "Observed metered spend has reached this workstream's managed launch threshold.",
	"deterministic_rule":       "This action matches an owner-defined workstream restriction.",
}

func text(v any) string { s, _ := v.(string); return s }
func object(v any) obj  { o, _ := v.(obj); return o }
func diag(code string)  { fmt.Fprintln(os.Stderr, "align-gate-preview: "+code) }
func decode(r io.Reader) obj {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil || len(b) > limit || !utf8.Valid(b) {
		return nil
	}
	if len(b) >= 3 && string(b[:3]) == "\xef\xbb\xbf" {
		b = b[3:]
	}
	var o obj
	if json.Unmarshal(b, &o) != nil {
		return nil
	}
	return o
}
func integer(v any, lo, hi float64) (float64, bool) {
	n, ok := v.(float64)
	return n, ok && n >= lo && n <= hi && math.Trunc(n) == n
}
func only(o obj, keys ...string) bool {
	for k := range o {
		if !slices.Contains(keys, k) {
			return false
		}
	}
	return true
}
func off(o obj, key string) bool { v, present := o[key]; return !present || v == false }
func mode(g obj) (bool, bool) {
	m := text(g["mode"])
	return m == "enforce", m == "observe" || m == "enforce"
}
func containsName(v any, name string) (bool, bool) {
	list, ok := v.([]any)
	if !ok || len(list) > 32 {
		return false, false
	}
	found := false
	for _, e := range list {
		s := text(e)
		if !action.MatchString(s) {
			return false, false
		}
		found = found || s == name
	}
	return found, true
}
func budget(g obj) string {
	const unavailable = "budget_unavailable"
	scope, snap := object(g["scope"]), object(g["snapshot"])
	now, t := integer(g["now"], 0, maxSafe)
	age, a := integer(g["maxAge"], 1, maxSafe)
	asOf, d := integer(snap["as_of"], 0, now)
	hard, h := integer(snap["hard_budget_micros"], 1, 1e12)
	epoch, e := integer(scope["budget_epoch"], 1, 2147483647)
	se, k := integer(snap["budget_epoch"], 1, 2147483647)
	ws := text(scope["workstream_id"])
	if !t || !a || !d || !h || !e || !k || epoch != se || !workstream.MatchString(ws) || ws != text(snap["workstream_id"]) || now-asOf > age {
		return unavailable
	}
	s := object(snap["spend"])
	metered, m := integer(s["metered_micros"], 0, maxSafe)
	through, f := integer(s["evidence_through"], 0, asOf)
	if s["quality"] != "metered_only" || s["estimated_micros"] != float64(0) || s["unpriced_requests"] != float64(0) || !m || !f || now-through > age {
		return unavailable
	}
	if metered >= hard {
		return "budget_threshold_reached"
	}
	return ""
}

func decide(policy obj, tool, call string, args obj) string {
	var cmd *classification
	shell := func() classification {
		if cmd == nil {
			c := classify(text(args["CommandLine"]))
			cmd = &c
		}
		return *cmd
	}
	for _, key := range []string{"routing", "planning", "budget", "mustNot"} {
		raw := policy[key]
		if raw == nil || raw == false || raw == "" || raw == float64(0) {
			continue
		}
		g := object(raw)
		enforce, valid := mode(g)
		if !valid {
			diag("internal_error")
			return ""
		}
		var result string
		switch key {
		case "routing", "budget":
			names := "nativeDelegationTools"
			if key == "budget" {
				names = "managedLaunchTools"
			}
			matches, valid := containsName(g[names], tool)
			if !valid {
				diag("internal_error")
				return ""
			}
			if matches && key == "routing" {
				result = "native_delegation"
			} else if matches {
				result = budget(g)
			}
		case "planning":
			art := object(g["constrainedArtifactWrite"])
			path, p := args["Path"].(string)
			_, c := args["Content"].(string)
			confined := tool == "write_file" && art["toolCallId"] == call && p && art["path"] == path && c && off(args, "Overwrite") && only(args, "Path", "Content", "Overwrite")
			read := slices.Contains(reads, tool) || (tool == "run_command" && off(args, "IsDaemon") && only(args, "CommandLine", "IsDaemon", "WaitMsBeforeAsync", "NotificationTimeoutSeconds", "toolSummary") && shell().read)
			if !confined && !read {
				result = "planning_read_only"
			}
		case "mustNot":
			ruleList, valid := g["rules"].([]any)
			if !valid || len(ruleList) > 32 {
				diag("internal_error")
				return ""
			}
			incomplete := false
			for _, rawRule := range ruleList {
				rule := object(rawRule)
				name := text(rule["tool"])
				prefixValue, present := rule["argvPrefix"]
				var prefix []string
				if !action.MatchString(name) {
					diag("internal_error")
					return ""
				}
				if present {
					list, valid := prefixValue.([]any)
					if !valid || name != "run_command" || len(list) < 1 || len(list) > 16 {
						diag("internal_error")
						return ""
					}
					for _, e := range list {
						s := text(e)
						if len(s) == 0 || len(utf16.Encode([]rune(s))) > 128 {
							diag("internal_error")
							return ""
						}
						prefix = append(prefix, s)
					}
				}
				if name != tool {
					continue
				}
				if present {
					parsed := shell()
					if !parsed.available {
						if !incomplete {
							diag("rule_input_unavailable")
							incomplete = true
						}
						continue
					}
					matched := slices.ContainsFunc(parsed.stages, func(s stage) bool { return len(s.argv) >= len(prefix) && slices.Equal(s.argv[:len(prefix)], prefix) })
					if !matched {
						continue
					}
				}
				result = "deterministic_rule"
				break
			}
		}
		if enforce && result != "" {
			return reasons[result]
		}
	}
	return ""
}

func main() {
	body := decode(os.Stdin)
	event := text(body["hookEventName"])
	if !action.MatchString(event) {
		diag("invalid_input")
		return
	}
	if event != "PreToolUse" {
		return
	}
	tc := object(body["toolCall"])
	session, call, tool, args := text(body["conversationId"]), text(tc["id"]), text(tc["name"]), object(tc["args"])
	if !identity.MatchString(session) || !identity.MatchString(call) || !action.MatchString(tool) || args == nil {
		diag("invalid_input")
		return
	}
	path := os.Getenv("ALIGN_GATE_POLICY_FILE")
	if path == "" {
		return
	}
	root, err := os.Lstat(path)
	if err != nil || !root.Mode().IsRegular() || root.Mode().Perm()&0o077 != 0 || root.Size() > limit {
		diag("internal_error")
		return
	}
	f, err := openPrivate(path, root)
	if err != nil {
		diag("internal_error")
		return
	}
	defer f.Close()
	policy := decode(f)
	if policy == nil {
		diag("internal_error")
		return
	}
	if reason := decide(policy, tool, call, args); reason != "" {
		out, _ := json.Marshal(struct {
			Decision string `json:"decision"`
			Reason   string `json:"reason"`
		}{"deny", reason})
		_, _ = os.Stdout.Write(out)
	}
}

// A private regular file is necessary, but not sufficient for authority: the
// trusted adapter must select the current scoped snapshot for this invocation.
func openPrivate(path string, before os.FileInfo) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	info, err := f.Stat()
	if err == nil {
		stat, ok := info.Sys().(*syscall.Stat_t)
		if ok && int(stat.Uid) == os.Geteuid() && os.SameFile(before, info) && info.Mode().IsRegular() && info.Mode().Perm()&0o077 == 0 && info.Size() <= limit {
			return f, nil
		}
	}
	f.Close()
	return nil, fmt.Errorf("invalid policy file")
}

type stage struct {
	argv     []string
	redirect bool
}
type classification struct {
	available, read bool
	stages          []stage
}

var commands = map[string][]string{
	"ls": {"-a", "-l", "-la", "-al", "-1", "-d", "-h"}, "cat": {"-n", "-b"},
	"head": {}, "tail": {}, "wc": {"-l", "-w", "-c", "-m"}, "pwd": {"-L", "-P"}, "basename": {}, "dirname": {},
	"grep": {"-n", "-i", "-F", "-E", "-l", "-v", "-c", "-w"},
	"rg":   {"-n", "-i", "-F", "-l", "-v", "-c", "-w", "--heading", "--line-number", "--files", "--no-heading"},
}
var gitCommands = map[string][]string{
	"status":    {"--short", "-s", "--porcelain", "--branch", "-b", "--untracked-files=no"},
	"ls-files":  {"--cached", "--others", "--exclude-standard"},
	"log":       {"--oneline", "--no-decorate", "--no-ext-diff", "--no-textconv"},
	"rev-parse": {"--show-toplevel", "--verify", "--short", "--is-inside-work-tree"},
	"diff":      {"--stat", "--name-only", "--name-status", "--cached", "--staged", "--no-ext-diff", "--no-textconv"},
}
var count = regexp.MustCompile(`^[0-9]{1,7}$`)
var logCount = regexp.MustCompile(`^-[1-9][0-9]{0,3}$`)

func options(args, allowed []string, countFlags, gitLog bool) bool {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			return true
		}
		if a == "-" || !strings.HasPrefix(a, "-") || slices.Contains(allowed, a) || (gitLog && logCount.MatchString(a)) {
			continue
		}
		if countFlags && (a == "-n" || a == "-c") && i+1 < len(args) && count.MatchString(args[i+1]) {
			i++
			continue
		}
		return false
	}
	return true
}
func readStage(s stage) bool {
	if s.redirect {
		return false
	}
	command, args := s.argv[0], s.argv[1:]
	if command != "git" {
		flags, ok := commands[command]
		return ok && options(args, flags, command == "head" || command == "tail", false)
	}
	unlocked := len(args) > 0 && args[0] == "--no-optional-locks"
	if unlocked {
		args = args[1:]
	}
	if len(args) == 0 {
		return false
	}
	verb, rest := args[0], args[1:]
	flags, ok := gitCommands[verb]
	if !ok || (verb == "status" && !unlocked) {
		return false
	}
	before := rest
	if i := slices.Index(rest, "--"); i >= 0 {
		before = rest[:i]
	}
	if (verb == "diff" || verb == "log") && (!slices.Contains(before, "--no-ext-diff") || !slices.Contains(before, "--no-textconv")) {
		return false
	}
	return options(rest, flags, false, verb == "log")
}

// A lexical classifier, not a shell sandbox. It never executes a command.
func classify(input string) classification {
	if len(input) > 16*1024 {
		return classification{}
	}
	for i := 0; i < len(input); i++ {
		c := input[i]
		if c <= 0x08 || (c >= 0x0b && c <= 0x1f) || c == 0x7f {
			return classification{}
		}
	}
	var stages []stage
	var current stage
	var word strings.Builder
	var quote byte
	hasWord, redirectPending, needsStage := false, false, false
	endWord := func() {
		if !hasWord {
			return
		}
		if redirectPending {
			redirectPending = false
		} else {
			current.argv = append(current.argv, word.String())
		}
		word.Reset()
		hasWord = false
	}
	endStage := func() bool {
		endWord()
		if len(current.argv) == 0 || redirectPending || len(stages) >= 64 {
			return false
		}
		stages = append(stages, current)
		current = stage{}
		needsStage = false
		return true
	}
	for i := 0; i < len(input); i++ {
		c := input[i]
		var next byte
		if i+1 < len(input) {
			next = input[i+1]
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			} else if quote == '"' && strings.ContainsRune("$`\\!", rune(c)) {
				return classification{}
			} else {
				word.WriteByte(c)
			}
			continue
		}
		switch c {
		case '\'', '"':
			hasWord = true
			quote = c
		case ' ', '\t':
			endWord()
		case ';', '\n', '|', '&':
			if c == '\n' && len(current.argv) == 0 && !hasWord && !current.redirect {
				continue
			}
			if (c == '&' && next != '&') || (c == ';' && (next == ';' || next == '&')) || !endStage() {
				return classification{}
			}
			if c == '&' || c == '|' {
				if next == c {
					i++
				}
				needsStage = true
			}
		case '<', '>':
			endWord()
			if redirectPending || len(current.argv) == 0 || (c == '<' && next == '<') {
				return classification{}
			}
			if c == '>' && next == '>' {
				i++
				next = 0
				if i+1 < len(input) {
					next = input[i+1]
				}
			}
			if strings.ContainsRune("<>&|(", rune(next)) {
				return classification{}
			}
			redirectPending = true
			current.redirect = true
		default:
			if c == '#' && !hasWord {
				rest := strings.IndexByte(input[i:], '\n')
				if rest < 0 {
					i = len(input)
				} else {
					i += rest - 1
				}
				continue
			}
			if strings.ContainsRune("$`\\!?*[]{}()~", rune(c)) {
				return classification{}
			}
			hasWord = true
			word.WriteByte(c)
		}
	}
	if quote != 0 || ((len(current.argv) != 0 || hasWord || current.redirect) && !endStage()) || needsStage || len(stages) == 0 {
		return classification{}
	}
	return classification{available: true, read: !slices.ContainsFunc(stages, func(s stage) bool { return !readStage(s) }), stages: stages}
}
