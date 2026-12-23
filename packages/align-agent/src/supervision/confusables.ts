// Look-alike letters, folded to the Latin letter a reader takes them for, so text an agent wrote cannot pass Align's
// checks for its own header and tag words (engine/handoff.ts defuseHeaders, untrusted.ts neutralizeEnvelopeTags) by
// spelling a word with a Cyrillic, Greek, Armenian, Lisu, Cherokee or other look-alike: "[Align supervisor" whose A is the Cyrillic
// U+0410, or a closing "untrusted-text" tag whose e is the Cyrillic U+0435. Unicode normalization folds fullwidth and
// mathematical letters; it leaves these alone.
//
// The fold is for comparing only: callers keep the text as it was and change only what a match points at.

/**
 * Cherokee capitals that read as Latin letters (F1-75). Each has a small form (U+AB70-ABBF for U+13A0-13EF, U+13F8-13FD
 * for U+13F0-13F5) shaped like it; LOOK_ALIKES holds both.
 */
const CHEROKEE: Record<string, string> = {
  "\u13aa": "a", "\u13f4": "b", "\u13df": "c", "\u13a0": "d", "\u13ac": "e", "\u13c0": "g", "\u13f3": "g", "\u13bb": "h", "\u13c6": "i",
  "\u13a5": "i", "\u13ab": "j", "\u13e6": "k", "\u13de": "l", "\u13b7": "m", "\u13c1": "p", "\u13e2": "p", "\u13a1": "r", "\u13d2": "r",
  "\u13da": "s", "\u13a2": "t", "\u13d9": "v", "\u13b3": "w", "\u13d4": "w", "\u13a9": "y", "\u13c3": "z",
};
/** The small form of a Cherokee capital. */
const cherokeeSmall = (c: string): string => {
  const cp = c.codePointAt(0) as number;
  return String.fromCodePoint(cp >= 0x13f0 ? cp + 8 : cp + 0x97d0);
};

/** Each look-alike and the lower-case Latin letter it reads as. */
const LOOK_ALIKES: Record<string, string> = {
  // Cyrillic capitals
  "\u0410": "a", "\u0412": "b", "\u0415": "e", "\u0401": "e", "\u0405": "s", "\u0406": "i", "\u0407": "i", "\u0408": "j", "\u041a": "k",
  "\u041c": "m", "\u041d": "h", "\u041e": "o", "\u0420": "p", "\u0421": "c", "\u0422": "t", "\u0423": "y", "\u0425": "x", "\u04c0": "l",
  "\u0500": "d", "\u051a": "q", "\u051c": "w",
  // Cyrillic small letters
  "\u0430": "a", "\u0435": "e", "\u0451": "e", "\u0455": "s", "\u0456": "i", "\u0457": "i", "\u0458": "j", "\u043a": "k", "\u043c": "m",
  "\u043d": "h", "\u043e": "o", "\u043f": "n", "\u0440": "p", "\u0441": "c", "\u0442": "t", "\u0443": "y", "\u0445": "x", "\u04cf": "l",
  "\u0501": "d", "\u051b": "q", "\u051d": "w",
  // Cyrillic straight u (capital and small) and shha, from the engine/text-checks.ts term fold
  "\u04ae": "y", "\u04af": "y", "\u04bb": "h",
  // Greek
  "\u0391": "a", "\u0392": "b", "\u0395": "e", "\u0396": "z", "\u0397": "h", "\u0399": "i", "\u039a": "k", "\u039c": "m", "\u039d": "n",
  "\u039f": "o", "\u03a1": "p", "\u03a4": "t", "\u03a5": "y", "\u03a7": "x", "\u03b1": "a", "\u03b9": "i", "\u03ba": "k", "\u03bd": "v",
  "\u03bf": "o", "\u03c1": "p", "\u03c4": "t", "\u03c5": "u", "\u03c7": "x",
  // Greek small eta, read as n (R3-65)
  "\u03b7": "n",
  // Armenian
  "\u0578": "n", "\u057d": "u", "\u0585": "o", "\u0581": "g",
  // Latin letters from other alphabets: script g, dotless i
  "\u0261": "g", "\u0131": "i",
  // Latin small capitals, every letter that has one (IPA Extensions, Phonetic Extensions, Latin Extended-D; R3-65): a
  // word spelled all in small capitals (a closing envelope tag, an Align header) reads as the word
  "\u1d00": "a", "\u0299": "b", "\u1d04": "c", "\u1d05": "d", "\u1d07": "e", "\ua730": "f", "\u0262": "g", "\u029c": "h", "\u026a": "i",
  "\u1d0a": "j", "\u1d0b": "k", "\u029f": "l", "\u1d0d": "m", "\u0274": "n", "\u1d0f": "o", "\u1d18": "p", "\ua7af": "q", "\u0280": "r",
  "\ua731": "s", "\u1d1b": "t", "\u1d1c": "u", "\u1d20": "v", "\u1d21": "w", "\u028f": "y", "\u1d22": "z",
  // Latin alpha and iota (F1-75)
  "\u0251": "a", "\u0269": "i",
  // Lisu letters that read as Latin capitals (F1-75)
  "\ua4ee": "a", "\ua4d0": "b", "\ua4da": "c", "\ua4d3": "d", "\ua4f0": "e", "\ua4dd": "f", "\ua4d6": "g", "\ua4e7": "h", "\ua4f2": "i",
  "\ua4d9": "j", "\ua4d7": "k", "\ua4e1": "l", "\ua4df": "m", "\ua4e0": "n", "\ua4f3": "o", "\ua4d1": "p", "\ua4e3": "r", "\ua4e2": "s",
  "\ua4d4": "t", "\ua4f4": "u", "\ua4e6": "v", "\ua4ea": "w", "\ua4eb": "x", "\ua4ec": "y", "\ua4dc": "z",
  // Cherokee, capitals and small forms (F1-75)
  ...CHEROKEE,
  ...Object.fromEntries(Object.entries(CHEROKEE).map(([c, l]) => [cherokeeSmall(c), l])),
};

/**
 * One character after NFKD: its look-alike letter (checked before lower-casing, which turns a Greek capital Eta, read
 * as H, into a small eta, read as n), else its lower case.
 */
const foldChar = (c: string): string => LOOK_ALIKES[c] ?? LOOK_ALIKES[c.toLowerCase()] ?? c.toLowerCase();
const MARK = /\p{M}/u;

/**
 * The text as a reader would spell it, for comparing: each code point decomposed with NFKD (fullwidth and mathematical
 * letters become plain ones, accented letters their base letter and a mark), marks dropped, and each character left
 * mapped through LOOK_ALIKES or lower-cased. `at[j]` is the index in `text` of the code point folded[j] came from, so a
 * match in the folded text points back at the original.
 */
export function foldLookAlikes(text: string): { folded: string; at: number[] } {
  let folded = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const n = ch.length;
    // ASCII only needs lower-casing: the common case costs no normalize call.
    const out = cp < 0x80 ? ch.toLowerCase() : Array.from(ch.normalize("NFKD")).filter((c) => !MARK.test(c)).map(foldChar).join("");
    for (let k = 0; k < out.length; k++) at.push(i);
    folded += out;
    i += n;
  }
  return { folded, at };
}

/** foldLookAlikes without the index map. */
export function lookAlikeFold(text: string): string {
  return foldLookAlikes(text).folded;
}
