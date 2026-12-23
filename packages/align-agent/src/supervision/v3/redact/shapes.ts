// Secrets that no name and no prefix marks where they stand: the password in the arguments of a command or a call, a
// line of a password file or of a device's settings, and a key written as several string literals side by side. Every
// scan is linear.
import { PASSWORD, chosenWord, literal, pastLiteral } from "./beside.ts";
import { isPercentBase64Sep, keptValue, randomPart } from "./normalize.ts";
import {
  ALNUM, CHOSEN, FILE_SUFFIXES, LOWER_HEX_ONLY, RUN_CHARS, TOKEN_RULES, inTable, isBlank, isPlaceholder, isQuote, isReference,
  type RedactionKind, type Span,
} from "./patterns.ts";

// ---- Command arguments -----------------------------------------------------------------------------------------

/**
 * How a program takes a password: `user:password` after an option (`mark`: what stands between the two), the option's
 * next word, glued to the option, or as one of its plain words: `word` gives which one, from the options before it, or -1.
 */
interface CommandForm {
  readonly pair?: RegExp; readonly mark?: string; readonly next?: RegExp; readonly glued?: RegExp; readonly word?: (options: string) => number;
}
const MYSQL: CommandForm = { glued: /^-p(?=.)/ };
const NEXT_P: CommandForm = { next: /^-p$/ };
const NEXT_UPPER_P: CommandForm = { next: /^-P$/, glued: /^-P(?=.)/ };
const SAMBA: CommandForm = { pair: /^(?:-U|--user)(?:$|=)/, mark: "%" };
const COMMANDS: Readonly<Record<string, CommandForm>> = {
  curl: { pair: /^(?:-[A-Za-z]*[uU]|--user|--proxy-user)(?:$|=)/ },
  mysql: MYSQL, mysqldump: MYSQL, mysqladmin: MYSQL, mysqlimport: MYSQL, mariadb: MYSQL, "mariadb-dump": MYSQL, "mariadb-admin": MYSQL,
  sshpass: { next: /^-p$/, glued: /^-p(?=.)/ },
  "redis-cli": { next: /^-a$/ },
  cqlsh: NEXT_P, sqlcmd: NEXT_UPPER_P, bcp: NEXT_UPPER_P, osql: NEXT_UPPER_P,
  // `htpasswd -b file user password`, and with -n there is no file.
  htpasswd: { word: (options) => (options.includes("b") ? (options.includes("n") ? 1 : 2) : -1) },
  zip: NEXT_UPPER_P, unzip: NEXT_UPPER_P, ipmitool: NEXT_UPPER_P, "7z": MYSQL, "7za": MYSQL, rar: { glued: /^-h?p(?=.)/ },
  smbclient: SAMBA, smbget: SAMBA, rpcclient: SAMBA, winexe: SAMBA,
  nmcli: { next: /^password$/ }, erl: { next: /^-setcookie$/ },
  mosquitto_passwd: { word: (options) => (options.includes("b") ? 2 : -1) }, mosquitto_pub: NEXT_UPPER_P, mosquitto_sub: NEXT_UPPER_P,
  "ssh-keygen": { next: /^-N$/ }, lftp: { pair: /^-u$/, mark: "," },
  // `networksetup -setairportnetwork device network password`.
  networksetup: { word: (options) => (options.includes("setairport") ? 2 : -1) },
};
/** `docker login`, `az sql` and `useradd`: `-p`. It means something else in the other commands of docker. */
const LOGIN: CommandForm = { next: /^-p$/, glued: /^-p(?=.)/ };
/** `wandb login key`: the first plain word is the key, and a key has letters and digits. */
const FIRST_WORD: CommandForm = { word: () => 0 };
const GH_SECRET: CommandForm = { next: /^(?:-b|--body)$/, glued: /^(?:-b|--body=)(?=.)/ };
/** `rabbitmqctl add_user name password`. */
const SECOND_WORD: CommandForm = { word: () => 1 };
/** What stands between the words of a command: blanks, or the end of one string of a list and the start of the next. */
const GAP = "(?:[ \\t]{1,8}|[\"'],[ \\t]{0,4}\\[?[\"'])";
const COMMAND = new RegExp(`(?<![A-Za-z0-9_.-])(?:curl|mysql(?:dump|admin|import)?|mariadb(?:-dump|-admin)?|sshpass|redis-cli|cqlsh|sqlcmd|bcp|osql|htpasswd|mongo(?:sh|dump|restore|export|import|stat|top|files)?|ldap(?:search|add|modify|delete|passwd|whoami|compare|modrdn)|(?:wandb|cargo|vault)${GAP}login|snyk${GAP}auth|ngrok${GAP}(?:config${GAP}add-)?authtoken|(?:docker|podman|nerdctl|buildah|skopeo|oras|oc|cf|az|helm${GAP}registry)${GAP}login|az${GAP}(?:sql|mysql|postgres|mariadb|synapse|acr)|user(?:add|mod)|(?:un)?zip|7za?|rar|ipmitool|smbclient|smbget|rpcclient|winexe|nmcli|erl|networksetup|mosquitto_(?:passwd|pub|sub)|ssh-keygen|lftp|openssl${GAP}passwd|gh${GAP}secret${GAP}set|rabbitmqctl${GAP}(?:add_user|change_password))(?=[ \\t]|["'],[ \\t\\n])`, "g");
const COMMAND_HINTS = [
  "curl", "mysql", "mariadb", "sshpass", "redis-cli", "cqlsh", "sqlcmd", "bcp", "osql", "htpasswd", "mongo", "ldap", "login", "snyk", "ngrok",
  "az ", "useradd", "usermod", "zip ", "7z", "rar ", "ipmitool", "smb", "rpcclient", "winexe", "nmcli", "erl ", "networksetup", "rabbitmqctl",
  "mosquitto", "ssh-keygen", "lftp", "openssl", "gh ",
];

function commandForm(command: string): CommandForm {
  if (command.startsWith("mongo")) return NEXT_P;
  if (command.startsWith("ldap")) return { next: /^-w$/, glued: /^-w(?=.)/ };
  if (/^(?:wandb|cargo|vault|snyk|ngrok|openssl)/.test(command)) return FIRST_WORD;
  if (command.startsWith("gh")) return GH_SECRET;
  if (command.startsWith("rabbitmqctl")) return SECOND_WORD;
  return COMMANDS[command] ?? LOGIN;
}
/** `openssl -passin pass:...`, `apksigner --ks-pass pass:...`. */
const PASS_ARGUMENT = /(?<![A-Za-z0-9])--?(?:pass(?:in|out)?|(?:ks|key)-pass)[ \t=]{1,4}["']?pass:([^\s"'`]{3,256})/g;
/** How far one command is read. A command longer than this is read on from there as if it began again. */
const COMMAND_MAX = 4096;
const LIST_MAX = 512;
/** `-p3306:3306` publishes a port when `mysql` is the name of a container. */
const PORTS = /^[\d.]+(?::\d+){1,2}(?:\/(?:tcp|udp))?$/;

/** The end of the word at `at`. A quote groups what is inside it; `stop` ends every word. */
function wordEnd(text: string, at: number, stop: number): number {
  let i = at;
  while (i < stop) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 59 || c === 124 || c === 38 || c === 60 || c === 62 || c === 41 || c === 96) break;
    if (c === 92) {
      const next = text.charCodeAt(i + 1);
      if (next === 110 || next === 114 || next === 10 || next === 13) break;
      i += 2;
      continue;
    }
    if (c === 34 || c === 39) {
      // `["unzip a.zip", "wget -P dir"]`: the string that holds the command ends here.
      if (text.charCodeAt(i + 1) === 44) break;
      let close = i + 1;
      while (close < stop && text.charCodeAt(close) !== c && text.charCodeAt(close) !== 10) close++;
      // A quote with no partner on the line closes the string the whole command sits in.
      if (close >= stop || text.charCodeAt(close) !== c) break;
      i = close + 1;
      continue;
    }
    i++;
  }
  return Math.min(i, stop);
}

function pushValue(text: string, from: number, to: number, out: Span[]): void {
  let s = from;
  let e = to;
  if (e - s >= 2 && isQuote(text.charCodeAt(s)) && text.charCodeAt(e - 1) === text.charCodeAt(s)) { s++; e--; }
  const value = text.slice(s, e);
  // Compose and Make write `$$NAME` for the shell's `$NAME`.
  if (keptValue(value, PASSWORD) || PORTS.test(value) || /^\$\$[A-Z_][A-Z0-9_]*$/.test(value)) return;
  out.push({ s, e, kind: "assignment" });
}

/** `["mysqladmin", "-uroot", "-p..."]`, `spawn("mysql", ["-p..."])`: from the end of one string to the start of the next. */
const NEXT_STRING = /["'],\s{0,32}\[?\s{0,32}["']/y;

/** `curl -u name:password`, `mysql -ppassword`, `sshpass -p password`, `htpasswd -b file name password` and `wandb login key`. */
export function detectCommandPasswords(text: string, out: Span[]): void {
  let m: RegExpExecArray | null;
  if (text.includes("pass:")) {
    PASS_ARGUMENT.lastIndex = 0;
    while ((m = PASS_ARGUMENT.exec(text)) !== null) pushValue(text, m.index + m[0].length - m[1].length, m.index + m[0].length, out);
  }
  if (!COMMAND_HINTS.some((hint) => text.includes(hint))) return;
  COMMAND.lastIndex = 0;
  while ((m = COMMAND.exec(text)) !== null) {
    const form = commandForm(m[0]);
    let options = "";
    let words = 0;
    let i = m.index + m[0].length;
    const list = isQuote(text.charCodeAt(i));
    const stop = Math.min(text.length, i + (list ? LIST_MAX : COMMAND_MAX));
    let wanted: "pair" | "next" | null = null;
    while (i < stop) {
      if (list) {
        NEXT_STRING.lastIndex = i;
        if (!NEXT_STRING.test(text)) break;
        i = NEXT_STRING.lastIndex;
      }
      const c = text.charCodeAt(i);
      if (isBlank(c)) { i++; continue; }
      // A backslash at the end of a line carries the command on to the next one.
      if (c === 92 && (text.charCodeAt(i + 1) === 10 || (text.charCodeAt(i + 1) === 13 && text.charCodeAt(i + 2) === 10))) {
        i += text.charCodeAt(i + 1) === 10 ? 2 : 3;
        // The mark of a diff at the start of that line is not a word of the command.
        if ((text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45) && isBlank(text.charCodeAt(i + 1))) i++;
        continue;
      }
      const end = list ? i + /^[^"'\n]*/.exec(text.slice(i, Math.min(stop, i + 256)))![0].length : wordEnd(text, i, stop);
      if (end === i) break;
      const word = text.slice(i, end);
      // An option after `-p` says that the command asks for the password, and an open bracket that a sentence goes on.
      if (wanted === "next" && !/^(?:--?[A-Za-z]|\()/.test(word)) { pushValue(text, i, end, out); wanted = null; }
      else if (form.word) {
        if (word.startsWith("-")) options += word;
        else if (words++ === form.word(options)) {
          if (form !== FIRST_WORD || CHOSEN.test(word)) pushValue(text, i, end, out);
          i = end;
          break;
        }
      } else {
        if (wanted === "next") wanted = null;
        let from = i;
        let option: RegExpExecArray | null = null;
        if (wanted === null && form.pair && (option = form.pair.exec(word)) !== null) {
          if (option[0].endsWith("=")) { from = i + option[0].length; wanted = "pair"; }
          else { wanted = "pair"; i = end; continue; }
        }
        if (wanted === "pair") {
          wanted = null;
          const colon = from + text.slice(from, end).indexOf(form.mark ?? ":");
          if (colon >= from) {
            // `-u "name:password"`: the quotes hold both.
            const quoted = isQuote(text.charCodeAt(from)) && text.charCodeAt(end - 1) === text.charCodeAt(from) && end - from > 2;
            pushValue(text, colon + 1, quoted ? end - 1 : end, out);
          }
        } else if (form.next?.test(word)) wanted = "next";
        else if (form.glued && (option = form.glued.exec(word)) !== null) pushValue(text, i + option[0].length, end, out);
      }
      i = end;
    }
    // The strings after `"zip",` may be other commands and no arguments of it, so a list is read again from there.
    if (!list) COMMAND.lastIndex = Math.max(COMMAND.lastIndex, i);
  }
}

// ---- Arguments of a call ---------------------------------------------------------------------------------------

/**
 * Calls that take a password or a key as a plain argument. The group that matches says which one: the first, the second,
 * the third or the fourth.
 */
const CALLS = new RegExp("(?<![A-Za-z0-9_$])(?:" + [
  "hmac\\.new|HMAC(?:256|384|512)|hmacShaKeyFor|SecretKeySpec|cookieParser|bcrypt\\.(?:hash|compare)(?:Sync|pw)?|scrypt(?:Sync)?|pbkdf2(?:Sync)?|" +
    "make_password|generate_password_hash|password_hash|password_verify|hashPassword|hash_password|Hash::make",
  "jwt\\.(?:sign|verify|encode|decode)|createHmac|createCipher(?:iv)?|createDecipher(?:iv)?|AES\\.(?:en|de)crypt|HMAC\\.(?:hex)?digest|pbkdf2_hmac|" +
    "(?:cx_Oracle|oracledb)\\.connect|oci_p?connect|CreateAsync|AddPasswordAsync|wp_create_user",
  "mysqli(?:_connect)?|(?:my|ms)sql_p?connect|odbc_p?connect|(?:pymysql|MySQLdb)\\.connect|PDO|DBI->connect|DriverManager\\.getConnection|Sequelize|" +
    "FTP(?:_TLS)?|ftp_login|imap_open|ldap_bind|ssh2_auth_password|PlainAuth|hash_hmac|openssl_(?:en|de)crypt|create_(?:super)?user",
  "mysqli?_real_connect",
].map((group) => `(${group})`).join("|") + ")\\s?\\(", "g");
/** Calls of a database or a server: what stands in the place of the password is one, however weak. */
const SIGNS_IN = /connect|PDO|Sequelize|FTP|login|open$|bind|ssh|Auth|^mysqli$/i;
const CALL_MAX = 512;

/** Where argument `n` of the call whose bracket opens right before `from` starts, or -1. */
function argumentAt(text: string, from: number, n: number): number {
  const cap = Math.min(text.length, from + CALL_MAX);
  let i = from;
  let depth = 0;
  for (let left = n; left > 0; i++) {
    if (i >= cap) return -1;
    const c = text.charCodeAt(i);
    if (isQuote(c)) {
      const end = pastLiteral(text, i);
      if (end === -1) return -1;
      i = end - 1;
    } else if (c === 40 || c === 91 || c === 123) depth++;
    else if (c === 41 || c === 93 || c === 125) { if (--depth < 0) return -1; } else if (c === 44 && depth === 0) left--;
  }
  while (i < cap && text.charCodeAt(i) <= 32) i++;
  return i;
}

/** `mysqli_connect("db", "app", "...")`, `new PDO($dsn, "app", "...")`, `jwt.sign(payload, "...")`, `createHmac("sha256", "...")`. */
export function detectCallArguments(text: string, out: Span[]): void {
  CALLS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CALLS.exec(text)) !== null) {
    const n = m.slice(1).findIndex((group) => group !== undefined);
    const at = argumentAt(text, CALLS.lastIndex, n);
    const span = at === -1 ? null : literal(text, at, PASSWORD, true);
    if (span === null) continue;
    const value = text.slice(span.s, span.e);
    // A key of 40 or 64 hex characters is found by the test for random strings.
    if (SIGNS_IN.test(m[n + 1]) || (chosenWord(value, PASSWORD) && !isDigest(value))) out.push(span);
  }
  // Go's address of a MySQL server: `app:...@tcp(db:3306)/app`.
  for (const { index } of text.matchAll(/@(?:tcp6?|unix)\(/g)) {
    let s = index;
    while (s > 0 && s > index - 200 && text.charCodeAt(s - 1) > 32 && !isQuote(text.charCodeAt(s - 1))) s--;
    const colon = s + text.slice(s, index).indexOf(":");
    if (colon > s && !keptValue(text.slice(colon + 1, index), PASSWORD)) out.push({ s: colon + 1, e: index, kind: "connection_string" });
  }
}

// ---- Lines of settings and scripts -----------------------------------------------------------------------------

/** Each ends in the password, its last group. */
const LINES: readonly RegExp[] = [
  // Cisco and HAProxy: `username admin password 0 ...`, `enable secret ...`, `snmp-server community ...`, `user admin insecure-password ...`.
  /(?:^|\n)[+-]?[ \t]{0,8}(?:username[ \t]{1,4}\S{1,64}[ \t]{1,4}(?:privilege[ \t]{1,4}\d{1,2}[ \t]{1,4})?(?:password|secret)|enable[ \t]{1,4}(?:password|secret)|snmp-server[ \t]{1,4}community|user[ \t]{1,4}\S{1,64}[ \t]{1,4}(?:insecure-)?password)[ \t]{1,4}(?:\d[ \t]{1,4})?([^\s"'`]{3,128})/g,
  // Postfix: `[smtp.example.com]:587 name:...`.
  /(?:^|\n)[+-]?\[?[A-Za-z0-9.-]{1,253}\]?:(?:25|465|587|2525)[ \t]{1,8}[^\s:]{1,128}:([^\s"'`]{3,128})(?=[ \t]{0,8}\r?(?:\n|$))/g,
  // `net use Z: \\host\share /user:name ...`, `net user name ... /add` and `/password:...`.
  /\bnet[ \t]{1,4}(?:use[ \t][^\n]{0,200}?\/user:|user[ \t]{1,4}(?=\S{1,64}[ \t]{1,4}\S{3,128}[ \t]{1,4}\/add))\S{1,64}[ \t]{1,4}([^\s\/"'`]{3,128})/gi,
  /[ \t]\/pass(?:word|wd)?:([^\s\/"'`]{3,128})/gi,
  // expect and pexpect: `expect "assword:"` and then `send "...\r"`.
  /assword[^\n]{0,24}\r?\n[+-]?[^\n]{0,24}\bsend(?:line)?\b[ \t(]{1,4}(?:--[ \t])?["']([^"'\\\n]{3,128})(?=\\[rn]["']|["'])/g,
];
/** `chpasswd <<EOF` and cloud-init's `chpasswd: list: |`: then a line for each user, `name:password`. */
const USER_LINES = /\bchpasswd(?:[ \t][^\n<]{0,40}|)(?:<<[^\n]{1,40}|:\s{1,16}(?:expire:[^\n]{0,16}\s{1,16})?list:[ \t]{0,4}\|[-+]?[ \t]{0,4})\r?\n/g;
const USER_LINE = /[+-]?[ \t]{0,24}[^\s:]{1,64}:([^\s"'`]{3,128})[ \t]{0,4}\r?(?:\n|$)/y;

export function detectSettingLines(text: string, out: Span[]): void {
  let m: RegExpExecArray | null;
  const take = (value: string, end: number): void => {
    if (!keptValue(value, PASSWORD) && chosenWord(value, PASSWORD)) out.push({ s: end - value.length, e: end, kind: "assignment" });
  };
  for (const re of LINES) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) take(m[1], m.index + m[0].length);
  }
  USER_LINES.lastIndex = 0;
  while (USER_LINES.exec(text) !== null) {
    USER_LINE.lastIndex = USER_LINES.lastIndex;
    while ((m = USER_LINE.exec(text)) !== null) take(m[1], m.index + m[0].indexOf(":") + 1 + m[1].length);
  }
}

// ---- PostgreSQL password file ----------------------------------------------------------------------------------

const PGPASS = /:(\d{3,5}|\*):([^:\s"'`\\]{1,64}):([^:\s"'`\\]{1,64}):([^\s"'`]{3,256})(?=$|[\s"'`])/g;
const HOST = /^(?:\*|localhost|[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+|[A-Za-z][A-Za-z0-9-]{0,62})$/;

/** `host:port:database:user:password`, one word that stands alone. */
export function detectPgpass(text: string, out: Span[]): void {
  PGPASS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PGPASS.exec(text)) !== null) {
    let s = m.index;
    const floor = Math.max(0, s - 254);
    while (s > floor && (inTable(ALNUM, text.charCodeAt(s - 1)) || text.charCodeAt(s - 1) === 46 || text.charCodeAt(s - 1) === 45 ||
      text.charCodeAt(s - 1) === 42)) s--;
    const before = s === 0 ? 10 : text.charCodeAt(s - 1);
    if (before > 32 && before !== 43 && !isQuote(before)) continue;
    // A removed line of a diff starts with `-`, which is no part of a host.
    const host = text.slice(s, m.index).replace(/^-/, "");
    if (!HOST.test(host)) continue;
    const dotted = host.includes(".");
    // `cli.ts:120:...` is a place in a file, and `arn:*:...` is a pattern of names.
    if (dotted && FILE_SUFFIXES.has(host.slice(host.lastIndexOf(".") + 1).toLowerCase())) continue;
    if (m[1] === "*" && !dotted && host !== "*" && host !== "localhost") continue;
    if (/^[0-9a-f]{1,4}$/i.test(host) && /^[0-9a-f:]+$/i.test(m[0])) continue; // An IPv6 address.
    const value = m[4];
    if (value === "*" || value.includes("::") || keptValue(value, PASSWORD)) continue;
    const e = m.index + m[0].length;
    out.push({ s: e - value.length, e, kind: "assignment" });
    PGPASS.lastIndex = e;
  }
}

// ---- Adjacent string literals ----------------------------------------------------------------------------------

/** What joins two literals: `+`, `.`, `..`, `&`, a line continuation or only blanks, with diff marks at line starts. */
const JOIN = /^[ \t]*(?:\+|\.\.?|&|\\)?(?:[ \t]|\\?\r?\n(?:[+-](?![+-]))?)*(?:\+|\.\.?|&)?[ \t]*$/;
const JOIN_MAX = 160;
const FRAGMENTS_MAX = 64;

interface Piece { readonly s: number; readonly e: number }

/**
 * The literal that follows the one whose closing quote is at `quoteAt`, when nothing but a join sits between them:
 * where its text starts and where its closing quote is. Null when there is none.
 */
export function nextLiteral(text: string, quoteAt: number): Piece | null {
  if (!isQuote(text.charCodeAt(quoteAt))) return null;
  const cap = Math.min(text.length, quoteAt + 1 + JOIN_MAX);
  let open = quoteAt + 1;
  while (open < cap && !isQuote(text.charCodeAt(open))) {
    const c = text.charCodeAt(open);
    if (c > 32 && c !== 43 && c !== 45 && c !== 46 && c !== 38 && c !== 92) return null;
    open++;
  }
  if (open >= cap || open === quoteAt + 1) return null;
  const escaped = text.charCodeAt(open - 1) === 92 && text.charCodeAt(quoteAt - 1) === 92;
  const gap = text.slice(quoteAt + 1, escaped ? open - 1 : open);
  if (!JOIN.test(gap)) return null;
  const quote = text.charCodeAt(open);
  // Two backtick strings with only blanks between them are inline code in Markdown, not one literal.
  if (quote === 96 && !/[+.&]/.test(gap)) return null;
  const end = Math.min(text.length, open + 1 + COMMAND_MAX);
  for (let i = open + 1; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) return null;
    if (c === quote) return { s: open + 1, e: escaped && text.charCodeAt(i - 1) === 92 ? i - 1 : i };
    if (c === 92 && !(escaped && text.charCodeAt(i + 1) === quote)) i++;
  }
  return null;
}

const isRun = (text: string, i: number): boolean => inTable(RUN_CHARS, text.charCodeAt(i)) || text.charCodeAt(i) === 46;
/** A whole commit id or SHA-256 digest is a value of its own, whatever stands beside it. */
const isDigest = (piece: string): boolean => (piece.length === 40 || piece.length === 64) && LOWER_HEX_ONLY.test(piece);

/**
 * `"sk_live_ab" + "cdef"`: neither literal shows the key, and the two together are one. Literals side by side are read
 * as one text, and what a provider pattern or the random test takes across a seam is taken from each of them.
 */
export function detectSplitLiterals(text: string, out: Span[]): void {
  const n = text.length;
  for (let i = 1; i < n; i++) {
    if (!isQuote(text.charCodeAt(i))) continue;
    const firstEnd = text.charCodeAt(i - 1) === 92 ? i - 1 : i;
    if (firstEnd === 0 || !isRun(text, firstEnd - 1)) continue;
    let next = nextLiteral(text, i);
    if (next === null) continue;
    let s = firstEnd;
    const floor = Math.max(0, firstEnd - 1024);
    while (s > floor && isRun(text, s - 1)) s--;
    const pieces: Piece[] = [{ s, e: firstEnd }];
    let quoteAt = i;
    while (next !== null && pieces.length < FRAGMENTS_MAX) {
      let e = next.s;
      while (e < next.e && isRun(text, e)) e++;
      if (e > next.s) pieces.push({ s: next.s, e });
      quoteAt = text.charCodeAt(next.e) === 92 ? next.e + 1 : next.e;
      // Only a literal that is one run to its end goes on into the one after it.
      if (e < next.e || next.e === next.s) break;
      next = nextLiteral(text, quoteAt);
    }
    if (pieces.length > 1) joined(text, pieces, out);
    // The last literal read may itself be joined to the ones after it. It is read again only when the chain ended early.
    i = Math.max(i, pieces.length >= FRAGMENTS_MAX ? quoteAt - 1 : quoteAt);
  }
}

function joined(text: string, pieces: readonly Piece[], out: Span[]): void {
  const parts = pieces.map((p) => text.slice(p.s, p.e));
  if (parts.some(isDigest)) return;
  const whole = parts.join("");
  if (whole.length < 16) return;
  const seams: number[] = [];
  let at = 0;
  for (const part of parts) { seams.push(at); at += part.length; }
  const take = (from: number, to: number, kind: RedactionKind): void => {
    if (!seams.some((seam) => seam > from && seam < to)) return;
    for (let k = 0; k < pieces.length; k++) {
      const s = Math.max(from, seams[k]);
      const e = Math.min(to, seams[k] + parts[k].length);
      if (e > s) out.push({ s: pieces[k].s + s - seams[k], e: pieces[k].s + e - seams[k], kind });
    }
  };
  for (const rule of TOKEN_RULES) {
    if (rule.tail || !rule.hints.some((hint) => whole.includes(hint))) continue;
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(whole)) !== null) {
      if (rule.accept && !rule.accept(m[0])) continue;
      take(m.index, m.index + m[0].length, rule.kind);
    }
  }
  // A piece that is random by itself is taken by the scan of the plain text. A word beside it is not part of it.
  if (parts.some((part) => randomPart(part) !== null)) return;
  // The random test reads runs without dots, as the scan of the plain text does.
  for (let from = 0; from < whole.length;) {
    let to = from;
    while (to < whole.length && (inTable(RUN_CHARS, whole.charCodeAt(to)) || isPercentBase64Sep(whole, to))) to++;
    if (to > from) for (const [a, b] of randomPart(whole.slice(from, to)) ?? []) take(from + a, from + b, "high_entropy");
    from = to + 1;
  }
}

/** The literals after a redacted one that continue its value: `password = "abc" + "def"`. */
export function continuedValue(text: string, quoteAt: number, kind: RedactionKind, out: Span[]): number {
  let end = quoteAt;
  for (let k = 0; k < FRAGMENTS_MAX; k++) {
    const next = nextLiteral(text, end);
    if (next === null) break;
    const value = text.slice(next.s, next.e);
    if (value.trim().length > 0 && !isReference(value) && !isPlaceholder(value)) out.push({ s: next.s, e: next.e, kind });
    end = text.charCodeAt(next.e) === 92 ? next.e + 1 : next.e;
  }
  return end;
}
