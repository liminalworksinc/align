// Whether code written in a command line (`python -c`, `node -e`, a heredoc) plainly only reads: every import, call and
// name in it is on a short list of ones that read or compute. Anything else, a name Align does not know included, is
// "not plain". The code is never run. The two strict modes use this (strict-writes.ts).
import fs from "node:fs";
import path from "node:path";
import { UNKNOWN, type InlineCode } from "./shell-actions.ts";

const words = (...lists: string[]): ReadonlySet<string> => new Set(lists.join(" ").split(/\s+/).filter(Boolean));

/** Longer code is not read as plain. */
const MAX_CODE = 100_000;
/** Pieces of code found inside strings (`${x}`, `f"{x}"`), all together. */
const MAX_PIECES = 500;
/** Source files read because the code imports them, all together. */
const MAX_IMPORTED = 20;

// ---- Text without its strings ----------------------------------------------------------------------------------------

interface Clean {
  /** The code with each comment left out and each string written as `"<its number>"`. */
  code: string;
  strings: string[];
  /** Code inside strings. */
  inner: string[];
  /** False when a string or comment does not end, or runs a command. */
  whole: boolean;
}

/** Where the bracket that opens at `at` closes, quotes read, or -1. */
function closing(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
    else if (c === "\\") i++;
  }
  return -1;
}

/** A slash here starts a regular expression, not a division. */
const REGEX_AFTER = /(?:^|[=(,[{;:!&|?+\-*%~^<>]|\b(?:return|typeof|case|in|of|and|or|not|if|unless|when|split|grep|while|print|puts))\s*$/;

function clean(code: string, lang: "python" | "node" | "perl" | "ruby"): Clean {
  const strings: string[] = [];
  const inner: string[] = [];
  const out: string[] = [];
  let whole = true;
  let tail = "";
  const put = (s: string) => {
    out.push(s);
    tail = (tail + s).slice(-20);
  };
  for (let i = 0; whole && i < code.length; i++) {
    const c = code[i];
    const before = code[i - 1] ?? "";
    if (c === "#" && lang !== "node" && !(lang === "perl" && before === "$")) {
      const end = code.indexOf("\n", i);
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    if (c === "/" && lang === "node" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const end = code[i + 1] === "/" ? code.indexOf("\n", i) : code.indexOf("*/", i + 2);
      if (end < 0) {
        if (code[i + 1] === "*") whole = false;
        break;
      }
      i = code[i + 1] === "/" ? end - 1 : end + 1;
      put(" ");
      continue;
    }
    let close = "";
    let from = i + 1;
    let fills = false; // code in the string runs
    let regex = false;
    if (c === "'" || c === '"') {
      close = c;
      if (lang === "python") {
        const prefix = /(?:^|[^\w])([A-Za-z]{1,2})$/.exec(code.slice(Math.max(0, i - 3), i))?.[1] ?? "";
        fills = /[fFtT]/.test(prefix);
        if (code.startsWith(c.repeat(3), i)) {
          close = c.repeat(3);
          from = i + 3;
        }
      } else fills = c === '"' && lang !== "node";
    } else if (c === "`") {
      if (lang !== "node") {
        whole = false; // runs a command
        break;
      }
      close = c;
      fills = true;
    } else if (c === "/" && lang !== "python" && REGEX_AFTER.test(tail)) {
      close = "/";
      regex = true;
      fills = lang !== "node";
    } else if (lang === "perl" && /[smyq]|t/.test(c) && !/[\w$@%&>{-]/.test(before)) {
      // s/a/b/, m/a/, tr/a/b/, y/a/b/, q(a), qq(a), qw(a)
      const m = /^(s|m|y|tr|q[qwr]?)([\/#|!,{(\[])/.exec(code.slice(i, i + 4));
      if (m) {
        const open = m[2];
        const end = ({ "{": "}", "(": ")", "[": "]" } as Record<string, string>)[open] ?? open;
        let at = i + m[0].length;
        const parts: string[] = [];
        for (let n = m[1] === "s" || m[1] === "y" || m[1] === "tr" ? 2 : 1; n > 0; n--) {
          let part = "";
          while (at < code.length && code[at] !== end) part += code[at] === "\\" ? code[at++] + (code[at++] ?? "") : code[at++];
          if (at >= code.length) whole = false;
          at++;
          parts.push(part);
          if (n === 2 && end !== open) {
            while (/\s/.test(code[at] ?? "")) at++;
            at++;
          }
        }
        const flags = /^\w*/.exec(code.slice(at, at + 20))![0];
        if (m[1] === "s" && flags.includes("e")) inner.push(parts[1]);
        if (/\(\?\??\{/.test(parts[0]) || parts.some((p) => /@\{|\$\{\s*[^\w\s]/.test(p) && m[1] !== "q")) whole = false;
        put(`"${strings.push(parts[0]) - 1}"`);
        i = at + flags.length - 1;
        continue;
      }
    } else if (lang === "ruby" && c === "%" && /^%[qQwWixr]?[\[({|]/.test(code.slice(i, i + 3)) && REGEX_AFTER.test(tail)) {
      whole = false; // a string in another quoting style: not read
      break;
    }
    if (!close) {
      put(c);
      continue;
    }
    const value: string[] = [];
    let set = false; // inside [...] of a regular expression
    let ended = false;
    let j = from;
    for (; j < code.length; j++) {
      const d = code[j];
      if (d === "\\") {
        value.push(d, code[++j] ?? "");
        continue;
      }
      if (regex && d === "[") set = true;
      else if (regex && d === "]") set = false;
      if (!set && code.startsWith(close, j)) {
        ended = true;
        break;
      }
      if (d === "\n" && close.length === 1 && close !== "`" && lang !== "perl" && lang !== "ruby") break;
      const opens = fills && (lang === "python" ? d === "{" : lang === "node" ? d === "$" && code[j + 1] === "{" : lang === "ruby" ? d === "#" && code[j + 1] === "{" : false);
      if (opens) {
        if (lang === "python" && code[j + 1] === "{") {
          j++;
          continue;
        }
        const end = closing(code, d === "{" ? j : j + 1);
        if (end < 0) break;
        inner.push(code.slice(d === "{" ? j + 1 : j + 2, end));
        j = end;
        continue;
      }
      if (fills && lang === "perl" && (d === "@" || d === "$") && /^[@$]\{\s*[^\w\s^]/.test(code.slice(j, j + 12))) whole = false;
      value.push(d);
    }
    if (!ended) whole = false;
    if (regex && /\(\?\??\{/.test(value.join(""))) whole = false;
    put(`"${strings.push(value.join("")) - 1}"`);
    i = j + close.length - 1;
    if (regex) while (/[a-z]/.test(code[i + 1] ?? "")) i++;
  }
  return { code: out.join(""), strings, inner, whole };
}

// ---- The lists -------------------------------------------------------------------------------------------------------

/** Names that write, run, load or reach other code, wherever they stand: also passed on without being called. */
const NEVER = new RegExp("\\b(?:" + [
  "system", "popen\\w*", "Popen\\w*", "subprocess", "child_process", "spawn\\w*", "posix_spawn\\w*", "fork\\w*", "execv\\w*", "execl\\w*", "execfile", "execSync", "execFile\\w*", "eval\\w*", "Function", "constructor", "prototype",
  "getattr", "setattr", "delattr", "globals", "vars", "locals", "builtins", "importlib", "runpy", "ctypes", "pickle", "marshal", "shelve", "modules", "mainModule", "binding", "dlopen", "globalThis", "global", "Reflect", "Proxy",
  "unlink\\w*", "remove", "remove(?:dirs|Sync|_tree|_file|_dir)", "rm", "rm(?:dir|tree|Sync|dirSync|_r|_rf|_f)", "rename\\w*", "replaceSync", "mkdir\\w*", "makedirs", "mkfifo", "mkpath", "mkdtemp\\w*", "rmtree", "touch", "truncate\\w*", "ftruncate\\w*",
  "write(?:File\\w*|Sync|v\\w*|_text|_bytes|_table|lines|str|row|rows)", "append(?:File\\w*)", "createWriteStream", "chmod\\w*", "chown\\w*", "lchown\\w*", "utimes\\w*", "utime", "symlink\\w*", "link(?:Sync|_to)", "copy(?:file\\w*|tree|File\\w*|fileobj|2|mode|stat)", "cp(?:Sync|_r)?",
  "move", "shutil", "tempfile", "socket\\w*", "urlopen", "urlretrieve", "requests", "httpx", "aiohttp", "http", "https", "net", "smtplib", "ftplib", "fetch", "XMLHttpRequest", "WebSocket", "kill\\w*", "putenv", "unsetenv", "setuid", "chroot",
  "to_(?:csv|json|parquet|excel|pickle|sql|html|markdown)", "save\\w*", "tofile", "dump_all", "Loader", "UnsafeLoader", "FullLoader", "unsafe_load", "send", "public_send", "__send__", "instance_eval", "class_eval", "define_method", "method", "syscall", "hardlink_to", "extract(?:all)?", "opener", "O_\\w+", "w_OK",
].join("|") + ")\\b");

const PY_MODULES = words(`json sys os re math csv glob textwrap pprint ast hashlib base64 string operator struct decimal fractions statistics datetime time collections itertools functools pathlib tomllib tomli toml yaml
  configparser difflib fnmatch platform typing dataclasses enum io gzip bz2 lzma zipfile tarfile xml html urllib.parse unicodedata uuid locale inspect traceback tokenize codecs binascii bisect heapq copy random calendar numpy pandas sysconfig
  importlib.metadata __future__ xml.etree xml.etree.ElementTree collections.abc os.path email email.message keyword token colorsys ipaddress shlex zlib contextlib argparse warnings`);
const PY_CALLS = words(`print len str int float bool bytes bytearray list dict set tuple frozenset sorted reversed enumerate zip map filter range sum min max abs round any all next iter repr ascii type isinstance issubclass hasattr chr ord hex oct bin
  divmod pow hash id format slice input exit quit super object complex memoryview help dir callable
  if elif while for in not and or is return assert lambda yield except with print from import as else raise del await match case
  load loads dumps dump safe_load safe_load_all read readline readlines read_text read_bytes iterdir glob rglob exists is_file is_dir is_symlink stat lstat resolve absolute expanduser expandvars relative_to joinpath with_suffix with_name home cwd samefile
  getcwd listdir scandir walk getenv getpid getuid uname cpu_count path join split splitext basename dirname isfile isdir islink getsize getmtime getctime abspath realpath relpath commonpath commonprefix normpath
  keys values items get setdefault pop popitem update append extend insert index count sort reverse add discard union intersection difference symmetric_difference issubset issuperset most_common elements copy deepcopy clear
  strip lstrip rstrip rsplit partition rpartition splitlines startswith endswith replace find rfind rindex upper lower title capitalize casefold swapcase center ljust rjust zfill encode decode isdigit isalpha isalnum isnumeric isspace isupper islower isidentifier translate maketrans
  format_map removeprefix removesuffix expandtabs match search fullmatch findall finditer sub subn compile escape group groups groupdict start end span Path PurePath Counter defaultdict OrderedDict namedtuple deque chain product permutations combinations groupby islice
  accumulate zip_longest repeat cycle takewhile dropwhile starmap tee partial reduce lru_cache cache wraps itemgetter attrgetter mean median mode stdev variance pstdev quantiles fmean sqrt ceil floor log log2 log10 exp sin cos tan gcd lcm factorial comb perm isclose isnan isinf prod hypot
  datetime date time timedelta timezone now utcnow today fromtimestamp utcfromtimestamp timestamp isoformat fromisoformat strftime strptime total_seconds weekday isoweekday isocalendar monotonic perf_counter ctime gmtime localtime sleep
  DictReader reader pprint pformat parse walk literal_eval dump iter_child_nodes get_docstring unparse md5 sha1 sha224 sha256 sha384 sha512 blake2b new hexdigest digest b64encode b64decode urlsafe_b64encode urlsafe_b64decode b32encode b32decode hexlify unhexlify crc32 adler32
  Decimal Fraction quantize urlparse urlsplit urlunparse parse_qs parse_qsl quote quote_plus unquote unquote_plus urlencode urljoin ConfigParser RawConfigParser sections options getint getfloat getboolean has_option has_section read_string read_dict read_file
  unified_diff ndiff context_diff get_close_matches SequenceMatcher ratio get_matching_blocks get_opcodes HtmlDiff fnmatch filter fnmatchcase system_info machine node python_version release processor StringIO BytesIO getvalue TextIOWrapper seek tell
  namelist infolist getinfo getnames getmembers getroot fromstring iterparse iter findtext tostring attrib unescape uuid4 uuid5 uuid1 UUID normalize category name getsource getsourcelines getmembers signature getdoc getfile format_exc print_exc
  open write flush close isatty fileno Random seed random randint choice choices sample shuffle uniform version versions distribution distributions requires files entry_points select fill wrap dedent indent shorten shlex lookup heapify heappush heappop nlargest nsmallest bisect_left bisect_right insort pack unpack calcsize unpack_from
  array asarray arange zeros ones linspace shape reshape astype tolist DataFrame Series read_csv read_json read_parquet read_excel read_table head tail describe info groupby agg sort_values value_counts nunique unique isnull notnull isna notna fillna dropna drop_duplicates to_string to_dict to_list sum idxmax idxmin
  Exception ValueError KeyError TypeError IndexError RuntimeError SystemExit FileNotFoundError OSError StopIteration JSONDecodeError AssertionError NotImplementedError iskeyword isort ip_address ip_network suppress simplefilter filterwarnings month monthrange setrecursionlimit getsizeof getrecursionlimit reconfigure get_config_var get_paths get_path environ splitdrive as_posix as_uri match_stem compress decompress index_of bit_length to_bytes from_bytes fromkeys fromhex hex is_integer as_integer_ratio conjugate nth itertuples iterrows apply fetchall fetchone fetchmany cursor`);

const JS_MODULES = words("fs path os util url crypto assert perf_hooks zlib readline buffer querystring string_decoder events timers process fs/promises path/posix stream/consumers timers/promises util/types module v8 typescript semver");
const JS_CALLS = words(`if for while switch catch return typeof await in of function async void new else do throw delete yield case instanceof
  log error warn info debug table dir group groupEnd time timeEnd assert require resolve cwd exit uptime memoryUsage hrtime bigint on once text json
  parse stringify keys values entries fromEntries assign freeze isFrozen getOwnPropertyNames hasOwn hasOwnProperty is create defineProperty
  readFileSync readdirSync statSync lstatSync existsSync realpathSync accessSync readlinkSync openSync readSync closeSync createReadStream readFile readdir stat lstat realpath access readlink opendirSync readSync fstatSync isFile isDirectory isSymbolicLink
  join dirname basename extname relative isAbsolute normalize format toNamespacedPath homedir tmpdir hostname platform arch cpus totalmem freemem release type userInfo networkInterfaces loadavg inspect promisify types isDeepStrictEqual fileURLToPath pathToFileURL
  map filter reduce reduceRight forEach find findIndex findLast findLastIndex some every includes indexOf lastIndexOf slice splice concat push pop shift unshift sort toSorted reverse toReversed flat flatMap fill at from isArray length next
  split trim trimStart trimEnd toLowerCase toUpperCase toLocaleLowerCase toLocaleUpperCase replace replaceAll match matchAll test exec search startsWith endsWith padStart padEnd repeat charAt charCodeAt codePointAt substring substr localeCompare normalize fromCharCode fromCodePoint raw toString toLocaleString toFixed toPrecision valueOf
  get set has add clear size Map Set WeakMap WeakSet Date RegExp URL URLSearchParams Array Object String Number Boolean BigInt Symbol Promise Error TypeError RangeError TextDecoder TextEncoder Uint8Array Intl NumberFormat DateTimeFormat Buffer isBuffer byteLength alloc encode decode searchParams
  parseInt parseFloat isNaN isFinite isInteger isSafeInteger encodeURIComponent decodeURIComponent encodeURI decodeURI structuredClone max min floor ceil round abs sqrt pow random trunc sign hypot log2 log10
  now getTime toISOString toJSON getFullYear getMonth getDate getDay getHours getMinutes getSeconds toDateString toLocaleDateString toLocaleTimeString UTC then finally all allSettled race any resolve reject setEncoding
  createHash update digest randomUUID randomBytes createInterface write end setTimeout clearTimeout setImmediate queueMicrotask nextTick gunzipSync gzipSync inflateSync deflateSync brotliDecompressSync equal deepEqual strictEqual deepStrictEqual ok throws satisfies valid compare gt lt gte lte major minor patch rcompare`);

const PERL_WORDS = words(`print printf say if elsif else unless while until for foreach my our local sub return last next redo and or not xor eq ne lt gt le ge cmp x split join sort reverse keys values each map grep length substr index rindex lc uc lcfirst ucfirst
  sprintf push pop shift unshift splice chomp chop chr ord hex oct int abs sqrt sin cos atan2 exp log rand srand defined undef exists scalar wantarray ref bless die warn exit eof time localtime gmtime BEGIN END STDIN STDOUT STDERR ARGV ENV INC use no strict warnings utf8 open
  binmode close readline pos quotemeta pack unpack sprintf lstat stat List Util sum sum0 min max first uniq any all none reduce shuffle POSIX floor ceil strftime Data Dumper JSON PP decode_json encode_json new decode encode pretty canonical utf Time HiRes tr y s m q qq qw __END__ __FILE__ __LINE__ delete feature do`);
const RUBY_WORDS = words(`puts print p pp if elsif else unless while until for in do end then def return next break case when and or not begin rescue ensure nil true false self yield loop require lambda proc new
  json yaml set date time pathname csv digest pp bigdecimal ostruct strscan optparse shellwords erb securerandom benchmark
  File Dir IO JSON YAML Set Date Time DateTime Pathname CSV Digest SHA256 SHA1 MD5 Hash Array String Integer Float Struct Math Kernel ENV ARGV ARGF STDIN STDOUT STDERR RUBY_VERSION RUBY_PLATFORM Comparable Enumerable Regexp Range Rational Complex BigDecimal OpenStruct Gem
  read readlines foreach exist exists file directory size mtime basename dirname extname join expand_path realpath glob entries children each_child pwd stat symlink zero empty parse generate pretty_generate load_file safe_load to_json to_yaml dump load hexdigest
  each each_with_index each_with_object each_line each_char each_slice each_cons each_key each_value each_pair map flat_map collect select filter filter_map reject reduce inject sum min max min_by max_by minmax sort sort_by reverse uniq group_by partition tally zip count first last take drop take_while drop_while find detect find_index index
  any all none one include member key value keys values fetch dig merge to_h to_a to_s to_i to_f to_sym to_set inspect length push pop shift unshift append concat flatten compact transpose rotate sample shuffle product combination permutation cycle lazy force with_index with_object times upto downto step chars bytes lines split strip lstrip rstrip chomp chop squeeze
  gsub sub tr upcase downcase capitalize swapcase start_with end_with match scan format sprintf printf ljust rjust center ord chr hex oct succ round floor ceil abs divmod fdiv even odd zero positive negative nan between clamp now today strftime iso8601 year month day hour min sec utc parse at
  gets getc eof argv chomp freeze frozen dup clone nil is_a kind_of instance_of respond_to tap then itself class name version freeze default store key slice except invert transform_values transform_keys filter_map sum exit abort raise ruby encoding force_encoding encode unpack unpack1 pack`);
const RUBY_LIBRARIES = words("json yaml set date time pathname csv digest digest/sha1 digest/sha2 digest/md5 pp bigdecimal ostruct strscan optparse shellwords erb securerandom benchmark");

// ---- Reading ---------------------------------------------------------------------------------------------------------

const literal = (token: string, strings: readonly string[]): string | null => {
  const m = /^"(\d+)"$/.exec(token.trim());
  return m ? strings[Number(m[1])] : null;
};

/** The arguments of the call whose bracket opens at `at`, split at its own commas; null when it does not close. */
function argumentsAt(code: string, at: number): string[] | null {
  let depth = 0;
  let from = at + 1;
  const out: string[] = [];
  for (let i = at; i < code.length && i - at < 4000; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (--depth === 0) {
        out.push(code.slice(from, i));
        return out;
      }
    } else if (c === "," && depth === 1) {
      out.push(code.slice(from, i));
      from = i + 1;
    }
  }
  return null;
}

/** Names the code gives to functions of its own. */
function ownFunctions(code: string, lang: "python" | "node"): Set<string> {
  const names = new Set<string>();
  const found = lang === "python"
    ? /\b(?:def|class)\s+([A-Za-z_]\w*)|\b([A-Za-z_]\w*)\s*=\s*lambda\b/g
    : /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^()]{0,300}\)\s*=>|[\w$]+\s*=>)/g;
  for (const m of code.matchAll(found)) names.add(m[1] ?? m[2]);
  return names;
}

const READ_MODE = /^[rbtU]+$/;

/** git subcommands that only read, whatever file or commit they are given. */
const GIT_READS = words("log show diff status rev-parse rev-list ls-files ls-tree cat-file blame shortlog describe merge-base for-each-ref name-rev grep");
/** git options that write a file or run a program. */
const GIT_ACTS = /^(?:--(?:out|ext-d|textc|open|filt|exec|upload)|-O)/;
const RUN_OPTION = /^\s*(?:(?:capture_output|text|check|universal_newlines)\s*=\s*(?:True|False)|(?:encoding|errors|cwd)\s*=\s*"\d+"|timeout\s*=\s*[\d.]+|std(?:out|err)\s*=\s*subprocess\s*\.\s*(?:PIPE|DEVNULL|STDOUT))\s*$/;
const SQL_WRITES = /\b(?:insert|update|delete|replace|create|drop|alter|attach|detach|vacuum|reindex|pragma|begin|commit|load_extension)\b/i;

/**
 * Python code with its plain reads through a program or a database written as calls on the list: `subprocess.run([...])`
 * and check_output of a git command that only reads, every word written out; and `sqlite3` opening a file that is there,
 * or one opened read-only, with only `select` statements written out. Null when it uses either in any other way.
 */
function pythonRuns({ code, strings }: Clean, cwd: string | null): string | null {
  let out = code;
  const swap = (found: RegExp, by: (args: string[]) => string | null): boolean => {
    let from = 0;
    for (;;) {
      found.lastIndex = from;
      const m = found.exec(out);
      if (!m) return true;
      const open = m.index + m[0].length - 1;
      const args = argumentsAt(out, open);
      const text = args && by(args);
      if (!args || text === null) return false;
      const end = open + args.join(",").length + 2;
      out = out.slice(0, m.index) + text + out.slice(end);
      from = m.index + 1;
    }
  };
  if (/\bsubprocess\b/.test(out)) {
    const ran = swap(/\bsubprocess\s*\.\s*(?:run|check_output)\s*\(/g, ([list, ...options]) => {
      const given = /^\s*\[([^[\]]*)\]\s*$/.exec(list)?.[1].replace(/,\s*$/, "").split(",").map((w) => literal(w, strings));
      if (!given || given[0] !== "git" || given.some((w) => w === null || GIT_ACTS.test(w))) return null;
      const sub = given[1] === "-C" ? given[3] : given[1];
      return sub !== null && GIT_READS.has(sub ?? "") && options.every((o) => RUN_OPTION.test(o) || !o.trim()) ? "str()" : null;
    });
    if (!ran) return null;
    out = out.replace(/(\bimport\s[\w\s,.]{0,200}?)\bsubprocess\b(?!\s*(?:as\b|\.))/g, "$1sys");
  }
  if (/\bsqlite3\b/.test(out)) {
    const opened = swap(/\bsqlite3\s*\.\s*connect\s*\(/g, ([file, ...options]) => {
      const name = literal(file, strings);
      const uri = options.length === 1 && /^\s*uri\s*=\s*True\s*$/.test(options[0]);
      if (name === null || (options.length && !uri)) return null;
      return (uri ? /^file:[^?#]*\?(?:[^#]*&)?mode=ro(?:&|$)/.test(name) : (path.isAbsolute(name) || cwd !== null) && fs.existsSync(path.resolve(cwd ?? "/", name))) ? "str()" : null;
    });
    const asked = opened && swap(/\.\s*execute\s*\(/g, ([sql, ...values]) => {
      const text = literal(sql, strings);
      return text !== null && /^\s*(?:select|with)\b[^;]*;?\s*$/i.test(text) && !SQL_WRITES.test(text) && values.length <= 1 ? `.count(${values.join(",")})` : null;
    });
    if (!asked || /\b(?:execute\w*|connect|backup|blobopen|create_\w+|enable_\w+|set_\w+|load_extension|deserialize)\b/.test(out)) return null;
    out = out.replace(/(\bimport\s[\w\s,.]{0,200}?)\bsqlite3\b(?!\s*(?:as\b|\.))/g, "$1sys");
  }
  return out;
}

function pythonReads({ code, strings }: Clean, own: ReadonlySet<string>): boolean {
  if (/\b__(?!(?:version|name|file|doc|main|future|init|str|repr|len|iter|enter|exit|len|eq|lt|hash)__)\w+/.test(code)) return false;
  let imports = 0;
  for (const m of code.matchAll(/\bimport\b/g)) {
    if (++imports > 200) return false;
    const line = code.slice(Math.max(code.lastIndexOf("\n", m.index), code.lastIndexOf(";", m.index)) + 1, m.index + 2000).split(/[\n;]/, 1)[0].trim();
    const from = /^(?:[^:]*:\s*)?from\s+([\w.]+)\s+import\b/.exec(line);
    if (from ? !PY_MODULES.has(from[1]) : !/^(?:[^:]*:\s*)?import\s/.test(line)) return false;
    if (from) continue;
    for (const part of line.slice(line.indexOf("import") + 6).split(",")) if (!PY_MODULES.has(part.trim().split(/\s/, 1)[0])) return false;
  }
  if (/@\s*[A-Za-z_][\w.]*/.test(code) && !/@\s*(?:dataclass|property|staticmethod|classmethod|lru_cache|cache|functools|contextlib)\b/.test(code)) return false;
  // os.replace and Path.replace(TARGET) rename a file; "text".replace(OLD, NEW) does not.
  if (/\bos\s+as\b|\bos\s*\.\s*replace\b|(?<!\.\s{0,20})\breplace\b|\breplace\b(?!\s*\()/.test(code)) return false;
  for (const m of code.matchAll(/(?<!\w)([A-Za-z_]\w*)\s*\(/g)) {
    const name = m[1];
    if (!PY_CALLS.has(name) && !own.has(name)) return false;
    if (name === "replace" && (argumentsAt(code, m.index + m[0].length - 1)?.length ?? 0) < 2) return false;
    if (name !== "open" && name !== "ZipFile" && name !== "fdopen") continue;
    const args = argumentsAt(code, m.index + m[0].length - 1);
    if (!args) return false;
    const method = code[m.index - 1] === ".";
    for (const [i, arg] of args.entries()) {
      const named = /^\s*([a-z_]+)\s*=(?!=)([\s\S]*)$/.exec(arg);
      if (named) {
        if (named[1] === "mode" && !READ_MODE.test(literal(named[2], strings) ?? "w")) return false;
        continue;
      }
      const text = literal(arg, strings);
      // open(FILE, MODE), Path.open(MODE), gzip.open(FILE, MODE)
      if (i === 1 && !(text !== null && READ_MODE.test(text))) return false;
      if (i === 0 && method && (text === null || /^[rwaxbtU+]{1,4}$/.test(text)) && !READ_MODE.test(text ?? "") && args.length === 1 && !/\b(?:gzip|io|codecs|bz2|lzma)\.$/.test(code.slice(Math.max(0, m.index - 8), m.index))) return false;
    }
  }
  return !/[\])]\s*\(/.test(code);
}

function nodeReads({ code, strings }: Clean, own: ReadonlySet<string>, imported: (name: string) => boolean): boolean {
  if (/\\u|\b(?:fs|process|os|require|module|crypto|zlib)\s*(?:\?\.)?\[/.test(code)) return false;
  const module = (name: string | null): boolean => name !== null && (JS_MODULES.has(name.replace(/^node:/, "")) || /^[^|]*\.json$/.test(name) || imported(name));
  for (const m of code.matchAll(/\b(require|import)\b(\s*\(|(?:[^;"]{0,500}?\bfrom)?\s*"(\d+)"|\.\w+)?/g)) {
    if (m[3] !== undefined) {
      if (!module(strings[Number(m[3])])) return false;
    } else if (m[2]?.trim() === "(") {
      const args = argumentsAt(code, m.index + m[0].length - 1);
      if (!args || !module(literal(args[0], strings))) return false;
    } else if (m[2] !== ".resolve" && m[2] !== ".meta") return false;
  }
  for (const m of code.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(/g)) {
    if (m[1] === "require" || m[1] === "import") continue;
    if (!JS_CALLS.has(m[1]) && !own.has(m[1])) return false;
    if (m[1] === "openSync") {
      const args = argumentsAt(code, m.index + m[0].length - 1);
      if (!args || (args.length > 1 && !/^rs?$/.test(literal(args[1], strings) ?? "w"))) return false;
    }
  }
  return !/\]\s*(?:\?\.\s*)?\(|"\s*(?:\?\.\s*)?\(|`/.test(code);
}

/** Perl and Ruby call without brackets, so every bare word counts. */
function wordsRead({ code, strings }: Clean, lang: "perl" | "ruby"): boolean {
  if (strings.some((s) => (/^\s*\|/.test(s) && /\b(?:read|readlines|foreach|open)\b/.test(code)) || (lang === "perl" && /\|\s*$/.test(s) && /\bopen\b/.test(code)))) return false;
  const known = lang === "perl" ? PERL_WORDS : RUBY_WORDS;
  const own = new Set<string>();
  if (lang === "ruby") {
    for (const m of code.matchAll(/\b([a-z_]\w*)\s*(?:=(?![=~])|,(?=[\w\s,]{0,200}=(?![=~])))|\|([\w\s,()]{0,200})\||\bdef\s+(\w+)(?:\(([\w\s,]*)\))?|\bfor\s+(\w+)/g)) {
      for (const w of [m[1], m[3], m[5], ...(m[2] ?? "").split(/[\s,()]+/), ...(m[4] ?? "").split(/[\s,]+/)]) if (w) own.add(w);
    }
    for (const m of code.matchAll(/\brequire\b\s*\(?\s*(?:"(\d+)")?/g)) if (!RUBY_LIBRARIES.has(m[1] === undefined ? "" : strings[Number(m[1])])) return false;
    if (/(?<!\b(?:JSON|YAML|CSV)\s{0,20}\.\s{0,20})\bload\b/.test(code)) return false; // runs a file
    if (/\b(?:File|IO|CSV|Pathname|Dir)\s*\.\s*(?:new|open)\b|::\s*[a-z]|&\s*:?"/.test(code)) return false;
  } else {
    for (const m of code.matchAll(/\bsub\s+(\w+)/g)) own.add(m[1]);
    if (/\bdo\s*\(?\s*["$]/.test(code)) return false; // runs a file
    if (/&\s*[\w$({]|\$\{\s*\\|@\{\s*\[/.test(code.replace(/&&/g, "  "))) return false;
    for (const m of code.matchAll(/\bopen\b/g)) {
      const how = /^open\s*\(?\s*(?:my\s*)?\$?\w+\s*,\s*"(\d+)"\s*,/.exec(code.slice(m.index, m.index + 200));
      if (!how || !/^\s*<\s*(?::[\w():-]*)?\s*$/.test(strings[Number(how[1])])) return false;
    }
  }
  for (const m of code.matchAll(/(^|[^\w$@%:]|::)([A-Za-z_]\w*)/g)) {
    const [, mark, word] = m;
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 4);
    if (word.length === 1 || known.has(word) || own.has(word)) continue;
    if (lang === "perl" && ((mark === "{" && after[0] === "}") || /^\s*=>/.test(after))) continue;
    if (lang === "ruby" && /^:(?!:)/.test(after)) continue; // key: value
    return false;
  }
  return true;
}

/** A source file the code imports by a relative or full path, or null. */
function sourceFile(name: string, folder: string | null): string | null {
  if (folder === null || !/^\.{0,2}\/[^?#%]*\.[cm]?[jt]s$/.test(name)) return null;
  const at = path.resolve(folder, name);
  try {
    const st = fs.statSync(at);
    return st.isFile() && st.size <= MAX_CODE && fs.realpathSync.native(at) === path.join(fs.realpathSync.native(folder), path.relative(folder, at)) ? at : null;
  } catch {
    return null;
  }
}

/**
 * Whether the code plainly only reads files and prints. `cwd` is the folder it runs in, null when that is not known: a
 * source file Node imports from there is read too, and must itself plainly only read.
 */
export function plainlyReads(c: Pick<InlineCode, "language" | "text">, cwd: string | null = null): boolean {
  const { language: lang, text } = c;
  if (text === null || text.length > MAX_CODE || text.includes(UNKNOWN)) return false;
  if (!text.trim()) return true;
  if (lang !== "python" && lang !== "node" && lang !== "perl" && lang !== "ruby") return false;
  const queue = [text];
  /** The folder each piece of code imports from. */
  const folders = [cwd];
  const files = new Set<string>();
  const wait: { read: Clean; imported: (name: string) => boolean }[] = [];
  let length = 0;
  const own = new Set<string>();
  for (let n = 0; n < queue.length; n++) {
    if (n > MAX_PIECES || (length += queue[n].length) > 2 * MAX_CODE) return false;
    const read = clean(queue[n], lang);
    if (!read.whole) return false;
    if (lang === "python") {
      const plain = pythonRuns(read, cwd);
      if (plain === null) return false;
      read.code = plain;
    }
    if (NEVER.test(read.code)) return false;
    if (lang === "python" || lang === "node") for (const f of ownFunctions(read.code, lang)) own.add(f);
    if (lang === "perl" || lang === "ruby") {
      if (!wordsRead(read, lang)) return false;
    } else wait.push({ read, imported: () => false });
    const folder = folders[n];
    if (lang === "node") {
      for (const m of read.code.matchAll(/\b(?:import|from|require)\s*\(?\s*"(\d+)"/g)) {
        const at = sourceFile(read.strings[Number(m[1])], folder);
        if (at === null || files.has(at)) continue;
        if (files.size >= MAX_IMPORTED) return false;
        files.add(at);
        queue.push(fs.readFileSync(at, "utf8"));
        folders.push(path.dirname(at));
      }
      wait[wait.length - 1].imported = (name) => files.has(sourceFile(name, folder) ?? "");
    }
    for (const piece of read.inner) {
      queue.push(piece);
      folders.push(folder);
    }
  }
  // Last, once the functions every file and piece defines are known.
  return wait.every(({ read, imported }) => (lang === "python" ? pythonReads(read, own) : nodeReads(read, own, imported)));
}
