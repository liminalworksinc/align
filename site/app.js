// Align standalone interactive demo & Brand-4 theme controller (zero external dependencies)

(function () {
  "use strict";

  // ---------------------------------------------------------------------------
  // Theme toggle (Obsidian #0A0A0B dark default <-> Warm Paper #F3F1EF light)
  // ---------------------------------------------------------------------------
  const root = document.documentElement;
  const themeToggle = document.querySelector("[data-theme-toggle]");
  const themeLabel = document.querySelector("[data-theme-label]");
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const demoVideo = document.querySelector("[data-demo-video]");
  const shotButtons = Array.from(document.querySelectorAll("[data-shot-theme]"));
  const shotLanding = document.querySelector('[data-shot-img="landing"]');
  const shotInbox = document.querySelector('[data-shot-img="inbox"]');
  const shotLandingLabel = document.querySelector('[data-shot-label="landing"]');
  const shotInboxLabel = document.querySelector('[data-shot-label="inbox"]');

  let userPickedShotTheme = false;

  function applyScreenshotTheme(mode) {
    const isLight = mode === "light";
    if (shotLanding) {
      shotLanding.src = isLight
        ? "assets/preview-landing-light.png"
        : "assets/preview-landing-dark.png";
    }
    if (shotInbox) {
      shotInbox.src = isLight
        ? "assets/preview-inbox-light.png"
        : "assets/preview-inbox-dark.png";
    }
    const labelText = isLight ? "Warm Paper light" : "Obsidian dark";
    if (shotLandingLabel) shotLandingLabel.textContent = labelText;
    if (shotInboxLabel) shotInboxLabel.textContent = labelText;

    shotButtons.forEach((btn) => {
      const selected = btn.getAttribute("data-shot-theme") === mode;
      btn.setAttribute("aria-pressed", String(selected));
    });
  }

  function applyTheme(theme, persist) {
    const mode = theme === "light" ? "light" : "dark";
    root.classList.add("theme-switching");
    root.setAttribute("data-theme", mode);
    if (themeLabel) {
      themeLabel.textContent = mode === "light" ? "Warm Paper" : "Obsidian";
    }
    if (themeToggle) {
      // The name starts with the words on the button, then says what pressing it does.
      themeToggle.setAttribute(
        "aria-label",
        mode === "light" ? "Warm Paper theme. Switch to the dark theme" : "Obsidian theme. Switch to the light theme"
      );
    }
    if (themeMeta) {
      themeMeta.setAttribute("content", mode === "light" ? "#F3F1EF" : "#0A0A0B");
    }
    if (demoVideo && demoVideo.currentTime === 0) {
      demoVideo.setAttribute(
        "poster",
        mode === "light" ? "assets/align-banner-light.png" : "assets/align-banner-dark.png"
      );
    }
    if (!userPickedShotTheme) {
      applyScreenshotTheme(mode);
    }
    if (persist) {
      try {
        window.localStorage.setItem("align-demo-theme", mode);
      } catch (_) {
        // Ignore storage restrictions
      }
    }
    // Force style flush before restoring hover transitions
    void root.offsetWidth;
    root.classList.remove("theme-switching");
  }

  const initialTheme = root.getAttribute("data-theme") === "light" ? "light" : "dark";
  applyTheme(initialTheme, false);

  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      const current = root.getAttribute("data-theme") === "light" ? "light" : "dark";
      applyTheme(current === "light" ? "dark" : "light", true);
    });
  }

  shotButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      userPickedShotTheme = true;
      const mode = btn.getAttribute("data-shot-theme") === "light" ? "light" : "dark";
      applyScreenshotTheme(mode);
    });
  });

  // ---------------------------------------------------------------------------
  // 1-Click Install Tabs + Copy button
  // ---------------------------------------------------------------------------
  const INSTALL_OPTIONS = {
    homebrew: {
      command: "brew install liminalworksinc/tap/align",
      note: "macOS Homebrew tap: installs the zero-dependency align CLI and universal Touch ID confirm helper. For the local web app too, run the installer with --app-only.",
    },
    cli: {
      command:
        "curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only",
      note: "macOS / Linux (Node.js 24+): installs only the align CLI, without cloning the local web studio. Add the hooks with align install.",
    },
    studio: {
      command:
        "curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash",
      note: "Full local studio: installs the align CLI plus the local SQLite web studio. Start it with npm run quickstart in ~/.align-app.",
    },
  };

  // Tabs by keyboard: one tab stop per set; the arrow keys, Home and End move between its tabs and show them.
  function wireTabKeys(tabs) {
    tabs.forEach((tab, at) => {
      tab.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const last = tabs.length - 1;
        const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        tabs[to].click();
        tabs[to].focus();
      });
    });
  }

  function selectTab(tab, selected) {
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = selected && document.getElementById(tab.getAttribute("aria-controls"));
    if (panel) panel.setAttribute("aria-labelledby", tab.id);
  }

  let activeInstall = "homebrew";
  const installTabs = Array.from(document.querySelectorAll("[data-install-tab]"));
  const installCode = document.querySelector("[data-install-code]");
  const installNote = document.querySelector("[data-install-note]");
  const installCopyBtn = document.querySelector("[data-install-copy]");
  let copyTimer = null;

  function renderInstall() {
    const opt = INSTALL_OPTIONS[activeInstall] || INSTALL_OPTIONS.homebrew;
    if (installCode) {
      installCode.innerHTML = "";
      const sigil = document.createElement("span");
      sigil.className = "prompt-sigil";
      sigil.textContent = "$";
      installCode.appendChild(sigil);
      installCode.appendChild(document.createTextNode(opt.command));
    }
    if (installNote) {
      installNote.textContent = opt.note;
    }
    installTabs.forEach((tab) => {
      selectTab(tab, tab.getAttribute("data-install-tab") === activeInstall);
    });
  }

  installTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      activeInstall = tab.getAttribute("data-install-tab") || "homebrew";
      renderInstall();
      if (installCopyBtn) installCopyBtn.textContent = "Copy";
    });
  });

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch (_) {
      // Clipboard fallback unavailable
    }
    document.body.removeChild(ta);
  }

  if (installCopyBtn) {
    installCopyBtn.addEventListener("click", () => {
      const opt = INSTALL_OPTIONS[activeInstall] || INSTALL_OPTIONS.homebrew;
      copyText(opt.command).then(() => {
        installCopyBtn.textContent = "Copied";
        if (copyTimer) window.clearTimeout(copyTimer);
        copyTimer = window.setTimeout(() => {
          installCopyBtn.textContent = "Copy";
        }, 1800);
      });
    });
  }

  wireTabKeys(installTabs);
  renderInstall();

  // ---------------------------------------------------------------------------
  // Interactive 3-Step Northstar Control-Loop Preview
  // ---------------------------------------------------------------------------
  const state = {
    step: "approve", // "approve" | "launch" | "inbox"
    proposal: "pending", // "pending" | "changes_requested" | "approved" | "launched"
    held: false,
    holdVisited: false,
    inbox: "waiting", // "waiting" | "landed" | "always" | "declined" | "undone"
    eventCounter: 1,
    audit: [],
  };

  function makeTime(offsetSec) {
    const total = 14 * 3600 + 22 * 60 + offsetSec;
    const h = String(Math.floor(total / 3600) % 24).padStart(2, "0");
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
    const s = String(total % 60).padStart(2, "0");
    return `${h}:${m}:${s}`;
  }

  function seedAudit() {
    state.eventCounter = 4;
    state.audit = [
      {
        time: makeTime(18),
        tag: "PreToolUse allow",
        tone: "receipt",
        msg: "Claude Code hook verified v1 offline (24 ms) · Edit src/signup/regulated-gate.ts",
      },
      {
        time: makeTime(12),
        tag: "budget 80%",
        tone: "watch",
        msg: "Security team at $240 / $300 UTC month (non-blocking systemMessage notice)",
      },
      {
        time: makeTime(5),
        tag: "proposal rev 1",
        tone: "receipt",
        msg: "Proposed +Pen test window booked (before launch) · awaiting Security lead",
      },
    ];
  }

  function pushAudit(tag, tone, msg) {
    state.eventCounter += 1;
    state.audit.unshift({
      time: makeTime(18 + state.eventCounter * 3),
      tag,
      tone,
      msg,
    });
    if (state.audit.length > 8) {
      state.audit.length = 8;
    }
  }

  const demoTabs = Array.from(document.querySelectorAll("[data-demo-tab]"));
  const paneMain = document.querySelector("[data-pane-main]");
  const paneInbox = document.querySelector("[data-pane-inbox]");
  const controlsApprove = document.querySelector('[data-step-controls="approve"]');
  const controlsLaunch = document.querySelector('[data-step-controls="launch"]');

  const goalStatusEl = document.querySelector("[data-goal-status]");
  const decisionRecordEl = document.querySelector("[data-decision-record]");
  const approveNoteEl = document.querySelector("[data-approve-note]");
  const launchNoteEl = document.querySelector("[data-launch-note]");
  const planPillEl = document.querySelector("[data-plan-pill]");
  const receiptPillEl = document.querySelector("[data-receipt-pill]");
  const agentDotEl = document.querySelector("[data-agent-dot]");
  const hookViewEl = document.querySelector("[data-hook-view]");
  const auditListEl = document.querySelector("[data-audit-list]");

  const btnApprove = document.querySelector('[data-action="approve"]');
  const btnRequestChanges = document.querySelector('[data-action="request-changes"]');
  const btnGotoLaunch = document.querySelector('[data-action="goto-launch"]');
  const btnLaunch = document.querySelector('[data-action="launch"]');
  const btnToggleHold = document.querySelector('[data-action="toggle-hold"]');
  const btnGotoInbox = document.querySelector('[data-action="goto-inbox"]');
  const btnReset = document.querySelector("[data-demo-reset]");

  const inboxStatusEl = document.querySelector("[data-inbox-status]");
  const inboxDotEl = document.querySelector("[data-inbox-dot]");
  const worktreePillEl = document.querySelector("[data-worktree-pill]");
  const inboxTerminalEl = document.querySelector("[data-inbox-terminal]");
  const btnInboxTouch = document.querySelector('[data-action="inbox-touch-id"]');
  const btnInboxAlways = document.querySelector('[data-action="inbox-always"]');
  const btnInboxDecline = document.querySelector('[data-action="inbox-decline"]');
  const btnInboxUndo = document.querySelector('[data-action="inbox-undo"]');

  /** Writes only a change, so a status line is announced when it says something new. */
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function setPill(el, toneClass, text) {
    if (!el) return;
    el.className = toneClass ? `pill ${toneClass}` : "pill";
    setText(el, text);
  }

  function renderAudit() {
    if (!auditListEl) return;
    auditListEl.innerHTML = "";
    for (const item of state.audit) {
      const li = document.createElement("li");
      li.className = `audit-entry tone-${item.tone}`;

      const time = document.createElement("span");
      time.className = "audit-time";
      time.textContent = item.time;

      const tag = document.createElement("span");
      tag.className = `audit-tag tone-${item.tone}`;
      tag.textContent = item.tag;

      const msg = document.createElement("span");
      msg.className = "audit-msg";
      msg.textContent = item.msg;

      li.appendChild(time);
      li.appendChild(tag);
      li.appendChild(msg);
      auditListEl.appendChild(li);
    }
  }

  function renderHookPane() {
    if (!hookViewEl) return;
    const version = state.proposal === "launched" ? "v2" : "v1";
    const receipt = state.held
      ? "enforced"
      : state.proposal === "launched"
        ? "applied"
        : "received";

    setPill(planPillEl, state.proposal === "launched" ? "pill-launched" : "", `Plan: ${version}`);
    setPill(receiptPillEl, state.held ? "pill-declined" : "pill-receipt", `Receipt: ${receipt}`);

    if (agentDotEl) {
      agentDotEl.className = state.held
        ? "dot dot-red"
        : state.proposal === "launched"
          ? "dot dot-blue"
          : "dot dot-green";
    }

    if (state.held) {
      hookViewEl.innerHTML = `
        <p class="term-cmd">$ Edit src/signup/regulated-gate.ts</p>
        <div class="term-box denied" style="margin-top: 8px;" data-hook-state="denied">
          <div style="font-weight: 700; color: var(--st-declined);">PreToolUse DENIED (fail-closed, 38 ms offline)</div>
          <pre class="term-json">{"hookSpecificOutput":{"permissionDecision":"deny","reason":"Goal held: Pass the security review"}}</pre>
          <div style="margin-top: 8px; color: var(--ev-receipt);">Delivery: sent -&gt; received -&gt; enforced</div>
        </div>
      `;
    } else if (state.proposal === "launched") {
      hookViewEl.innerHTML = `
        <p class="term-cmd">$ PreToolUse check · offline 29 ms · Claude Code + Codex</p>
        <div class="term-box launched" style="margin-top: 8px;" data-hook-state="launched">
          <div style="font-weight: 700; color: var(--st-launched);">&lt;align-goal-delta version="v1 -&gt; v2"&gt;</div>
          <div style="margin-top: 4px;">Goal: Pass the security review</div>
          <div style="color: var(--st-approved);">+ Measure: Pen test window booked (before launch)</div>
          <div style="color: var(--st-pending);">Limit (must not): Push the pen-test window past May</div>
          <div style="font-weight: 700; color: var(--st-launched);">&lt;/align-goal-delta&gt;</div>
          <div style="margin-top: 8px; color: var(--ev-receipt);">Delivery: sent -&gt; received -&gt; applied (v2)</div>
        </div>
      `;
    } else {
      const statusText =
        state.proposal === "approved"
          ? "Status: v2 is approved, not launched. Running session stays safely on v1."
          : state.proposal === "changes_requested"
            ? "Status: Changes requested on rev 1. Session continues uninterrupted on v1."
            : "Status: PreToolUse allow · No unlaunched changes injected.";

      hookViewEl.innerHTML = `
        <p class="term-cmd">$ PreToolUse check · offline 24 ms · Edit src/signup/regulated-gate.ts</p>
        <div class="term-box" style="margin-top: 8px;" data-hook-state="stay-v1">
          <div><strong>Active plan:</strong> Pass the security review (v1)</div>
          <div style="margin-top: 4px;">Measures: Open high-severity findings (0), Review signed off (end of quarter)</div>
          <div style="margin-top: 4px; color: var(--st-pending);">Limit: Push the pen-test window past May</div>
          <div style="margin-top: 8px; color: var(--st-approved);">${statusText}</div>
          <div style="margin-top: 6px; color: var(--text-3);">Delivery: received (v1) · 0 prompts proxied</div>
        </div>
      `;
    }
  }

  function renderInbox() {
    const statusMap = {
      waiting: ["pill-pending", "Waiting for Touch ID"],
      landed: ["pill-approved", "Landed on draft branch"],
      always: ["pill-launched", "Always allow (draft branches)"],
      declined: ["pill-declined", "Declined · 0 bytes uploaded"],
      undone: ["", "Rolled back via align undo"],
    };
    const [tone, label] = statusMap[state.inbox] || statusMap.waiting;
    setPill(inboxStatusEl, tone, label);

    if (inboxDotEl) {
      inboxDotEl.className =
        state.inbox === "declined"
          ? "dot dot-red"
          : state.inbox === "landed" || state.inbox === "always"
            ? "dot dot-green"
            : "dot dot-blue";
    }

    setPill(
      worktreePillEl,
      state.inbox === "declined" ? "pill-declined" : state.inbox === "waiting" ? "" : "pill-receipt",
      "Working tree: untouched"
    );

    const landedOrAlways = state.inbox === "landed" || state.inbox === "always";
    if (btnInboxTouch) btnInboxTouch.disabled = state.inbox === "landed";
    if (btnInboxAlways) btnInboxAlways.disabled = state.inbox === "always";
    if (btnInboxDecline) {
      btnInboxDecline.classList.toggle("hidden", landedOrAlways);
      btnInboxDecline.disabled = state.inbox === "declined";
    }
    if (btnInboxUndo) {
      btnInboxUndo.classList.toggle("hidden", !landedOrAlways);
    }

    if (!inboxTerminalEl) return;

    if (state.inbox === "waiting") {
      inboxTerminalEl.innerHTML = `
        <div class="term-box" data-inbox-state="waiting">
          <div><strong>Zero source bytes on server before consent.</strong></div>
          <div style="margin-top: 6px;">1. Maya Chen confirmed locally with Touch ID and shared metadata only via <code>/app/h/9f3a81e4</code>.</div>
          <div style="margin-top: 4px;">2. Click <strong>Confirm with Touch ID &amp; land draft branch</strong> to issue a single-use SHA-256 grant and land onto <code>align/pen-test-gate-check</code>.</div>
        </div>
      `;
    } else if (landedOrAlways) {
      const ruleLine =
        state.inbox === "always"
          ? `<div style="margin-top: 6px; color: var(--st-launched);">Standing rule saved: Maya Chen -&gt; align/* draft branches only.</div>`
          : "";
      inboxTerminalEl.innerHTML = `
        <div class="term-box approved" data-inbox-state="${state.inbox}">
          <div style="font-weight: 700; color: var(--st-approved);">Touch ID verified (Secure Enclave P-256)</div>
          <div style="margin-top: 6px;">Key fingerprint: 8a1f 920b ... 4d2c</div>
          <div>Draft branch: align/pen-test-gate-check</div>
          <div>Working files modified: 0 (isolated git ref only)</div>
          ${ruleLine}
        </div>
        <p class="term-cmd" style="margin-top: 10px;">
          Receipt recorded: <span style="color: var(--ev-receipt);">align sent --share-card 9f3a81e4</span> · Inspect with <code>align drafts</code> or roll back via <code>align undo --cwd ~/code/onboarding</code>.
        </p>
      `;
    } else if (state.inbox === "declined") {
      inboxTerminalEl.innerHTML = `
        <div class="term-box denied" data-inbox-state="declined">
          <div style="font-weight: 700; color: var(--st-declined);">Request declined</div>
          <div style="margin-top: 6px;">No delivery grant was issued. 0 source bytes left Maya Chen's machine.</div>
        </div>
      `;
    } else if (state.inbox === "undone") {
      inboxTerminalEl.innerHTML = `
        <div class="term-box" data-inbox-state="undone">
          <div style="font-weight: 700; color: var(--text-1);">$ align undo --cwd ~/code/onboarding</div>
          <div style="margin-top: 6px; color: var(--st-approved);">Removed draft ref align/pen-test-gate-check. Repository restored cleanly (0 leftover files).</div>
        </div>
      `;
    }
  }

  function renderDemo() {
    const isInbox = state.step === "inbox";
    if (paneMain) paneMain.classList.toggle("hidden", isInbox);
    if (paneInbox) paneInbox.classList.toggle("hidden", !isInbox);
    if (controlsApprove) controlsApprove.classList.toggle("hidden", state.step !== "approve");
    if (controlsLaunch) controlsLaunch.classList.toggle("hidden", state.step !== "launch");

    const completed = {
      approve: state.proposal === "approved" || state.proposal === "launched",
      launch: state.proposal === "launched" || state.holdVisited,
      inbox: state.inbox !== "waiting",
    };

    demoTabs.forEach((tab) => {
      const id = tab.getAttribute("data-demo-tab");
      const active = id === state.step;
      const done = Boolean(completed[id]);
      selectTab(tab, active);
      tab.setAttribute("data-completed", String(done));

      const numEl = tab.querySelector(`[data-step-num="${id}"]`);
      const doneEl = tab.querySelector(`[data-step-done="${id}"]`);
      const idx = id === "approve" ? "1" : id === "launch" ? "2" : "3";
      if (numEl) numEl.textContent = done && !active ? "ok" : idx;
      if (doneEl) doneEl.classList.toggle("hidden", !done);
    });

    // Goal status pill
    if (state.held) {
      setPill(goalStatusEl, "pill-declined", "Goal held (fail-closed)");
    } else if (state.proposal === "pending") {
      setPill(goalStatusEl, "pill-pending", "Pending approval");
    } else if (state.proposal === "changes_requested") {
      setPill(goalStatusEl, "pill-watch", "Changes requested");
    } else if (state.proposal === "approved") {
      setPill(goalStatusEl, "pill-approved", "Approved, not yet launched");
    } else {
      setPill(goalStatusEl, "pill-launched", "Launched v2");
    }

    // Step 1 buttons & callout
    if (btnApprove) {
      const alreadyApproved = state.proposal === "approved" || state.proposal === "launched";
      btnApprove.disabled = alreadyApproved;
      btnApprove.textContent = alreadyApproved
        ? "Approved (rev 1)"
        : state.proposal === "changes_requested"
          ? "Approve revised proposal"
          : "Approve proposal";
    }
    if (btnRequestChanges) {
      btnRequestChanges.disabled = state.proposal === "approved" || state.proposal === "launched";
    }
    if (btnGotoLaunch) {
      btnGotoLaunch.classList.toggle(
        "hidden",
        state.proposal !== "approved" && state.proposal !== "launched"
      );
    }

    if (approveNoteEl) {
      if (state.proposal === "approved" || state.proposal === "launched") {
        approveNoteEl.className = "callout callout-approved";
        approveNoteEl.innerHTML =
          'Recorded: <strong>Approved, not yet launched.</strong> Running sessions on the right stay safely on <code>v1</code> until you explicitly launch <code>v2</code> in Step 2.';
      } else if (state.proposal === "changes_requested") {
        approveNoteEl.className = "callout callout-watch";
        approveNoteEl.innerHTML =
          'Counter recorded: <strong>"Add explicit SOC 2 vendor SLA before May cutoff."</strong> Running agents remain on <code>v1</code>. Click <strong>Approve revised proposal</strong> to ratify.';
      } else {
        approveNoteEl.className = "callout";
        approveNoteEl.innerHTML =
          "Approver set: <strong>Security lead</strong>. Click <strong>Approve proposal</strong> to record approval without silently mutating running agents, or click <strong>Request changes</strong> to counter.";
      }
    }

    // Step 2 buttons & callout
    if (btnLaunch) {
      btnLaunch.disabled = state.proposal === "launched" && !state.held;
      btnLaunch.textContent =
        state.proposal === "launched" ? "v2 launched to sessions" : "Launch v2";
    }
    if (btnToggleHold) {
      btnToggleHold.className = state.held ? "btn btn-approved" : "btn btn-danger";
      btnToggleHold.textContent = state.held ? "Resume goal" : "Hold goal";
    }
    if (launchNoteEl) {
      if (state.held) {
        launchNoteEl.className = "callout callout-declined";
        launchNoteEl.textContent =
          "Hold active: every local PreToolUse hook bound to this goal fails closed offline until you click Resume goal.";
      } else if (state.proposal === "launched") {
        launchNoteEl.className = "callout callout-launched";
        launchNoteEl.textContent =
          "Version 2 is live: local hooks injected the approved delta on the next turn and logged an applied delivery receipt.";
      } else {
        launchNoteEl.className = "callout";
        launchNoteEl.innerHTML =
          "Active run monitored across <strong>Claude Code</strong> and <strong>Codex</strong>. Launch v2 to push the approved diff at the next turn, or click <strong>Hold goal</strong> to test fail-closed PreToolUse blocking.";
      }
    }

    // Decision record strip
    if (decisionRecordEl) {
      if (state.held) {
        setText(decisionRecordEl, "Goal held by you (agents paused fail-closed)");
      } else if (state.proposal === "launched") {
        setText(decisionRecordEl, "Approved rev 1 -> Launched v2 by you");
      } else if (state.proposal === "approved") {
        setText(decisionRecordEl, "Approved rev 1 by you (not yet launched)");
      } else if (state.proposal === "changes_requested") {
        setText(decisionRecordEl, "Changes requested on rev 1 by you");
      } else {
        setText(decisionRecordEl, "Waiting for Security lead review");
      }
    }

    renderHookPane();
    renderAudit();
    renderInbox();
  }

  // Event bindings
  demoTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.getAttribute("data-demo-tab");
      if (target === "approve" || target === "launch" || target === "inbox") {
        state.step = target;
        renderDemo();
      }
    });
  });

  wireTabKeys(demoTabs);

  if (btnApprove) {
    btnApprove.addEventListener("click", () => {
      state.proposal = "approved";
      pushAudit(
        "proposal approved",
        "approved",
        "Security lead approved rev 1 (running sessions remain on v1 until launched)"
      );
      renderDemo();
    });
  }

  if (btnRequestChanges) {
    btnRequestChanges.addEventListener("click", () => {
      state.proposal = "changes_requested";
      pushAudit(
        "changes requested",
        "watch",
        "Reviewer requested SOC 2 vendor SLA before May cutoff (v1 unchanged)"
      );
      renderDemo();
    });
  }

  if (btnGotoLaunch) {
    btnGotoLaunch.addEventListener("click", () => {
      state.step = "launch";
      renderDemo();
    });
  }

  if (btnLaunch) {
    btnLaunch.addEventListener("click", () => {
      state.proposal = "launched";
      state.held = false;
      state.step = "launch";
      pushAudit(
        "v2 launched",
        "launched",
        "Injected <align-goal-delta v1 -> v2> to Claude Code & Codex (receipt: applied)"
      );
      renderDemo();
    });
  }

  if (btnToggleHold) {
    btnToggleHold.addEventListener("click", () => {
      state.held = !state.held;
      state.holdVisited = true;
      state.step = "launch";
      if (state.held) {
        pushAudit(
          "PreToolUse DENIED",
          "denied",
          'Fail-closed hold (38 ms offline): {"permissionDecision":"deny","reason":"Goal held: Pass the security review"}'
        );
      } else {
        const activeVer = state.proposal === "launched" ? "v2" : "v1";
        pushAudit(
          "goal resumed",
          "approved",
          `Hold released by owner · PreToolUse restored to allow on ${activeVer}`
        );
      }
      renderDemo();
    });
  }

  if (btnGotoInbox) {
    btnGotoInbox.addEventListener("click", () => {
      state.step = "inbox";
      renderDemo();
    });
  }

  if (btnInboxTouch) {
    btnInboxTouch.addEventListener("click", () => {
      state.inbox = "landed";
      pushAudit(
        "Touch ID landed",
        "approved",
        "Landed 9f3a81e4 onto align/pen-test-gate-check (working tree untouched)"
      );
      renderDemo();
    });
  }

  if (btnInboxAlways) {
    btnInboxAlways.addEventListener("click", () => {
      state.inbox = "always";
      pushAudit(
        "standing rule",
        "launched",
        "Saved draft-branch rule for Maya Chen and landed align/pen-test-gate-check"
      );
      renderDemo();
    });
  }

  if (btnInboxDecline) {
    btnInboxDecline.addEventListener("click", () => {
      state.inbox = "declined";
      pushAudit("inbox declined", "denied", "Declined edit request · 0 source bytes uploaded");
      renderDemo();
    });
  }

  if (btnInboxUndo) {
    btnInboxUndo.addEventListener("click", () => {
      state.inbox = "undone";
      pushAudit(
        "align undo",
        "receipt",
        "Rolled back align/pen-test-gate-check cleanly via align undo --cwd ~/code/onboarding"
      );
      renderDemo();
    });
  }

  if (btnReset) {
    btnReset.addEventListener("click", () => {
      state.step = "approve";
      state.proposal = "pending";
      state.held = false;
      state.holdVisited = false;
      state.inbox = "waiting";
      seedAudit();
      renderDemo();
    });
  }

  seedAudit();
  renderDemo();
})();
