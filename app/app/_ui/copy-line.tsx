"use client";
import { useState, type ReactNode } from "react";
import { Btn } from "./kit";

/** What to do with a command, its Copy button, and the whole command. */
export function CopyLine({ line, children, main = false }: { line: string; children?: ReactNode; main?: boolean }) {
  // A page without https has no clipboard, and a browser may refuse. The person then selects the line and copies it.
  const [tried, setTried] = useState<{ line: string; copied: boolean } | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(line);
      setTried({ line, copied: true });
    } catch {
      setTried({ line, copied: false });
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {children}
        <Btn kind={main ? "primary" : "secondary"} onClick={() => void copy()}>
          {tried?.line !== line ? "Copy" : tried.copied ? "Copied" : "Not copied"}
        </Btn>
      </div>
      <code className="block whitespace-pre-wrap [overflow-wrap:anywhere] rounded-[8px] border border-(--line) bg-(--bg-inset) px-3 py-2 font-mono text-[13px] text-(--text-1)" data-first-run-line>
        {line}
      </code>
    </div>
  );
}
