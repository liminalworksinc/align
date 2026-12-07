// Which words of a prompt a file holds, found in the file's bytes. A request ranks every text file of the repository
// this way before its first window, so it reads each byte once and builds no string for a run of letters.
//
// A prompt word is lower-case ASCII letters, three or more. It is in a file when the file has it as a whole run of
// ASCII letters, in any case, or as one part of a run written in mixed case: `loadConfig` holds `load` and `config`,
// `HTTPServer` holds `http` and `server`. A byte that is not an ASCII letter ends a run, so text that is not ASCII
// never joins two runs and never matches.

export interface WordMatcher {
  readonly words: ReadonlySet<string>;
  readonly longest: number;
  /** 1 at each length some word has. */
  readonly lengths: Uint8Array;
  /** 1 at the low 16 bits of each word's hash, so most runs are dismissed without a lookup. */
  readonly filter: Uint8Array;
  readonly byHash: ReadonlyMap<number, readonly string[]>;
}

const HASH_START = 0x811c9dc5;
const HASH_STEP = 0x01000193;
const LOWER_A = 97;
const LOWER_Z = 122;
/** Sets the bit that separates `A` from `a`. Only ASCII letters land between `a` and `z` under it. */
const FOLD = 0x20;

/** Prepare a set of lower-case words for `wordsInBytes`. A word with anything but `a` to `z` in it never matches. */
export function wordMatcher(words: ReadonlySet<string>): WordMatcher {
  let longest = 0;
  for (const word of words) if (word.length > longest) longest = word.length;
  const lengths = new Uint8Array(longest + 1);
  const filter = new Uint8Array(65536);
  const byHash = new Map<number, string[]>();
  for (const word of words) {
    let hash = HASH_START;
    for (let at = 0; at < word.length; at++) hash = Math.imul(hash ^ word.charCodeAt(at), HASH_STEP);
    hash >>>= 0;
    lengths[word.length] = 1;
    filter[hash & 0xffff] = 1;
    const sameHash = byHash.get(hash);
    if (sameHash) sameHash.push(word);
    else byHash.set(hash, [word]);
  }
  return { words, longest, lengths, filter, byHash };
}

/** Add to `found` each word that is exactly the letters from `from` to `to`, lower-cased. */
function note(matcher: WordMatcher, bytes: Uint8Array, from: number, to: number, hash: number, found: Set<string>): void {
  const sameHash = matcher.byHash.get(hash);
  if (!sameHash) return;
  const length = to - from;
  next: for (const word of sameHash) {
    if (word.length !== length) continue;
    for (let at = 0; at < length; at++) if ((bytes[from + at] | FOLD) !== word.charCodeAt(at)) continue next;
    found.add(word);
  }
}

/** The words of the matcher that the bytes hold. Stops reading once every word is found. */
export function wordsInBytes(matcher: WordMatcher, bytes: Uint8Array): Set<string> {
  const found = new Set<string>();
  const wanted = matcher.words.size;
  if (wanted === 0) return found;
  const { longest, lengths, filter } = matcher;
  const end = bytes.length;
  let at = 0;
  while (at < end) {
    let folded = bytes[at] | FOLD;
    if (folded < LOWER_A || folded > LOWER_Z) { at++; continue; }
    // One run of letters. Inside a run a byte is either `a` to `z` or `A` to `Z`.
    const start = at;
    let hash = HASH_START;
    let upper = false;
    let lower = false;
    do {
      if (bytes[at] >= LOWER_A) lower = true;
      else upper = true;
      hash = Math.imul(hash ^ folded, HASH_STEP);
      at++;
      if (at >= end) break;
      folded = bytes[at] | FOLD;
    } while (folded >= LOWER_A && folded <= LOWER_Z);
    const length = at - start;
    if (length < 3) continue;
    if (length <= longest && lengths[length] === 1 && filter[hash & 0xffff] === 1) note(matcher, bytes, start, at, hash >>> 0, found);
    if (upper && lower) {
      // The parts of a mixed-case run: lower-case letters with at most one capital before them, or capitals up to
      // the one that starts the next such part.
      let from = start;
      while (from < at) {
        let to = from + 1;
        if (bytes[from] >= LOWER_A) {
          while (to < at && bytes[to] >= LOWER_A) to++;
        } else {
          while (to < at && bytes[to] < LOWER_A) to++;
          if (to < at) {
            if (to - from === 1) {
              to++;
              while (to < at && bytes[to] >= LOWER_A) to++;
            } else to--;
          }
        }
        const partLength = to - from;
        if (partLength >= 3 && partLength <= longest && lengths[partLength] === 1) {
          let partHash = HASH_START;
          for (let i = from; i < to; i++) partHash = Math.imul(partHash ^ (bytes[i] | FOLD), HASH_STEP);
          if (filter[partHash & 0xffff] === 1) note(matcher, bytes, from, to, partHash >>> 0, found);
        }
        from = to;
      }
    }
    if (found.size === wanted) break;
  }
  return found;
}
