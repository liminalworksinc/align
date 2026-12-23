"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Btn } from "./kit";

/** A button for something worth asking about first. The first press asks, in the page: what will happen, the same
 *  action again, and Cancel. Escape cancels too, and the keyboard goes back to the button. For a deletion the keyboard
 *  starts on Cancel. */
export function ConfirmBtn({
  children,
  question,
  onConfirm,
  kind = "secondary",
  label,
  disabled,
}: {
  children: ReactNode;
  question: ReactNode;
  onConfirm: () => unknown;
  kind?: "primary" | "secondary" | "danger";
  /** The accessible name where several of these share their words. */
  label?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (open) first.current?.focus();
    else if (asked.current) opener.current?.focus();
    asked.current = open;
  }, [open]);
  if (!open)
    return (
      <Btn ref={opener} kind={kind} label={label} disabled={disabled} expanded={false} onClick={() => setOpen(true)}>
        {children}
      </Btn>
    );
  const close = () => setOpen(false);
  return (
    <div
      role="group"
      aria-labelledby={`${id}-q`}
      data-confirm
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
      className="w-full basis-full rounded-(--radius-m) border border-(--line-strong) bg-(--bg-raised) p-3 text-left"
    >
      <p id={`${id}-q`} className="mb-3 max-w-prose text-[14px] text-(--text-1)">
        {question}
      </p>
      <div className="flex flex-wrap gap-2">
        <Btn
          ref={kind === "danger" ? undefined : first}
          kind={kind === "secondary" ? "primary" : kind}
          label={label}
          describedBy={`${id}-q`}
          disabled={disabled}
          onClick={() => {
            void Promise.resolve(onConfirm()).finally(close);
          }}
        >
          {children}
        </Btn>
        <Btn ref={kind === "danger" ? first : undefined} kind="secondary" describedBy={`${id}-q`} onClick={close}>
          Cancel
        </Btn>
      </div>
    </div>
  );
}
