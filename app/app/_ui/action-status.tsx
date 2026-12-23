"use client";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

// What an action did, in one place for the whole app: kit's useAction tells this module which control the person used
// and how it went, and the page frame (kit's Shell) shows it, reads it out and keeps the keyboard's place. An action
// often replaces its own button (Stop becomes Resume, a row goes away), and the browser then drops focus to the top of
// the page without a word.

const SHOW_MS = 8000;
/** How long after an action its reload may still take the control away. */
const WATCH_MS = 6000;

let last: { text: string; at: number } | null = null;
let frame: { show: (text: string) => void; box: HTMLElement | null } | null = null;
/** Where the keyboard was: the containers of the control last used, nearest first. */
let place: HTMLElement[] = [];
/** What takes that control's place (a selector), when the action moves it: the banner with Release, after a Hold. */
let next: string | undefined;
/** On screen: the page a person came from stays in the document, hidden, with what it held. */
const theNext = () => (next ? [...document.querySelectorAll<HTMLElement>(next)].find((e) => e.getClientRects().length > 0) : undefined);
let stopWatch: (() => void) | null = null;

/** How much of the window the line takes while it is up, with some air. */
const room = () => (frame?.box?.textContent ? frame.box.parentElement!.offsetHeight + 24 : 0);

/** Show and read out one line. It outlives a page change, so an action that opens another page is confirmed there. */
export function say(text: string) {
  last = { text, at: Date.now() };
  frame?.show(text);
}

function controlNow(): HTMLElement | null {
  const e = window.event;
  const from = e instanceof SubmitEvent ? e.submitter : e?.target instanceof Element ? e.target.closest("button, a[href], input, select, textarea, summary") : null;
  const el = from ?? document.activeElement;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

const isField = (el: HTMLElement) => el.matches("select, textarea, input:not([type=submit]):not([type=button])");

function nameOf(el: HTMLElement): string {
  const by = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => (id && document.getElementById(id)?.textContent) || "");
  const text = el.getAttribute("aria-label") || by.join(" ").trim() || (isField(el) ? (el as HTMLInputElement).labels?.[0]?.textContent : el.textContent) || "";
  return text.replace(/\s+/g, " ").trim().replace(/[.…:]+$/, "").slice(0, 80);
}

/** Call when an action starts, inside the event that started it; call the result when it has ended. `said`: the line to
 *  show, null for none; left out, the control's own name ("Done: Save name."), unless the page shows a notice itself.
 *  `to`: a selector of what takes the control's place, which is brought into view once it is there. An action that
 *  finishes by itself after a sign-in (wish.ts) has no control: with `to` it gives the keyboard a place all the same. */
export function pressed(): (ok: boolean, said?: string | null, to?: string) => void {
  const el = controlNow();
  const name = el ? nameOf(el) : "";
  const field = !!el && isField(el);
  const around: HTMLElement[] = [];
  for (let p = el?.parentElement; p; p = p.parentElement) around.push(p);
  const before = new Set(document.querySelectorAll("[data-notice]"));
  const notice = () => [...document.querySelectorAll<HTMLElement>("[data-notice]")].find((n) => !before.has(n));
  return (ok, said, to) => {
    const line = ok && (said === undefined ? !!name : !!said);
    if (ok && said) say(said);
    else if (ok && said === undefined && name) setTimeout(() => notice() || say(`${field ? "Saved" : "Done"}: ${name}.`), 150);
    if (!el && !(ok && to)) return;
    place = around;
    next = ok ? to : undefined;
    stopWatch?.();
    const until = Date.now() + WATCH_MS;
    let shown = false;
    let timer: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(timer);
      removeEventListener("pointerdown", stop, true);
      removeEventListener("keydown", stop, true);
      stopWatch = null;
    };
    const look = () => {
      // Once the line is up, so that it does not end up under it; from its first words on where the window is short.
      const there = !shown && (said === null || room()) ? theNext() : null;
      if (there) {
        shown = true;
        const { top, bottom } = there.getBoundingClientRect();
        if (top < room() || bottom > innerHeight - room()) there.scrollIntoView();
      }
      // Only where the browser dropped focus: a person who moved on, or a page that placed focus itself, is left alone.
      if (!document.activeElement || document.activeElement === document.body) {
        const back = el?.isConnected && !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0 ? el : null;
        const at = notice() ?? back ?? (line ? frame?.box : null);
        if (!at) backToPlace();
        else if (at !== frame?.box || at.textContent) at.focus({ preventScroll: at === frame?.box }); // the line's words come a moment later
      }
      if (Date.now() < until) timer = setTimeout(look, 100);
      else stop();
    };
    timer = setTimeout(look, 30);
    addEventListener("pointerdown", stop, true);
    addEventListener("keydown", stop, true);
    stopWatch = stop;
  };
}

/** Call when a press takes its own button away without doing anything worth a line (Show all, Try again): the keyboard
 *  goes on from there, or at `to`. */
export const keepPlace = (to?: string) => pressed()(true, null, to);

/** Back to where the person was: the next Tab continues from there. */
function backToPlace() {
  const at = theNext() ?? place.find((p) => p.isConnected && p !== document.body && p !== document.documentElement);
  if (!at) return;
  if (!at.hasAttribute("tabindex")) {
    at.setAttribute("tabindex", "-1");
    at.addEventListener("blur", () => at.removeAttribute("tabindex"), { once: true });
  }
  at.focus({ preventScroll: true });
}

/** The line itself, once per page frame. The live region is always there, so its words are read when they arrive. */
export function ActionStatus() {
  const [text, setText] = useState("");
  const box = useRef<HTMLParagraphElement>(null);
  const hover = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hide = () => {
      // Read at the person's pace: it stays while the pointer or the keyboard is on it.
      if (hover.current || (document.activeElement && document.activeElement === box.current)) timer = setTimeout(hide, 1000);
      else setText("");
    };
    const mine = {
      box: box.current,
      show: (t: string) => {
        clearTimeout(timer);
        setText(""); // the same words twice are read twice
        timer = setTimeout(() => {
          setText(t);
          timer = setTimeout(hide, SHOW_MS);
        }, 60);
      },
    };
    frame = mine;
    if (last && Date.now() - last.at < SHOW_MS) mine.show(last.text);
    return () => {
      clearTimeout(timer);
      if (frame === mine) frame = null;
    };
  }, []);
  // While the line is up, what is scrolled into view (a control that Tab moves to) stays clear of it.
  useLayoutEffect(() => {
    const page = document.documentElement;
    page.style.scrollPaddingBlock = text ? `${room()}px` : "";
    return () => void (page.style.scrollPaddingBlock = "");
  }, [text]);
  const close = () => {
    last = null;
    setText("");
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Tab" && e.key !== "Escape") return;
    if (e.key === "Escape") close();
    backToPlace();
  };
  // At the bottom of a wide window. On a phone or tablet at the top: what a person presses next is further down, and the
  // keyboard on the screen covers the bottom.
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-[70] flex justify-center p-4 max-lg:top-0 max-lg:bottom-auto max-lg:p-2">
      <div
        onPointerEnter={() => (hover.current = true)}
        onPointerLeave={() => (hover.current = false)}
        className={text ? "pointer-events-auto flex max-w-[560px] items-center gap-3 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-overlay) py-2 pr-2 pl-4 shadow-(--shadow-pop)" : ""}
      >
        <p ref={box} role="status" tabIndex={-1} data-action-status onKeyDown={onKeyDown} className="min-w-0 rounded-(--radius-s) text-[15px] text-(--text-1) [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-(--focus)">
          {text}
        </p>
        {text && (
          <button type="button" onClick={close} aria-label="Dismiss this message" className="inline-flex min-h-[36px] shrink-0 items-center rounded-(--radius-s) px-2 text-[14px] text-(--text-2) hover:text-(--text-1) max-sm:min-h-[44px]">
            Dismiss
          </button>
        )}
      </div>
    </div>
  );
}
