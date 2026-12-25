// Where a new person is on the way from sign-in to a running agent: a workspace (/app), its first goal and one coding
// agent (both on the Goals tab at ?first=1). At 4 all three are done. It only says where they are: every step is also reachable from Home.
const STEPS = ["Workspace", "First goal", "Coding agent"] as const;

export function FirstSteps({ at }: { at: 1 | 2 | 3 | 4 }) {
  return (
    <ol aria-label="Setup steps" className="mb-4 flex flex-wrap gap-x-5 gap-y-1.5 text-[14px]" data-first-steps={at}>
      {STEPS.map((name, i) => {
        const n = i + 1;
        const now = n === at;
        return (
          <li key={name} aria-current={now ? "step" : undefined} className={`inline-flex items-center gap-2 ${now ? "font-semibold text-(--text-1)" : "text-(--text-2)"}`}>
            <span aria-hidden="true" className={`inline-flex h-6 w-6 items-center justify-center rounded-full border text-[13px] ${now ? "border-(--accent-text) text-(--accent-text)" : "border-(--line-strong)"}`}>
              {n < at ? "✓" : n}
            </span>
            {name}
            {n < at && <span className="sr-only">, done</span>}
          </li>
        );
      })}
    </ol>
  );
}
