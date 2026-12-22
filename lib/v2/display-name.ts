import { cleanName, oneLine } from "./validate";

// A person's display name is one line of at most 80 characters (PATCH /api/v2/me). It is repeated on every goal they own
// and reaches their teammates' agents, so a name that did not come through that route (a sign-in provider's, or one
// stored before this rule) is cleaned and cut to the same shape instead of refused.

export const NAME_MAX = 80;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function shaped(v: string): string | null {
  let name = "";
  let n = 0;
  // A name is read only as far as it can matter: 80 characters of at most 16 code points.
  for (const { segment } of graphemes.segment(cleanName(v.slice(0, NAME_MAX * 32)).trim())) {
    if (++n > NAME_MAX) break;
    name += segment;
  }
  try {
    return oneLine({ name }, "name", NAME_MAX);
  } catch {
    return null; // nothing a person can read, or characters no name may be built of
  }
}

/** `name` as Align stores it, else the start of the email address, else "Align member". */
export function displayName(name: string | null | undefined, email = ""): string {
  return (name ? shaped(name) : null) ?? shaped(email.split("@")[0]) ?? "Align member";
}
