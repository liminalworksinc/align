// The public site: theme switch, install commands and the preview. No external dependencies.

(function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // Theme toggle (index.html sets the first theme before anything is painted)
  // ---------------------------------------------------------------------------
  const root = document.documentElement;
  const themeToggle = document.querySelector("[data-theme-toggle]");
  const themeLabel = document.querySelector("[data-theme-label]");
  const themeMeta = document.querySelector('meta[name="theme-color"]');

  function applyTheme(theme, persist) {
    const mode = theme === "light" ? "light" : "dark";
    root.classList.add("theme-switching");
    root.setAttribute("data-theme", mode);
    if (themeLabel) themeLabel.textContent = mode === "light" ? "Light" : "Dark";
    if (themeToggle) {
      // The name starts with the words on the button, then says what pressing it does.
      themeToggle.setAttribute(
        "aria-label",
        mode === "light" ? "Light theme. Switch to the dark theme" : "Dark theme. Switch to the light theme"
      );
    }
    if (themeMeta) themeMeta.setAttribute("content", mode === "light" ? "#F3F1EF" : "#0A0A0B");
    if (persist) {
      try {
        window.localStorage.setItem("align-demo-theme", mode);
      } catch {
        // Ignore storage restrictions
      }
    }
    // Force style flush before restoring hover transitions
    void root.offsetWidth;
    root.classList.remove("theme-switching");
  }

  applyTheme(root.getAttribute("data-theme"), false);

  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      applyTheme(root.getAttribute("data-theme") === "light" ? "dark" : "light", true);
    });
  }

  // ---------------------------------------------------------------------------
  // Install commands: tabs and copy buttons
  // ---------------------------------------------------------------------------
  const INSTALL_OPTIONS = {
    homebrew: {
      command: "brew install liminalworksinc/tap/align",
      note: "macOS with Homebrew. Installs the align command.",
    },
    cli: {
      command:
        "curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only",
      note: "macOS or Linux with Node.js 24 or later. Installs the align command.",
    },
    studio: {
      command:
        "curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash",
      note: "macOS or Linux with Node.js 24 or later and git. Installs the align command and the local web app, which npm run quickstart starts in ~/.align-app. Set NEXT_TELEMETRY_DISABLED=1 first if you don't want its framework, Next.js, to send usage reports to its maker.",
    },
  };

  const installTabs = Array.from(document.querySelectorAll("[data-install-tab]"));
  const installCode = document.querySelector("[data-install-code]");
  const installNote = document.querySelector("[data-install-note]");

  function selectInstall(name) {
    const opt = INSTALL_OPTIONS[name];
    if (installCode) installCode.textContent = opt.command;
    if (installNote) installNote.textContent = opt.note;
    installTabs.forEach((tab) => {
      const selected = tab.getAttribute("data-install-tab") === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = selected && document.getElementById(tab.getAttribute("aria-controls"));
      if (panel) panel.setAttribute("aria-labelledby", tab.id);
    });
  }

  installTabs.forEach((tab, at) => {
    tab.addEventListener("click", () => selectInstall(tab.getAttribute("data-install-tab")));
    // One tab stop for the set; the arrow keys, Home and End move between its tabs and show them.
    tab.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const last = installTabs.length - 1;
      const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      installTabs[to].click();
      installTabs[to].focus();
    });
  });

  // Whether the text reached the clipboard.
  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(
        () => true,
        () => fallbackCopy(text)
      );
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    const focused = document.activeElement;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      // Clipboard fallback unavailable
    }
    document.body.removeChild(ta);
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    return copied;
  }

  document.querySelectorAll("[data-copy]").forEach((btn) => {
    const label = btn.querySelector("[data-copy-label]");
    let timer = null;
    btn.addEventListener("click", () => {
      copyText(btn.parentElement.querySelector("code").textContent).then((copied) => {
        label.textContent = copied ? "Copied" : "Not copied";
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          label.textContent = "Copy";
        }, 1800);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Preview: one plan change, two running agents
  // ---------------------------------------------------------------------------
  const demo = document.querySelector("[data-demo]");
  if (!demo) return;

  const START = { approved: false, launched: false, held: false, told: "start" };

  // The words a session gets from Align (packages/align-agent/src/shared/envelope.ts and src/hooks/handlers.ts), shortened.
  const TOLD = {
    start: "Working from version 1, which says nothing about email addresses.",
    hold: 'Align: Dana Lee paused all agents on goal "Ship CSV export". Work resumes when they release it. Your changes so far stay in place.',
    plan: '[Align] Goal "Ship CSV export" is now v2 (active). Added limit: Must not "include customer email addresses in the export".',
    released: '[Align] Dana Lee released the hold on goal "Ship CSV export", so it no longer blocks tools.',
  };
  TOLD.both = `${TOLD.plan}\n${TOLD.released}`;

  // What a press does, by the product's rules: only an approved change is sent, sending it leaves a hold in place, and
  // only the release ends a hold. A version sent during a hold is read once the hold ends, before the release.
  function press(was, action) {
    if (action === "approve") return { ...was, approved: true };
    if (action === "launch") return was.approved && !was.launched ? { ...was, launched: true, told: "plan" } : was;
    if (action === "hold") return { ...was, held: true, told: "hold" };
    if (action === "release") return { ...was, held: false, told: was.told === "plan" ? "both" : "released" };
    return START;
  }

  function describe(was, action, now) {
    const on = `Both agents are ${now.held ? "still on hold, and " : ""}still on version 1.`;
    if (action === "approve") return was.approved ? "This change is already approved." : `Approved, but not sent. ${on}`;
    if (action === "launch") {
      if (!was.approved) return `Not sent: this change is waiting for approval. ${on}`;
      if (was.launched) return "This change is already launched as version 2.";
      return now.held
        ? "Launched as version 2. Both agents stay blocked, and get it when the hold ends."
        : "Launched as version 2. Each agent got it at its next prompt.";
    }
    if (action === "hold") return "On hold. Align refused each agent's edit.";
    if (action === "release") return `Hold released. Both agents ${now.told === "both" ? "got version 2 and " : ""}can edit again.`;
    return "Both agents are working from version 1.";
  }

  const goalPill = demo.querySelector("[data-demo-goal]");
  const changePill = demo.querySelector("[data-demo-change]");
  const status = demo.querySelector("[data-demo-status]");
  const [approveBtn, launchBtn, holdBtn] = demo.querySelectorAll(".step");
  const agents = demo.querySelectorAll("[data-agent]");
  let state = START;

  function setStep(btn, { next, done, off, label }) {
    btn.classList.toggle("is-next", next);
    btn.classList.toggle("is-done", done);
    // Not the disabled attribute: the button keeps the keyboard's place, and a press says why nothing happened.
    if (off) btn.setAttribute("aria-disabled", "true");
    else btn.removeAttribute("aria-disabled");
    btn.querySelector("[data-step-label]").textContent = label;
  }

  function setPill(pill, text, tone) {
    pill.textContent = text;
    pill.className = tone ? `pill pill-${tone}` : "pill";
  }

  function render() {
    const { approved, launched, held, told } = state;
    const has = launched && !(held && told === "plan"); // whether the agents have version 2: sent during a hold, not yet
    setPill(goalPill, held ? "On hold" : `Version ${launched ? 2 : 1}`, held ? "declined" : launched ? "launched" : "");
    if (launched) setPill(changePill, "Sent", "launched");
    else if (approved) setPill(changePill, "Approved, not sent", "approved");
    else setPill(changePill, "Waiting for approval", "pending");

    setStep(approveBtn, { next: !approved, done: approved, off: approved, label: approved ? "Change approved" : "Approve the change" });
    setStep(launchBtn, { next: approved && !launched, done: launched, off: !approved || launched, label: launched ? "Sent to the running agents" : "Send it to the running agents" });
    setStep(holdBtn, { next: told === "plan" && !held, done: false, off: false, label: held ? "Release the hold" : "Put the goal on hold" });
    holdBtn.setAttribute("data-demo-action", held ? "release" : "hold");

    agents.forEach((agent) => {
      agent.classList.toggle("is-blocked", held);
      agent.classList.toggle("is-told", told !== "start");
      setPill(agent.querySelector("[data-agent-version]"), `Version ${has ? 2 : 1}`, has ? "launched" : "");
      agent.querySelector("[data-agent-verdict]").textContent = held ? "Blocked" : "Allowed";
      agent.querySelector("[data-agent-says]").textContent = TOLD[held ? "hold" : told];
    });
  }

  demo.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-demo-action]");
    if (!btn || e.detail > 1) return; // the second half of a double-click would undo a hold
    const action = btn.getAttribute("data-demo-action");
    const was = state;
    state = press(was, action);
    status.textContent = describe(was, action, state);
    render();
    if (action === "hold") agents[0].scrollIntoView({ block: "nearest" }); // the refusal, on a screen too short for it
  });
})();
