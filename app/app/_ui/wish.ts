"use client";
import { useEffect, useRef } from "react";

// What a person asked for when Align needed a new sign-in first (a Hold and its reason, say), kept in this browser
// through that sign-in so it is finished or offered again, never lost. One at a time, for the same person, for ten
// minutes, and gone once read.

const KEY = "align.wish";
const KEEP_MS = 10 * 60_000;

export type WishKind = "hold" | "release" | "stop" | "resume" | "request";
export type Typed = Record<string, unknown>;
interface Person {
  id?: string;
  signedInAt?: string;
}
interface Kept {
  kind: WishKind;
  /** The goal or workspace it is about. */
  about: string;
  typed: Typed;
  person: string;
  signedInAt: string;
  at: number;
  path: string;
  /** A page opened after the new sign-in: the way back is taken once. */
  arrived?: true;
}

function read(me: Person): Kept | null {
  try {
    const k = JSON.parse(localStorage.getItem(KEY) ?? "null") as Kept | null;
    if (!k) return null;
    const age = Date.now() - k.at;
    if (k.person === me.id && age >= 0 && age < KEEP_MS) return k;
    localStorage.removeItem(KEY);
  } catch {}
  return null;
}

const write = (k: Kept) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(k));
  } catch {}
};

export function keepWish(me: Required<Person>, kind: WishKind, about: string, typed: Typed = {}) {
  write({ kind, about, typed, person: me.id, signedInAt: me.signedInAt, at: Date.now(), path: window.location.pathname + window.location.search });
}

/** `take` the wish this control is for, once, when the page opens. `signedIn`: the person has signed in since. */
export function useWish(me: Required<Person>, kind: WishKind, about: string, take: (typed: Typed, signedIn: boolean) => void) {
  const fn = useRef(take);
  useEffect(() => {
    fn.current = take;
  }, [take]);
  const { id, signedInAt } = me;
  useEffect(() => {
    const k = read({ id });
    if (!k || k.kind !== kind || k.about !== about) return;
    localStorage.removeItem(KEY);
    fn.current(k.typed, signedInAt > k.signedInAt);
  }, [id, signedInAt, kind, about]);
}

/** On every page: forgets another person's wish, and where a new sign-in ended on a first page (a link in an email
 *  carries no way back), goes on to the page the wish was made on. */
export function useWishReturn({ id, signedInAt }: Person, go: (path: string) => void) {
  const to = useRef(go);
  useEffect(() => {
    to.current = go;
  }, [go]);
  useEffect(() => {
    if (!id || !signedInAt) return;
    const k = read({ id });
    if (!k || k.arrived || signedInAt <= k.signedInAt) return;
    const { pathname, search } = window.location;
    write({ ...k, arrived: true });
    if (/^\/app(\/w\/[^/]+)?\/?$/.test(pathname) && k.path !== pathname + search && k.path.startsWith("/app/")) to.current(k.path);
  }, [id, signedInAt]);
}
