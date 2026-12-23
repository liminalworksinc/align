// Planted-secret corpus for the v3 redaction tests. Every value is SYNTHETIC and assembled at run time from short
// pieces and a seeded generator, so no complete credential-shaped string sits in this repository and a failure
// reproduces exactly.

export interface PlantedCase {
  readonly id: string;
  /** Detector class the case exercises. */
  readonly group: string;
  /** Kinds the detector may report for the bare fragment. Any one of them is enough. */
  readonly kinds: readonly string[];
  /** The secret in its natural surrounding form, for example `DB_PASSWORD=...` or a whole PEM block. */
  readonly fragment: string;
  /** Strings that must not survive redaction. */
  readonly secrets: readonly string[];
  /** True when the detector may take text after the fragment too (a key block with no END marker). */
  readonly greedy?: boolean;
}

export const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const LOWER = "abcdefghijklmnopqrstuvwxyz";
export const DIGITS = "0123456789";
export const ALNUM = UPPER + LOWER + DIGITS;
export const BASE64 = ALNUM + "+/";
export const BASE64URL = ALNUM + "-_";
export const HEX = DIGITS + "abcdef";
export const BASE32 = UPPER + "234567";

export type Rng = () => number;

/** mulberry32. Small, fast and stable across Node versions. */
export function seeded(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick(rng: Rng, alphabet: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

/** Random string that is sure to hold a lower-case letter, an upper-case letter and a digit, as real tokens do. */
export function mixed(rng: Rng, length: number, alphabet = ALNUM): string {
  const chars = pick(rng, alphabet, length).split("");
  const slots = new Set<number>();
  while (slots.size < 3) slots.add(Math.floor(rng() * length));
  const [a, b, c] = [...slots];
  chars[a] = pick(rng, LOWER, 1);
  chars[b] = pick(rng, UPPER, 1);
  chars[c] = pick(rng, DIGITS, 1);
  return chars.join("");
}

export const j = (...parts: string[]): string => parts.join("");
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const b64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

function providerCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const token = (id: string, kind: string, value: string): void => {
    cases.push({ id, group: "provider", kinds: [kind], fragment: value, secrets: [value] });
  };
  for (let i = 0; i < 2; i++) {
    token(`openai-legacy-${i}`, "openai_key", j("sk", "-", mixed(rng, 48)));
    token(`openai-project-${i}`, "openai_key", j("sk", "-", "proj", "-", mixed(rng, 64, BASE64URL)));
    token(`anthropic-${i}`, "anthropic_key", j("sk", "-", "ant", "-", "api03-", mixed(rng, 86, BASE64URL)));
    token(`gitlab-${i}`, "gitlab_token", j("gl", "pat", "-", mixed(rng, 20, BASE64URL)));
    token(`aws-akia-${i}`, "aws_access_key", j("AK", "IA", pick(rng, UPPER + DIGITS, 16)));
    token(`aws-asia-${i}`, "aws_access_key", j("AS", "IA", pick(rng, UPPER + DIGITS, 16)));
    token(`gcp-api-${i}`, "google_api_key", j("AI", "za", mixed(rng, 35, BASE64URL)));
    token(`npm-${i}`, "npm_token", j("np", "m_", mixed(rng, 36)));
    token(`pypi-${i}`, "pypi_token", j("py", "pi-", "AgEIcHlwaS5vcmc", mixed(rng, 70, BASE64URL)));
    token(`huggingface-${i}`, "huggingface_token", j("h", "f_", mixed(rng, 34)));
    token(`twilio-sk-${i}`, "twilio_key", j("S", "K", pick(rng, HEX, 32)));
    token(`sendgrid-${i}`, "sendgrid_key", j("S", "G.", mixed(rng, 22, BASE64URL), ".", mixed(rng, 43, BASE64URL)));
    token(`stripe-live-${i}`, "stripe_key", j("sk", "_live_", mixed(rng, 24)));
    token(`stripe-restricted-${i}`, "stripe_key", j("rk", "_live_", mixed(rng, 24)));
    token(`stripe-test-${i}`, "stripe_key", j("sk", "_test_", mixed(rng, 24)));
    token(`stripe-webhook-${i}`, "stripe_key", j("wh", "sec_", mixed(rng, 32)));
    token(`slack-bot-${i}`, "slack_token", j("xo", "xb-", pick(rng, DIGITS, 12), "-", pick(rng, DIGITS, 12), "-", mixed(rng, 24)));
    token(`slack-user-${i}`, "slack_token", j("xo", "xp-", pick(rng, DIGITS, 12), "-", pick(rng, DIGITS, 12), "-", mixed(rng, 32)));
    token(`slack-app-${i}`, "slack_token", j("xo", "xa-", pick(rng, DIGITS, 12), "-", mixed(rng, 24)));
    token(`slack-level-${i}`, "slack_token", j("xa", "pp-", "1-A", pick(rng, UPPER + DIGITS, 10), "-", pick(rng, DIGITS, 13), "-", pick(rng, HEX, 64)));
  }
  for (const letter of ["p", "o", "u", "s", "r"]) token(`github-${letter}`, "github_token", j("gh", letter, "_", mixed(rng, 36)));
  token("github-fine-grained", "github_token", j("github", "_pat_", mixed(rng, 22), "_", mixed(rng, 59)));

  for (let i = 0; i < 2; i++) {
    const hook = j("T", pick(rng, UPPER + DIGITS, 9), "/B", pick(rng, UPPER + DIGITS, 9), "/", mixed(rng, 24));
    cases.push({
      id: `slack-webhook-${i}`, group: "provider", kinds: ["slack_webhook"],
      fragment: j("https://hooks.", "slack.com/", "services/", hook), secrets: [hook],
    });
  }
  // AWS secret access keys only have a shape inside an assignment.
  const awsForms: ((value: string) => string)[] = [
    (value) => `aws_secret_access_key = ${value}`,
    (value) => `AWS_SECRET_ACCESS_KEY=${value}`,
    (value) => `"SecretAccessKey": "${value}"`,
    (value) => `aws_secret_access_key: ${value}`,
  ];
  awsForms.forEach((form, i) => {
    const value = mixed(rng, 40, BASE64);
    cases.push({ id: `aws-secret-${i}`, group: "provider", kinds: ["aws_secret_key"], fragment: form(value), secrets: [value] });
  });
  // A service-account file keeps its key in a JSON string with escaped line breaks.
  for (let i = 0; i < 2; i++) {
    const body = [pick(rng, BASE64, 64), pick(rng, BASE64, 64), pick(rng, BASE64, 40)];
    const pem = j("-----BEGIN ", "PRIVATE KEY", "-----\\n", body.join("\\n"), "\\n-----END ", "PRIVATE KEY", "-----\\n");
    cases.push({
      id: `gcp-service-account-${i}`, group: "provider", kinds: ["gcp_service_account_key"],
      fragment: `"private_key": "${pem}"`, secrets: body,
    });
  }
  for (let i = 0; i < 2; i++) {
    const storage = j(mixed(rng, 86, BASE64), "==");
    cases.push({
      id: `azure-storage-${i}`, group: "provider", kinds: ["azure_key"], secrets: [storage],
      fragment: j("DefaultEndpointsProtocol=https;AccountName=fixtureacct;", "Account", "Key=", storage, ";EndpointSuffix=core.windows.net"),
    });
    const bus = j(mixed(rng, 43, BASE64), "=");
    cases.push({
      id: `azure-service-bus-${i}`, group: "provider", kinds: ["azure_key"], secrets: [bus],
      fragment: j("Endpoint=sb://fixture.servicebus.windows.net/;SharedAccessKeyName=RootManage;", "SharedAccess", "Key=", bus),
    });
  }
  for (let i = 0; i < 2; i++) {
    const sid = j("A", "C", pick(rng, HEX, 32));
    const auth = pick(rng, HEX, 32);
    cases.push({
      id: `twilio-auth-env-${i}`, group: "provider", kinds: ["twilio_auth_token", "twilio_key"],
      fragment: `TWILIO_ACCOUNT_SID=${sid} TWILIO_AUTH_TOKEN=${auth}`, secrets: [sid, auth],
    });
    const sid2 = j("A", "C", pick(rng, HEX, 32));
    const auth2 = pick(rng, HEX, 32);
    cases.push({ id: `twilio-auth-pair-${i}`, group: "provider", kinds: ["twilio_key"], fragment: `${sid2}:${auth2}`, secrets: [sid2, auth2] });
  }
  return cases;
}

function privateKeyCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const labels = ["RSA PRIVATE KEY", "EC PRIVATE KEY", "DSA PRIVATE KEY", "OPENSSH PRIVATE KEY", "PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK"];
  labels.forEach((label, i) => {
    const body: string[] = [];
    for (let k = 0; k < 4 + (i % 3); k++) body.push(pick(rng, BASE64, 64));
    body.push(j(pick(rng, BASE64, 30), "=="));
    cases.push({
      id: `pem-${label.toLowerCase().replace(/ /g, "-")}`, group: "private_key", kinds: ["private_key"], secrets: body,
      fragment: j("-----BEGIN ", label, "-----\n", body.join("\n"), "\n-----END ", label, "-----"),
    });
  });
  const legacy = [pick(rng, BASE64, 64), pick(rng, BASE64, 64), pick(rng, BASE64, 24)];
  cases.push({
    id: "pem-encrypted-with-headers", group: "private_key", kinds: ["private_key"], secrets: legacy,
    fragment: j("-----BEGIN ", "RSA PRIVATE KEY", "-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,", pick(rng, HEX, 32).toUpperCase(),
      "\n\n", legacy.join("\n"), "\n-----END ", "RSA PRIVATE KEY", "-----"),
  });
  for (let i = 0; i < 2; i++) {
    const cut = [pick(rng, BASE64, 64), pick(rng, BASE64, 64), pick(rng, BASE64, 64)];
    cases.push({
      id: `pem-unterminated-${i}`, group: "private_key", kinds: ["private_key"], secrets: cut, greedy: true,
      fragment: j("-----BEGIN ", i === 0 ? "OPENSSH PRIVATE KEY" : "PRIVATE KEY", "-----\n", cut.join("\n")),
    });
  }
  return cases;
}

function jwtCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const make = (alg: string, signatureLength: number): { whole: string; parts: string[] } => {
    const header = b64url(JSON.stringify({ alg, typ: "JWT" }));
    const payload = b64url(JSON.stringify({ sub: pick(rng, DIGITS, 10), name: `fixture-${pick(rng, LOWER, 6)}`, iat: 1516239022 }));
    const signature = signatureLength === 0 ? "" : mixed(rng, signatureLength, BASE64URL);
    return { whole: `${header}.${payload}.${signature}`, parts: [payload, ...(signature ? [signature] : [])] };
  };
  const shapes: [string, string, number, (token: string) => string][] = [
    ["hs256", "HS256", 43, (token) => token],
    ["rs256", "RS256", 342, (token) => token],
    ["es256", "ES256", 86, (token) => token],
    ["cookie", "HS256", 43, (token) => `Set-Cookie: session=${token}; Path=/; HttpOnly`],
    ["query", "HS512", 86, (token) => `https://app.example.test/callback?id_token=${token}&state=xyz`],
    ["unsigned", "none", 0, (token) => token],
  ];
  for (const [id, alg, length, wrap] of shapes) {
    const token = make(alg, length);
    cases.push({ id: `jwt-${id}`, group: "jwt", kinds: ["jwt"], fragment: wrap(token.whole), secrets: [token.whole.replace(/\.$/, ""), ...token.parts] });
  }
  return cases;
}

function assignmentCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  // One upper-case and one lower-case name per keyword the brief lists.
  const names: [string, string, string][] = [
    ["secret", "APP_SECRET", "appSecret"],
    ["token", "AUTH_TOKEN", "access_token"],
    ["password", "DB_PASSWORD", "password"],
    ["passwd", "MYSQL_PASSWD", "db_passwd"],
    ["pwd", "DB_PWD", "smtp_pwd"],
    ["api-key", "API_KEY", "apiKey"],
    ["access-key", "STORAGE_ACCESS_KEY", "accessKey"],
    ["private-key", "SIGNING_PRIVATE_KEY", "privateKey"],
    ["client-secret", "OAUTH_CLIENT_SECRET", "client_secret"],
    ["auth", "SMTP_AUTH", "auth"],
    ["credential", "SERVICE_CREDENTIAL", "credentials"],
  ];
  const symbols = "!@#^*-_+=.?~";
  const forms: [string, (upper: string, lower: string, value: string) => string, boolean][] = [
    ["env", (upper, _lower, value) => `${upper}=${value}`, false],
    ["yaml", (_upper, lower, value) => `${lower}: ${value}`, false],
    ["json", (_upper, lower, value) => `"${lower}": "${value}"`, true],
    ["single-quoted", (_upper, lower, value) => `${lower} = '${value}'`, true],
    ["double-quoted", (upper, _lower, value) => `${upper}="${value}"`, true],
    ["export", (upper, _lower, value) => `export ${upper}=${value}`, false],
  ];
  for (const [keyword, upper, lower] of names) {
    for (const [form, build, quoted] of forms) {
      const length = 12 + Math.floor(rng() * 13);
      let value = mixed(rng, length);
      if (quoted && rng() < 0.5) value = j(value.slice(0, 5), pick(rng, symbols, 2), value.slice(5), pick(rng, symbols, 1));
      cases.push({ id: `assign-${keyword}-${form}`, group: "assignment", kinds: ["assignment"], fragment: build(upper, lower, value), secrets: [value] });
    }
  }
  // A DSN carries its key in the user position of a URL.
  const dsnForms: ((url: string) => string)[] = [
    (url) => `SENTRY_DSN=${url}`, (url) => `dsn: ${url}`, (url) => `"dsn": "${url}"`,
    (url) => `dsn = '${url}'`, (url) => `SENTRY_DSN="${url}"`, (url) => `export SENTRY_DSN=${url}`,
  ];
  dsnForms.forEach((build, i) => {
    const key = pick(rng, HEX, 32);
    cases.push({
      id: `assign-dsn-${i}`, group: "assignment", kinds: ["url_credentials", "assignment"], secrets: [key],
      fragment: build(`https://${key}@o${pick(rng, DIGITS, 6)}.ingest.example.test/${pick(rng, DIGITS, 7)}`),
    });
  });
  // Passwords a person would choose, where quoting or an env line makes the whole value unambiguous.
  const chosen: [string, string][] = [
    ["env-weak", j("DB_PASSWORD=", "hunter", "2")],
    ["env-symbols", j("ADMIN_PASSWORD=", "P@ssw0rd", "!2024")],
    ["quoted-passphrase", j('password: "', "correct horse ", "battery staple", '"')],
    ["quoted-ampersand", j("PASSWORD='", "Tr0ub4dor", "&3", "'")],
    ["json-short", j('"passwd": "', "letme", "in", '"')],
  ];
  for (const [id, fragment] of chosen) {
    const value = fragment.replace(/^[^=:]+[=:]\s*/, "").replace(/^["']|["']$/g, "");
    cases.push({ id: `assign-chosen-${id}`, group: "assignment", kinds: ["assignment"], fragment, secrets: [value] });
  }
  const flag = mixed(rng, 18);
  cases.push({ id: "assign-cli-space", group: "assignment", kinds: ["assignment"], fragment: `deploy --password ${flag} --verbose`, secrets: [flag] });
  const flagEquals = mixed(rng, 22);
  cases.push({ id: "assign-cli-equals", group: "assignment", kinds: ["assignment"], fragment: `deploy --token=${flagEquals} --verbose`, secrets: [flagEquals] });
  const header = mixed(rng, 30);
  cases.push({ id: "assign-header", group: "assignment", kinds: ["assignment"], fragment: `X-Api-Key: ${header}`, secrets: [header] });
  const jdbc = mixed(rng, 16);
  cases.push({
    id: "assign-jdbc-query", group: "assignment", kinds: ["assignment"], secrets: [jdbc],
    fragment: `jdbc:postgresql://db.example.test:5432/app?user=svc&password=${jdbc}&ssl=true`,
  });
  const ado = mixed(rng, 16);
  cases.push({
    id: "assign-ado", group: "assignment", kinds: ["assignment"], secrets: [ado],
    fragment: `Server=db.example.test;Database=app;User Id=svc;Password=${ado};Encrypt=true`,
  });
  return cases;
}

function urlCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const url = (id: string, build: (password: string) => string, password: string): void => {
    cases.push({ id: `url-${id}`, group: "url_credentials", kinds: ["url_credentials"], fragment: build(password), secrets: [password] });
  };
  url("https", (p) => `https://deploy:${p}@git.example.test/org/repo.git`, mixed(rng, 20));
  url("http-port", (p) => `http://admin:${p}@10.0.0.5:8080/status`, mixed(rng, 14));
  url("ftp", (p) => `ftp://ftpuser:${p}@files.example.test`, mixed(rng, 12));
  url("access-token", (p) => `https://x-access-token:${p}@code.example.test/o/r`, mixed(rng, 40));
  url("websocket", (p) => `wss://svc:${p}@stream.example.test/socket`, mixed(rng, 16));
  url("encoded", (p) => `https://svc:${p}@api.example.test/v1`, j(mixed(rng, 6), "%40", mixed(rng, 6), "%2F", mixed(rng, 4)));
  url("slash-in-password", (p) => `https://svc:${p}@api.example.test/v1`, j(mixed(rng, 7), "/", mixed(rng, 7)));
  url("user-position", (p) => `https://${p}@api.example.test/v1/items`, mixed(rng, 40));
  return cases;
}

function connectionCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const shapes: [string, (password: string) => string][] = [
    ["postgres", (p) => `postgres://app:${p}@db.example.test:5432/app?sslmode=require`],
    ["postgresql", (p) => `postgresql://app:${p}@db.example.test/app`],
    ["mysql", (p) => `mysql://root:${p}@127.0.0.1:3306/shop`],
    ["mongodb", (p) => `mongodb://svc:${p}@mongo-0.example.test:27017,mongo-1.example.test:27017/app?replicaSet=rs0`],
    ["mongodb-srv", (p) => `mongodb+srv://svc:${p}@cluster0.example.test/app`],
    ["redis", (p) => `redis://default:${p}@cache.example.test:6379/0`],
    ["redis-no-user", (p) => `redis://:${p}@cache.example.test:6379/0`],
    ["rediss", (p) => `rediss://default:${p}@cache.example.test:6380`],
    ["amqp", (p) => `amqp://guest:${p}@broker.example.test:5672/vhost`],
    ["amqps", (p) => `amqps://svc:${p}@broker.example.test:5671`],
    ["database-url", (p) => `DATABASE_URL=postgres://app:${p}@db.example.test:5432/app`],
    ["quoted-url", (p) => `url = "mysql://app:${p}@db.example.test/app"`],
  ];
  for (const [id, build] of shapes) {
    const password = mixed(rng, 12 + Math.floor(rng() * 10));
    cases.push({ id: `conn-${id}`, group: "connection_string", kinds: ["connection_string"], fragment: build(password), secrets: [password] });
  }
  return cases;
}

function authorizationCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const bearer: [string, (token: string) => string][] = [
    ["header", (t) => `Authorization: Bearer ${t}`],
    ["lowercase", (t) => `authorization: bearer ${t}`],
    ["curl", (t) => `curl -H "Authorization: Bearer ${t}" https://api.example.test/v1/items`],
    ["bare", (t) => `Bearer ${t}`],
  ];
  for (const [id, build] of bearer) {
    const token = mixed(rng, 40, BASE64URL);
    cases.push({ id: `bearer-${id}`, group: "authorization", kinds: ["bearer_token"], fragment: build(token), secrets: [token] });
  }
  const basic: [string, (value: string) => string][] = [
    ["header", (v) => `Authorization: Basic ${v}`],
    ["proxy", (v) => `Proxy-Authorization: Basic ${v}`],
    ["json", (v) => `"Authorization": "Basic ${v}"`],
    ["bare", (v) => `Basic ${v}`],
  ];
  for (const [id, build] of basic) {
    const value = b64(`svc-${pick(rng, LOWER, 5)}:${mixed(rng, 14)}`);
    cases.push({ id: `basic-${id}`, group: "authorization", kinds: ["basic_auth"], fragment: build(value), secrets: [value.replace(/=+$/, "")] });
  }
  return cases;
}

function emailCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const at = "@";
  const shapes: [string, string, (address: string) => string][] = [
    ["plain", j("first.last", at, "example.com"), (a) => a],
    ["plus-tag", j("dev+alerts", at, "sub.example.co.uk"), (a) => a],
    ["underscore", j("ops_team", at, "example.org"), (a) => a],
    ["hyphen", j("a.b-c", at, "example.io"), (a) => a],
    ["mailto", j("support", at, "example.net"), (a) => `mailto:${a}`],
    ["angle", j("billing", at, "example.dev"), (a) => `<${a}>`],
    ["display-name", j("j.doe", at, "mail.example.com"), (a) => `Jane Doe <${a}>`],
    ["digits", j(`user${pick(rng, DIGITS, 4)}`, at, "example.com"), (a) => `owner=${a}`],
  ];
  for (const [id, address, wrap] of shapes) {
    cases.push({ id: `email-${id}`, group: "email", kinds: ["email"], fragment: wrap(address), secrets: [address] });
  }
  return cases;
}

function entropyCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const shapes: [string, string][] = [
    ["base64-32", mixed(rng, 32, BASE64)],
    ["base64-40", mixed(rng, 40, BASE64)],
    ["base64-44-padded", j(mixed(rng, 43, BASE64), "=")],
    ["base64-64", mixed(rng, 64, BASE64)],
    ["base64-88-padded", j(mixed(rng, 86, BASE64), "==")],
    ["hex-32", pick(rng, HEX, 32)],
    ["hex-32-upper", pick(rng, HEX, 32).toUpperCase()],
    ["hex-48", pick(rng, HEX, 48)],
    ["hex-56", pick(rng, HEX, 56)],
    ["hex-96", pick(rng, HEX, 96)],
    ["hex-128", pick(rng, HEX, 128)],
    ["hex-40-upper", pick(rng, HEX, 40).toUpperCase()],
    ["base62-24", mixed(rng, 24)],
    ["base62-28", mixed(rng, 28)],
    ["base62-32", mixed(rng, 32)],
    ["base62-40", mixed(rng, 40)],
    ["base64url-43", mixed(rng, 43, BASE64URL)],
    ["base32-32", pick(rng, BASE32, 32)],
  ];
  for (const [id, value] of shapes) {
    cases.push({ id: `entropy-${id}`, group: "high_entropy", kinds: ["high_entropy"], fragment: value, secrets: [value.replace(/=+$/, "")] });
  }
  return cases;
}

/**
 * Shapes found after the first release candidate: connection-string fields, capitalised passwords after a colon, XML
 * config, values that hold reference-like characters, long key names, generated hex keys and env values that start
 * with a symbol. Kept last so the cases above keep their values.
 */
function configShapeCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const add = (id: string, group: string, kinds: string[], fragment: string, secret: string): void => {
    cases.push({ id, group, kinds, fragment, secrets: [secret] });
  };
  // A password a person would choose, shaped like an identifier: a code-statement reading would keep it.
  const word = (): string => j(pick(rng, UPPER, 1), pick(rng, LOWER, 6), pick(rng, DIGITS, 4));
  const fields: [string, (p: string) => string][] = [
    ["ado-json", (p) => `"DefaultConnection": "Server=.;Database=App;User Id=sa;Password=${p};"`],
    ["npgsql", (p) => `Host=db.example.test;Username=app;Password=${p};`],
    ["odbc", (p) => `Driver={ODBC Driver 18};Server=db.example.test;Uid=app;Pwd=${p};`],
    ["web-config", (p) => `<add name="Main" connectionString="Server=.;Database=App;Password=${p};" />`],
    ["code", (p) => `conn = "Data Source=db;Initial Catalog=app;Password=${p};"`],
  ];
  for (const [id, build] of fields) {
    const p = word();
    add(`conn-field-${id}`, "connection_string", ["assignment"], build(p), p);
  }
  const capital = (): string => j(pick(rng, UPPER, 1), pick(rng, LOWER, 6));
  const colon: [string, (p: string) => string, string][] = [
    ["at", (p) => `password: ${p}`, j(capital(), "@", pick(rng, DIGITS, 3))],
    ["compose", (p) => `POSTGRES_PASSWORD: ${p}`, j(capital(), "@", pick(rng, DIGITS, 4), "!")],
    ["hyphen", (p) => `secret_key: ${p}`, j(capital(), "-", capital(), "-", pick(rng, DIGITS, 3))],
    ["hash", (p) => `api_key: ${p}`, j(capital(), "#", pick(rng, LOWER, 3), pick(rng, DIGITS, 3))],
  ];
  for (const [id, build, p] of colon) add(`colon-capital-${id}`, "assignment", ["assignment"], build(p), p);
  const xml: [string, (p: string) => string][] = [
    ["element", (p) => `<password>${p}</password>`],
    ["prefixed-element", (p) => `<db:password>${p}</db:password>`],
    ["property-text", (p) => `<property name="hibernate.connection.password">${p}</property>`],
    ["property-value", (p) => `<property name="javax.persistence.jdbc.password" value="${p}"/>`],
    ["add-value", (p) => `<add key="DbPassword" value="${p}"/>`],
    ["entry", (p) => `<entry key="api.secret">${p}</entry>`],
    ["android-string", (p) => `<string name="api_key">${p}</string>`],
  ];
  for (const [id, build] of xml) {
    const p = word();
    add(`xml-${id}`, "assignment", ["assignment"], build(p), p);
  }
  // Random passwords that hold an opener, an empty group or a format verb from template syntax by chance.
  const inside: [string, string, (p: string) => string][] = [
    ["ruby-opener", "#{", (p) => `DB_PASSWORD=${p}`],
    ["shell-opener", "$(", (p) => `password: "${p}"`],
    ["mustache-opener", "{{", (p) => `SECRET_KEY="${p}"`],
    ["empty-braces", "{}", (p) => `api_key = "${p}"`],
    ["format-verb", "%s!", (p) => `DB_PASSWORD="${p}"`],
    ["erb-opener", "<%", (p) => `DB_PASSWORD="${p}"`],
  ];
  for (const [id, piece, build] of inside) {
    const p = j(mixed(rng, 5), piece, mixed(rng, 9));
    add(`reference-inside-${id}`, "assignment", ["assignment"], build(p), p);
  }
  const urlPassword = j(mixed(rng, 4), "#{", mixed(rng, 8));
  add("reference-inside-url", "connection_string", ["connection_string"], `postgres://app:${urlPassword}@db.example.test:5432/app`, urlPassword);
  const human = (): string => j(capital(), pick(rng, DIGITS, 4), "!");
  const longEnv = human();
  add("long-env-name", "assignment", ["assignment"],
    `MYAPP_INTEGRATION_ENVIRONMENT_STAGING_PRIMARY_DATABASE_REPLICA_POOL_PASSWORD=${longEnv}`, longEnv);
  const longProperty = human();
  add("long-property-name", "assignment", ["assignment"],
    `spring.datasource.hikari.data-source-properties.connection.primary.password=${longProperty}`, longProperty);
  // `openssl rand -hex 32` and `secrets.token_hex(20)` give the length and alphabet of a SHA-256 or SHA-1 digest.
  const hexKeys: [string, number, (h: string) => string, string][] = [
    ["jwt-argument", 64, (h) => `jwt.encode(payload, "${h}", algorithm="HS256")`, "high_entropy"],
    ["hmac-bytes", 64, (h) => `mac = hmac.new(b"${h}", msg, digestmod="sha256")`, "high_entropy"],
    ["node-hmac", 64, (h) => `createHmac("sha256", "${h}")`, "high_entropy"],
    ["const-key", 64, (h) => `const key = "${h}";`, "high_entropy"],
    ["const-key-40", 40, (h) => `const key = '${h}';`, "high_entropy"],
    ["hmac-env", 64, (h) => `HMAC_KEY=${h}`, "assignment"],
    ["jwt-env", 64, (h) => `JWT_KEY=${h}`, "assignment"],
  ];
  for (const [id, length, build, kind] of hexKeys) {
    const h = pick(rng, HEX, length);
    add(`hex-key-${id}`, "high_entropy", [kind], build(h), h);
  }
  for (const [id, symbol] of [["star", "*"], ["ampersand", "&"], ["paren", "("], ["angle", "<"], ["pipe", "|"], ["brace", "{"], ["bracket", "["]]) {
    const p = j(symbol, mixed(rng, 14));
    add(`env-first-${id}`, "assignment", ["assignment"], `DB_PASSWORD=${p}`, p);
  }
  const listed = j("(", mixed(rng, 14));
  add("env-first-compose-list", "assignment", ["assignment"], `  - POSTGRES_PASSWORD=${listed}`, listed);
  // XML written by pretty-printers, CDATA, .NET settings, Java properties XML and plists.
  const xmlMore: [string, (p: string) => string][] = [
    ["own-line", (p) => `<password>\n  ${p}\n</password>`],
    ["cdata", (p) => `<password><![CDATA[${p}]]></password>`],
    ["setting-value", (p) => `<setting name="password" serializeAs="String">\n  <value>${p}</value>\n</setting>`],
    ["properties-key", (p) => `<entry><key>api.secret</key><value>${p}</value></entry>`],
    ["plist-key", (p) => `<key>ApiToken</key>\n<string>${p}</string>`],
  ];
  for (const [id, build] of xmlMore) {
    const p = word();
    add(`xml-${id}`, "assignment", ["assignment"], build(p), p);
  }
  const template = j(mixed(rng, 18), "${n}");
  add("reference-inside-template", "assignment", ["assignment"], `const password = \`${template}\`;`, template);
  return cases;
}

/** Tokens only a prefix marks, password hashes, command arguments, password files, `pass` keys and split literals. */
function unnamedShapeCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const add = (id: string, group: string, kind: string, fragment: string, ...secrets: string[]): void => {
    cases.push({ id, group, kinds: [kind], fragment, secrets });
  };
  const vendor: [string, string][] = [
    ["digitalocean", j("dop", "_v1_", pick(rng, HEX, 64))], ["supabase", j("sbp", "_", pick(rng, HEX, 40))], ["pulumi", j("pul", "-", pick(rng, HEX, 40))],
    ["sonarqube", j("squ", "_", pick(rng, HEX, 40))], ["google-client-secret", j("GOC", "SPX-", mixed(rng, 28, BASE64URL))],
  ];
  for (const [id, value] of vendor) add(`vendor-${id}`, "provider", "vendor_token", value, value);
  const apr1 = j("$ap", "r1$", mixed(rng, 8), "$", mixed(rng, 22));
  add("hash-apr1", "assignment", "password_hash", `admin:${apr1}`, apr1);
  const p = mixed(rng, 14);
  add("curl-user", "assignment", "assignment", `curl -u admin:${p} https://api.example.test/v1`, p);
  add("mysql-glued", "assignment", "assignment", `mysql -h db.example.test -u root -p${p} app`, p);
  add("pgpass-line", "assignment", "assignment", `db.example.test:5432:app:admin:${p}`, p);
  add("bare-pass", "assignment", "assignment", `auth: { user: "mailer", pass: "${p}" }`, p);
  const split = j("sk", "_live_", mixed(rng, 24));
  add("split-literals", "provider", "stripe_key", `"${split.slice(0, 16)}" + "${split.slice(16)}"`, split.slice(0, 16), split.slice(16));
  return cases;
}

/** A secret beside its name, with no `:` or `=` between them. */
function besideShapeCases(rng: Rng): PlantedCase[] {
  const cases: PlantedCase[] = [];
  const add = (id: string, wrap: (value: string) => string): void => {
    for (const [k, p] of [mixed(rng, 18), j(pick(rng, UPPER, 1), pick(rng, LOWER, 6), pick(rng, DIGITS, 4))].entries()) {
      cases.push({ id: `beside-${id}-${k}`, group: "assignment", kinds: ["assignment"], fragment: wrap(p), secrets: [p] });
    }
  };
  add("define", (p) => `define('DB_PASSWORD', '${p}');`);
  add("getenv", (p) => `os.getenv("DB_PASSWORD", "${p}")`);
  add("nullish", (p) => `process.env.DB_PASSWORD ?? "${p}"`);
  add("shell-default", (p) => j("$", `{DB_PASSWORD:-${p}}`));
  add("name-value", (p) => `{"name":"DB_PASSWORD","value":"${p}"}`);
  add("setter", (p) => `ds.setPassword("${p}");`);
  add("builder", (p) => `.password("${p}")`);
  add("pair", (p) => `auth=("admin", "${p}")`);
  add("sql-user", (p) => `CREATE USER app WITH PASSWORD '${p}';`);
  add("identified", (p) => `CREATE USER app IDENTIFIED BY '${p}';`);
  add("oracle", (p) => `jdbc:oracle:thin:scott/${p}@//db:1521/x`);
  add("mongosh", (p) => `mongosh -u admin -p ${p} db`);
  add("sqlcmd", (p) => `sqlcmd -S db -U sa -P ${p}`);
  add("passin", (p) => `openssl rsa -passin pass:${p} -in key.pem`);
  add("securestring", (p) => `ConvertTo-SecureString "${p}" -AsPlainText -Force`);
  add("typed", (p) => `cy.get("#password").type("${p}")`);
  return cases;
}

/** The whole corpus, in a fixed order. The same seed always gives the same cases. */
export function plantedCorpus(seed = 0x5eed_c0de): PlantedCase[] {
  const rng = seeded(seed);
  return [
    ...providerCases(rng), ...privateKeyCases(rng), ...jwtCases(rng), ...assignmentCases(rng), ...urlCases(rng),
    ...connectionCases(rng), ...authorizationCases(rng), ...emailCases(rng), ...entropyCases(rng), ...configShapeCases(rng),
    ...unnamedShapeCases(rng), ...besideShapeCases(rng),
  ];
}

export interface Carrier {
  readonly name: string;
  /** Fixed text that must survive around the secret, so a detector cannot pass by deleting everything. */
  readonly keeps: readonly string[];
  wrap(fragment: string): string;
}

/** The four places a secret turns up: source code, a diff hunk, a log line and a sentence. */
export const CARRIERS: readonly Carrier[] = [
  {
    name: "source",
    keeps: ["function send(", "retries: 2", "return reply.ok;"],
    wrap: (fragment) => [
      "// Posts one payload to the staging endpoint.",
      "function send(client: Client): boolean {",
      `  const reply = client.post(String.raw\`${fragment}\`, { retries: 2 });`,
      "  return reply.ok;",
      "}",
      "",
    ].join("\n"),
  },
  {
    name: "diff",
    keeps: ["diff --git a/deploy/settings.txt b/deploy/settings.txt", "@@ -4,3 +4,4 @@", "-region = eu-west-1", " retries = 3"],
    wrap: (fragment) => [
      "diff --git a/deploy/settings.txt b/deploy/settings.txt",
      "index 3f1c2aa..9b0e7d4 100644",
      "--- a/deploy/settings.txt",
      "+++ b/deploy/settings.txt",
      "@@ -4,3 +4,4 @@",
      " retries = 3",
      "-region = eu-west-1",
      ...fragment.split("\n").map((row) => `+${row}`),
      " timeout = 30",
      "",
    ].join("\n"),
  },
  {
    name: "log",
    keeps: ["2026-11-20T10:00:00.000Z WARN worker[4211] upstream refused:", "(attempt 3 of 5)"],
    wrap: (fragment) => `2026-11-20T10:00:00.000Z WARN worker[4211] upstream refused: ${fragment.replace(/\n/g, "\\n")} (attempt 3 of 5)\n`,
  },
  {
    name: "prose",
    keeps: ["While debugging the staging outage we noticed that", "so please rotate it today."],
    wrap: (fragment) => `While debugging the staging outage we noticed that ${fragment} was committed by mistake, so please rotate it today.\n`,
  },
];
