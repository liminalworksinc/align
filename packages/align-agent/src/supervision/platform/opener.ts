// Opens the Mission Control link in the person's browser, or says why it printed the link instead. Every OS effect
// (running a program, finding one on PATH, reading a file, the environment) is injected, so tests cover darwin, linux,
// WSL and win32 on any host and no test opens a real browser.
//
// The link is checked against a strict pattern before any program sees it: only Align's own loopback /ui link with a
// one-time code. That keeps shell and cmd.exe metacharacters (`&`, `^`, `|`, `%`, quotes) out of the argv on every OS,
// including the WSL `cmd.exe /c start` path, and means no other address can be handed to a browser through this port.
//
// What this does not protect: the link, one-time code included, is an argument of the program started here (open,
// xdg-open, wslview, cmd.exe, rundll32). On Linux (/proc/<pid>/cmdline, readable by every user by default) and macOS
// (ps) another local user can read it while that program and the browser start, and POST /ui/session hands the session
// token to whoever redeems the code first. "Single use, 60 s" does not stop that. PLAN pins this argv (B9 opener row,
// pr6.md 8.10), and pr6.md 6.4 covers only a code read after it was used, so closing the race needs a PLAN decision
// (for example a 0600 launch file passed by path, or a peer uid check on POST /ui/session) in the PR 6 ui/server.ts.

export interface OpenerPort {
  /** Opens url, or prints it when no browser can be reached here. Throws before running anything if url is not Align's link. */
  open(url: string): Promise<"opened" | "printed">;
  /** Null after an open; after "printed", one short plain sentence saying why. */
  reason: string | null;
}

/** Align's own Mission Control link: loopback only, path /ui, a 32-hex one-time code in the fragment. */
const UI_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/ui#c=[a-f0-9]{32}$/;

/** Windows variable names ignore case, so a lookup does too on win32 (as platform/os.ts envValue does). */
function envValue(env: NodeJS.ProcessEnv, key: string, win32: boolean): string | undefined {
  if (env[key]) return env[key];
  if (!win32) return undefined;
  const hit = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
  return (hit && env[hit]) || undefined;
}

export function openerFor(o: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  run: (cmd: string, args: readonly string[]) => Promise<void>;
  which: (cmd: string) => string | null;
  readFile: (f: string) => string | null;
}): OpenerPort {
  const win32 = o.platform === "win32";
  const has = (key: string): boolean => !!envValue(o.env, key, win32);
  const which = (cmd: string): string | null => {
    try {
      return o.which(cmd);
    } catch {
      return null;
    }
  };
  const readFile = (f: string): string | null => {
    try {
      return o.readFile(f);
    } catch {
      return null;
    }
  };
  /** WSL: the distro name Windows sets, or the kernel release string Microsoft's WSL kernels carry. */
  const isWsl = (): boolean => has("WSL_DISTRO_NAME") || /microsoft/i.test(readFile("/proc/sys/kernel/osrelease") ?? "");

  const port: OpenerPort = {
    reason: null,
    async open(url) {
      port.reason = null;
      const m = typeof url === "string" ? UI_URL.exec(url) : null;
      const portNumber = m ? Number(url.slice("http://127.0.0.1:".length, url.indexOf("/ui#"))) : 0;
      if (!m || portNumber < 1 || portNumber > 65535) {
        throw new Error("Align opens only its own local Mission Control link (http://127.0.0.1:<port>/ui#c=<code>).");
      }
      const printed = (why: string): "printed" => {
        port.reason = why;
        return "printed";
      };
      // Same rule as `align login` (commands/auth.ts:240): any value turns the browser off.
      if (has("ALIGN_NO_BROWSER")) return printed("ALIGN_NO_BROWSER is set, so the link was printed instead of opened.");
      if (has("SSH_CONNECTION") || has("SSH_TTY")) {
        return printed(
          "This is an SSH session, so the link was printed instead of opened. It works only in a browser on the computer Align runs on, or through a forwarded port.",
        );
      }
      if (o.platform === "darwin") {
        await o.run("open", [url]);
      } else if (win32) {
        await o.run("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
      } else if (isWsl()) {
        // WSL is checked before DISPLAY: WSLg sets DISPLAY and WAYLAND_DISPLAY, but the person's browser is the Windows
        // one, and xdg-open inside WSL usually has no browser to start.
        if (which("wslview")) await o.run("wslview", [url]);
        else await o.run("cmd.exe", ["/c", "start", "", url]);
      } else if (has("DISPLAY") || has("WAYLAND_DISPLAY")) {
        await o.run("xdg-open", [url]);
      } else {
        return printed("No graphical display was found, so the link was printed instead of opened.");
      }
      return "opened";
    },
  };
  return port;
}
