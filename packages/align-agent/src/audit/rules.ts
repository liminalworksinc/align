// The person's own words, ready for the word patterns of `align audit`.

/** Every pattern is written with straight quotes; phones, macOS and dictation type curly ones. */
export const straightQuotes = (text: string): string => text.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"');

/** The person's own words, ready for the patterns: straight quotes, and no pasted blocks, also when the closing tag
 *  carries an id (`</pasted_content id="…">`) or is missing. */
export function stripPasteBlocks(text: string): string {
  return straightQuotes(text).replace(/<pasted_content\b[^>]*>(?:[\s\S]*?<\/pasted_content\b[^>]*>|[\s\S]*$)/gi, " ").trim();
}
