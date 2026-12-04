# Colima fixture rehearsal — not live Codex STOP evidence

This test-only fixture is **not** a Codex runtime, provider client, MCP tool,
service, installable component, or security boundary for untrusted programs.
It accepts one fixed synthetic stdio message and can emit only the fixed
observation reply. It has no caller-supplied content, paths, or commands.
Do not register it with a real harness or add it to a runtime build.

From the `align-agent` package directory, run the offline inspection/drift
checks (no Docker is accessed):

```sh
node --test test/supervision/rehearsal/colima-synthetic-run.test.mjs
```

To also run one local smoke, explicitly opt in from a trusted checkout:

```sh
ALIGN_COLIMA_REHEARSAL=1 node --test test/supervision/rehearsal/colima-synthetic-run.test.mjs
```

## Prerequisites for the opt-in smoke

- macOS and Node 24 or newer; Docker CLI at `/opt/homebrew/bin/docker` or
  `/usr/local/bin/docker`. Docker 29.5.0 CLI / 29.2.1 Engine was checked.
- Already-running default Colima Docker engine at the documented local
  `~/.colima/default/docker.sock`, with this checkout already shareable to the
  VM. The runner uses that exact socket on the host, with a disposable empty
  Docker client config and scrubbed environment; it ignores the ambient
  Docker context. It does not start Colima or configure profiles, shares, or
  permissions.
- Trusted Linux image already cached locally at image ID
  `sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9`
  (the checked cache tagged it `node:24-bookworm-slim`, arm64). The runner
  invokes it by image ID, not by tag, with `--pull=never`. A different platform
  or cache may not have that ID. Missing prerequisites are not a reason to
  pull or substitute another image or use a different Docker socket.

## What the receipt means

The host generates a fresh private temporary directory with one synthetic
marker and a digest-verified copy of the checked-in fixture. Only those two files
are mounted, in one read-only non-recursive snapshot. The host inspects the **created**
container before it starts and rejects drift, including privileged mode,
a writable root, extra binds, extra environment, additional network attachments,
or a different entrypoint. The fixture observes the expected marker, `EROFS`
on two fixed paths, UID/GID 65534, zero effective/permitted/bounding
capabilities, `NoNewPrivs`, loopback-only interfaces and no non-loopback IPv4
or IPv6 routes. It never attempts a connection. This does not imply every
container path is read-only; default kernel and Docker-managed mounts are not
the host root or the synthetic snapshot.

The runner requires the exact bounded reply, a separately inspected clean exit,
acknowledged removal of the exact run-labeled container, a follow-up empty
label query, and removal of the private host directory. CLI calls have deadlines
and output caps; the fixture also has a five-second stdin deadline. No provider,
real Codex process, normal data, credentials, or remote service is used.
`outcome: observed` means these synthetic conditions were observed once;
uncertainty leaves `outcome: unconfirmed`. Absence alone is not exit or cleanup
evidence. A host interruption or unavailable daemon can prevent cleanup; do
not prune, alter Colima, or act on an unrelated container. Even on a pass,
`liveCodexStop` is always `unconfirmed`: no whole-runtime STOP, authority,
production isolation, or release readiness follows from this fixture.
