package main

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

const snapshotFile = "gate-policy.fixture.json"
const maxFixtureTTL = 60_000 // Milliseconds. Do not treat a stale file as policy.

var fixtureName = regexp.MustCompile(`^align-gate-fixture-[A-Za-z0-9]{6,32}$`)

func owned(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid()
}

// Only the synthetic launch caller supplies this environment. None of these
// expectations may be set by hook stdin or read from a live harness profile.
func readFixturePolicy(session, call, tool string) (obj, string, float64) {
	var tmp string
	switch runtime.GOOS {
	case "darwin":
		tmp = "/private/tmp"
	case "linux":
		tmp = "/tmp"
	default:
		return nil, "", 0
	}
	path := os.Getenv("ALIGN_GATE_FIXTURE_DIR")
	name := filepath.Base(path)
	if filepath.Join(tmp, name) != path || !fixtureName.MatchString(name) {
		return nil, "", 0
	}
	expectedEpoch := os.Getenv("ALIGN_GATE_EXPECTED_EPOCH")
	epoch, err := strconv.ParseInt(expectedEpoch, 10, 32)
	ws := os.Getenv("ALIGN_GATE_EXPECTED_WORKSTREAM")
	if err != nil || epoch < 1 || strconv.FormatInt(epoch, 10) != expectedEpoch || !workstream.MatchString(ws) ||
		session != os.Getenv("ALIGN_GATE_EXPECTED_SESSION") || call != os.Getenv("ALIGN_GATE_EXPECTED_CALL") {
		return nil, "", 0
	}

	parent, err := os.OpenRoot(tmp)
	if err != nil {
		return nil, "", 0
	}
	defer parent.Close()
	before, err := parent.Lstat(name)
	if err != nil || !before.IsDir() || before.Mode().Perm() != 0o700 || !owned(before) {
		return nil, "", 0
	}
	root, err := parent.OpenRoot(name)
	if err != nil {
		return nil, "", 0
	}
	defer root.Close()
	actual, err := root.Stat(".")
	if err != nil || !os.SameFile(before, actual) || !actual.IsDir() || actual.Mode().Perm() != 0o700 || !owned(actual) {
		return nil, "", 0
	}
	f, err := root.OpenFile(snapshotFile, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, "", 0
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o400 || !owned(info) || info.Size() < 1 || info.Size() > limit {
		return nil, "", 0
	}
	bound := decode(f)
	now := float64(time.Now().UnixMilli())
	issued, issuedOK := integer(bound["issued_at"], 0, now)
	expiry, expiryOK := integer(bound["expires_at"], now+1, issued+maxFixtureTTL)
	if bound == nil || !only(bound, "version", "session", "call", "tool", "epoch", "workstream_id", "issued_at", "expires_at", "policy") ||
		bound["version"] != float64(1) || bound["session"] != session || bound["call"] != call || bound["tool"] != tool ||
		bound["epoch"] != float64(epoch) || bound["workstream_id"] != ws || !issuedOK || !expiryOK || expiry <= issued {
		return nil, "", 0
	}
	return object(bound["policy"]), ws, now
}
