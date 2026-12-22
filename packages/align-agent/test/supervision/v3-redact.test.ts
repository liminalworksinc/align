// Release gate for the egress redactor. Every credential-shaped value in this file is SYNTHETIC and built at run
// time by test/supervision/v3-corpus/planted.ts from a seeded generator.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { mostlyRedacted, redactForEgress, REDACTED } from "../../src/supervision/v3/redact.ts";
import type { RedactionReport } from "../../src/supervision/v3/types.ts";
import { ALNUM, BASE64, CARRIERS, DIGITS, HEX, LOWER, UPPER, j, mixed, pick, plantedCorpus, seeded } from "./v3-corpus/planted.ts";
import type { PlantedCase } from "./v3-corpus/planted.ts";

const ENGINE_DIR = path.join(import.meta.dirname, "..", "..", "src", "supervision", "engine");
const INPUT_LIMIT = 512 * 1024;
const corpus = plantedCorpus();
const byId = (id: string): PlantedCase => {
  const found = corpus.find((entry) => entry.id === id);
  assert.ok(found, `corpus case ${id}`);
  return found;
};

/** The secret, or the first 8-character piece of it, that is still readable in `text`. Null when none is. */
function survivor(secret: string, text: string): string | null {
  if (text.includes(secret)) return secret;
  for (let i = 0; i + 8 <= secret.length; i++) {
    const piece = secret.slice(i, i + 8);
    if (text.includes(piece)) return piece;
  }
  return null;
}

function occurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

/** What must hold for every report, whatever the input. Returns the first broken rule, or null. */
function unsound(input: string, report: RedactionReport): string | null {
  if (report.totalChars !== input.length) return "totalChars is not the input length";
  if (report.redactedChars < 0 || report.redactedChars > report.totalChars) return "redactedChars is out of range";
  let sum = 0;
  for (const value of Object.values(report.kinds)) sum += value;
  if (sum !== report.count) return "kinds do not add up to count";
  if (report.count === 0 && (report.text !== input || report.redactedChars !== 0)) return "text changed with no redaction";
  if (report.text.length !== report.totalChars - report.redactedChars + report.count * REDACTED.length) return "character counts do not add up";
  if (occurrences(report.text, REDACTED) < report.count) return "fewer markers than redactions";
  if (!Object.isFrozen(report) || !Object.isFrozen(report.kinds)) return "report is not frozen";
  const again = redactForEgress(report.text);
  if (again.count !== 0 || again.redactedChars !== 0 || again.text !== report.text) return "a second pass changed the text";
  return null;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

test("the planted corpus covers every detector class with at least 200 cases", (t) => {
  assert.ok(corpus.length >= 200, `only ${corpus.length} cases`);
  assert.equal(new Set(corpus.map((entry) => entry.id)).size, corpus.length, "case ids are unique");
  const groups = new Map<string, number>();
  for (const entry of corpus) groups.set(entry.group, (groups.get(entry.group) ?? 0) + 1);
  for (const group of ["provider", "private_key", "jwt", "assignment", "url_credentials", "connection_string", "authorization",
    "email", "high_entropy"]) {
    assert.ok((groups.get(group) ?? 0) >= 6, `group ${group} has ${groups.get(group) ?? 0} cases`);
  }
  // The same seed gives the same corpus, so a failure names a case that can be rebuilt.
  assert.deepEqual(plantedCorpus().map((entry) => entry.fragment), corpus.map((entry) => entry.fragment));
  t.diagnostic(`planted cases: ${corpus.length} (${[...groups].map(([group, count]) => `${group} ${count}`).join(", ")})`);
});

test("each planted secret is named by its own detector", () => {
  const seen = new Set<string>();
  const wrong: string[] = [];
  for (const entry of corpus) {
    const report = redactForEgress(entry.fragment);
    for (const kind of Object.keys(report.kinds)) seen.add(kind);
    if (!entry.kinds.some((kind) => (report.kinds[kind] ?? 0) >= 1)) {
      wrong.push(`${entry.id}: reported ${JSON.stringify(report.kinds)}, expected ${entry.kinds.join(" or ")}`);
    }
  }
  assert.deepEqual(wrong, []);
  const expected = [
    "private_key", "anthropic_key", "openai_key", "github_token", "gitlab_token", "aws_access_key", "aws_secret_key",
    "google_api_key", "gcp_service_account_key", "azure_key", "slack_token", "slack_webhook", "stripe_key", "npm_token",
    "pypi_token", "huggingface_token", "twilio_key", "twilio_auth_token", "sendgrid_key", "vendor_token", "password_hash", "jwt", "connection_string",
    "url_credentials", "bearer_token", "basic_auth", "assignment", "email", "high_entropy",
  ];
  assert.deepEqual(expected.filter((kind) => !seen.has(kind)), [], "detector kinds the corpus never triggered");
});

for (const carrier of CARRIERS) {
  test(`planted secrets do not survive inside a ${carrier.name} carrier`, (t) => {
    const failures: string[] = [];
    let redactions = 0;
    for (const entry of corpus) {
      const input = carrier.wrap(entry.fragment);
      const report = redactForEgress(input);
      redactions += report.count;
      const problems: string[] = [];
      if (report.count < 1) problems.push("nothing was redacted");
      for (const secret of entry.secrets) {
        assert.ok(input.includes(secret) || input.includes(secret.split("\n")[0]), `${entry.id}: the carrier holds the secret`);
        const left = survivor(secret, report.text);
        if (left !== null) problems.push(left === secret ? "the secret is still there" : `part of the secret is still there (${left.length} characters)`);
      }
      // The text around the secret stays. A key block with no END marker may take what follows it.
      const fragmentAt = input.indexOf(entry.fragment.split("\n")[0]);
      for (const keep of carrier.keeps) {
        if (entry.greedy && input.indexOf(keep) > fragmentAt) continue;
        if (!report.text.includes(keep)) problems.push(`lost the surrounding text "${keep}"`);
      }
      const broken = unsound(input, report);
      if (broken !== null) problems.push(broken);
      if (problems.length > 0) failures.push(`${entry.id}: ${problems.join("; ")}`);
    }
    assert.deepEqual(failures, []);
    t.diagnostic(`${carrier.name}: ${corpus.length} cases, ${redactions} redactions`);
  });
}

test("ordinary source code is left almost untouched", (t) => {
  const files = sourceFiles(ENGINE_DIR);
  assert.ok(files.length >= 5, `expected the engine sources under ${ENGINE_DIR}`);
  let total = 0;
  let redacted = 0;
  let count = 0;
  for (const file of files) {
    const report = redactForEgress(fs.readFileSync(file, "utf8"));
    total += report.totalChars;
    redacted += report.redactedChars;
    count += report.count;
  }
  assert.ok(total > 50_000, `the clean corpus is only ${total} characters`);
  const ratio = redacted / total;
  t.diagnostic(`clean corpus: ${files.length} files, ${total} characters, ${count} redactions, ${redacted} redacted characters, ` +
    `ratio ${ratio.toFixed(6)}`);
  assert.ok(ratio < 0.02, `redacted ${redacted} of ${total} characters (${ratio.toFixed(4)})`);
});

test("references, placeholders, digests, ids, names, paths and plain URLs are kept", () => {
  const rng = seeded(0x00c0ffee);
  const hex = (length: number): string => pick(rng, HEX, length);
  const uuid = `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
  const keep: string[] = [
    // Lookups: the value names where the secret lives.
    "const apiKey = process.env.API_KEY;",
    "const secret = import.meta.env.VITE_CLIENT_SECRET;",
    'api_key = os.environ["API_KEY"]',
    'token = os.getenv("SERVICE_TOKEN")',
    'password = ENV["DB_PASSWORD"]',
    'SECRET_KEY = env("SECRET_KEY")',
    "apiKey: config.apiKey,",
    "const token = await readToken(home);",
    "PASSWORD=${DB_PASSWORD}",
    "DB_PASSWORD=$DB_PASSWORD",
    'password: "${DB_PASSWORD}"',
    "token: ${{ secrets.DEPLOY_TOKEN }}",
    "auth_token = %(auth_token)s",
    "this.token = token;",
    "const { password, token } = credentials;",
    // Nothing there.
    "PASSWORD=",
    'API_KEY=""',
    "password: null",
    "token: undefined,",
    "secret = None",
    "auth: true",
    "credentials: false,",
    'credentials: "same-origin",',
    // Placeholders.
    "API_KEY=<your-key>",
    'api_key: "<YOUR_API_KEY>"',
    "password: xxx",
    "TOKEN=xxxxxxxxxxxxxxxx",
    'token = "changeme"',
    "SECRET=REDACTED",
    "secret: [REDACTED]",
    'apiKey: "YOUR_API_KEY"',
    "PASSWORD=your-password-here",
    'client_secret: "********"',
    'access_token: "..."',
    // Type annotations and code that talks about secrets without holding one.
    "password: string;",
    "token?: string | null;",
    "function login(user: string, password: string, token: Buffer): Promise<void> {",
    "private readonly secret: Uint8Array;",
    "apiKey: z.string().min(1),",
    "const TOKEN_TTL_MS = 60_000;",
    "max_tokens: 4096,",
    "input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,",
    "passwordMinLength: 12,",
    'const TOKEN_REFUSED = "The access token is invalid, expired or revoked. Connect the app again.";',
    'const header = "Authorization: Bearer " + token;',
    'log("token: ", token);',
    "return { access_token: access, expires_in: ttl };",
    'autoComplete={mode === "up" ? "new-password" : "current-password"}',
    "PWD=/home/build/project",
    // Content hashes and ids.
    `commit ${hex(40)}`,
    `sha256 ${hex(64)}`,
    `"resolved": "https://registry.example.test/pkg/-/pkg-1.2.3.tgz#${hex(40)}"`,
    `const requestId = "${uuid}";`,
    `id: ${uuid.toUpperCase()}`,
    `"integrity": "sha512-${pick(rng, BASE64, 86)}=="`,
    // Long names made of words.
    "const calculateMonthlyRevenueForecastFromHistoricalInvoices = 1;",
    "maximum_allowed_concurrent_background_workers = 8",
    "MAX_RETRY_ATTEMPTS_BEFORE_CIRCUIT_BREAKER_OPENS",
    "AbstractSingletonProxyFactoryBeanConfiguration",
    "handleIncomingWebhookDeliveryNotificationRequest(request)",
    "feature/supervision-engine-normalize-conversation-records",
    // Paths.
    "src/supervision/engine/normalize.ts",
    "/usr/local/lib/node_modules/typescript/lib/typescript.js",
    "import { openStore } from \"../../src/supervision/v3/store.ts\";",
    "packages/align-agent/test/supervision/v3-redact.test.ts",
    "C:\\Users\\builder\\AppData\\Local\\Programs\\tool\\bin",
    // URLs with no credentials.
    "https://example.com/docs/getting-started?page=2#install",
    "http://localhost:3000/api/v2/workspaces/current/members",
    "postgres://db.internal.example:5432/app",
    "https://deploy@git.example.test/org/repo.git",
    "git@code.example.test:org/repository.git",
    "redis://cache.example.test:6379/0",
  ];
  const changed: string[] = [];
  for (const input of keep) {
    const report = redactForEgress(input);
    if (report.count !== 0 || report.text !== input) changed.push(`${input} -> ${report.text}`);
  }
  assert.deepEqual(changed, []);
  // The same lines together, as one file.
  const whole = keep.join("\n");
  const report = redactForEgress(whole);
  assert.equal(report.text, whole);
  assert.equal(report.count, 0);
});

test("only the secret is taken, and the words around it stay", () => {
  const rng = seeded(0x0b5e55ed);
  const password = mixed(rng, 18);
  const cases: [string, string][] = [
    [`DB_PASSWORD=${password}`, `DB_PASSWORD=${REDACTED}`],
    [`export API_KEY="${password}"`, `export API_KEY="${REDACTED}"`],
    [`  password: ${password}`, `  password: ${REDACTED}`],
    [`{"client_secret": "${password}", "scope": "read"}`, `{"client_secret": "${REDACTED}", "scope": "read"}`],
    [`const token = '${password}';`, `const token = '${REDACTED}';`],
    [`https://deploy:${password}@git.example.test/org/repo.git`, `https://deploy:${REDACTED}@git.example.test/org/repo.git`],
    [`postgres://app:${password}@db.example.test:5432/app?sslmode=require`, `postgres://app:${REDACTED}@db.example.test:5432/app?sslmode=require`],
    [`Authorization: Bearer ${password}${password}`, `Authorization: Bearer ${REDACTED}`],
    [`curl -u admin --password ${password} https://example.test/`, `curl -u admin --password ${REDACTED} https://example.test/`],
    [`login failed user=svc password=${password} attempt=3`, `login failed user=svc password=${REDACTED} attempt=3`],
  ];
  for (const [input, expected] of cases) {
    const report = redactForEgress(input);
    assert.equal(report.text, expected);
    assert.equal(report.count, 1);
    assert.equal(unsound(input, report), null);
  }
});

/** Each input comes back exactly as expected, sound, and with nothing left of the secrets. */
function expectRedacted(cases: readonly (readonly [string, string])[], secrets: readonly string[] = []): void {
  const wrong: string[] = [];
  for (const [input, expected] of cases) {
    const report = redactForEgress(input);
    if (report.text !== expected) wrong.push(`${input}\n  got      ${report.text}\n  expected ${expected}`);
    const broken = unsound(input, report);
    if (broken !== null) wrong.push(`${input}: ${broken}`);
    for (const secret of secrets) if (input.includes(secret) && report.text.includes(secret)) wrong.push(`${input}: ${secret} survived`);
  }
  assert.deepEqual(wrong, []);
}

function expectKept(inputs: readonly string[]): void {
  const changed: string[] = [];
  for (const input of inputs) {
    const report = redactForEgress(input);
    if (report.count !== 0 || report.text !== input) changed.push(`${input} -> ${report.text}`);
  }
  assert.deepEqual(changed, []);
}

test("the last field of a connection string is redacted even when a semicolon closes it", () => {
  const rng = seeded(0x00c0ffe1);
  // Shaped like an identifier, which is what a statement such as `token = next;` holds.
  const p = [pick(rng, UPPER, 1), pick(rng, LOWER, 6), pick(rng, DIGITS, 4)].join("");
  const words = ["Correct", "Horse", "Staple"].join("");
  expectRedacted([
    [`"DefaultConnection": "Server=.;Database=App;User Id=sa;Password=${p};"`, `"DefaultConnection": "Server=.;Database=App;User Id=sa;Password=${REDACTED};"`],
    [`Host=db;Username=app;Password=${p};`, `Host=db;Username=app;Password=${REDACTED};`],
    [`Server=db;Uid=app;Pwd=${p};`, `Server=db;Uid=app;Pwd=${REDACTED};`],
    [`conn = "Data Source=db;Initial Catalog=x;Password=${p};"`, `conn = "Data Source=db;Initial Catalog=x;Password=${REDACTED};"`],
    [`<add name="x" connectionString="Server=.;Database=App;Password=${p}" />`, `<add name="x" connectionString="Server=.;Database=App;Password=${REDACTED}" />`],
    [`"Password=${p};"`, `"Password=${REDACTED};"`],
    [`Server=db;Password=${words};Encrypt=true`, `Server=db;Password=${REDACTED};Encrypt=true`],
  ], [p, words]);
  // Statements, the working directory and loop headers stay.
  expectKept([
    "this.token = token;",
    "x = 1; password = next;",
    "a=1;b=2;token=getToken();",
    "PWD=/home/build/project",
    "export PATH=/usr/bin; PWD=/srv/app;",
    'cd "$PWD"; OLDPWD=previous;',
    "for (let i=0;passCount<3;i++) {}",
    // Minified code chains statements with `;` and no blanks, which is not a connection string.
    "this.events=new n;this.encryptionKey=e.encryptionKey;",
    "o=r.opts;this.authToken=o.authToken;",
    "var n=t.x;apiKey=n.apiKey;",
    "let i=0;token=nextToken;",
  ]);
});

test("a capitalised password after a colon is not read as a type annotation", () => {
  const rng = seeded(0x00c0ffe2);
  const word = (): string => [pick(rng, UPPER, 1), pick(rng, LOWER, 6)].join("");
  const at = [word(), "@", pick(rng, DIGITS, 3)].join("");
  const bang = [word(), "@", pick(rng, DIGITS, 4), "!"].join("");
  const amp = [word(), "&", word(), pick(rng, DIGITS, 1)].join("");
  const hyphen = [word(), "-", word(), "-", pick(rng, DIGITS, 3)].join("");
  const hash = [word(), "#", pick(rng, LOWER, 3), pick(rng, DIGITS, 3)].join("");
  expectRedacted([
    [`password: ${at}`, `password: ${REDACTED}`],
    [`POSTGRES_PASSWORD: ${at}`, `POSTGRES_PASSWORD: ${REDACTED}`],
    [`admin_password: ${bang}`, `admin_password: ${REDACTED}`],
    [`redis_password: ${amp}`, `redis_password: ${REDACTED}`],
    [`secret_key: ${hyphen}`, `secret_key: ${REDACTED}`],
    [`api_key: ${hash}`, `api_key: ${REDACTED}`],
    [`services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${at}\n`, `services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${REDACTED}\n`],
  ], [at, bang, amp, hyphen, hash]);
  expectKept([
    "token: Promise<void>",
    "password: Optional[str] = None",
    "token: Foo.Bar;",
    "secret: Buffer | null",
    "auth: AuthConfig;",
    "password?: Password,",
    "credentials: Credentials[] = []",
    "token: TokenSet & Extra",
    "apiKey: ApiKey|undefined",
    "def login(password: Secret[str]) -> None:",
    "let token: Token?",
    // GraphQL marks a non-null field type with `!`.
    "type User {\n  authToken: AuthToken!\n  apiKey: ApiKey!\n}",
    "input Login { password: Password! }",
  ]);
});

test("secrets in XML elements and in key, name and value attributes are redacted", () => {
  const rng = seeded(0x00c0ffe3);
  const p = [pick(rng, UPPER, 1), pick(rng, LOWER, 6), pick(rng, DIGITS, 4)].join("");
  const hex = pick(rng, HEX, 64);
  expectRedacted([
    [`<property name="hibernate.connection.password">${p}</property>`, `<property name="hibernate.connection.password">${REDACTED}</property>`],
    [`<add key="DbPassword" value="${p}"/>`, `<add key="DbPassword" value="${REDACTED}"/>`],
    [`<password>${p}</password>`, `<password>${REDACTED}</password>`],
    [`<db:password> ${p} </db:password>`, `<db:password> ${REDACTED} </db:password>`],
    [`<entry key="api.secret">${p}</entry>`, `<entry key="api.secret">${REDACTED}</entry>`],
    [`<string name="api_key">${p}</string>`, `<string name="api_key">${REDACTED}</string>`],
    [`<property name="javax.persistence.jdbc.password" value="${p}"/>`, `<property name="javax.persistence.jdbc.password" value="${REDACTED}"/>`],
    [`<password>\n  ${p}\n</password>`, `<password>\n  ${REDACTED}\n</password>`],
    [`<password><![CDATA[${p}]]></password>`, `<password><![CDATA[${REDACTED}]]></password>`],
    [`<setting name="password" serializeAs="String"><value>${p}</value></setting>`,
      `<setting name="password" serializeAs="String"><value>${REDACTED}</value></setting>`],
    [`<setting name="password" serializeAs="String">\n  <value>${p}</value>\n</setting>`,
      `<setting name="password" serializeAs="String">\n  <value>${REDACTED}</value>\n</setting>`],
    [`<entry><key>api.secret</key><value>${p}</value></entry>`, `<entry><key>api.secret</key><value>${REDACTED}</value></entry>`],
    [`<dict>\n  <key>ApiToken</key>\n  <string>${p}</string>\n</dict>`, `<dict>\n  <key>ApiToken</key>\n  <string>${REDACTED}</string>\n</dict>`],
    [`<servers>\n  <server>\n    <id>internal</id>\n    <username>deploy</username>\n    <password>${p}</password>\n  </server>\n</servers>\n`,
      `<servers>\n  <server>\n    <id>internal</id>\n    <username>deploy</username>\n    <password>${REDACTED}</password>\n  </server>\n</servers>\n`],
  ], [p]);
  // Markup that names a secret without holding one, type arguments, and XML with no secret in it stay.
  expectKept([
    '<input type="password" name="password" value="" />',
    '<label for="password">Password</label>',
    '<Field name="password">Enter your password</Field>',
    "const tokens: Array<Token> = [];",
    "const [token, setToken] = useState<Token>(null); return <b>{token}</b>;",
    '<string name="password_hint">Use eight characters or more</string>',
    '<property name="db.password" value="${DB_PASSWORD}"/>',
    "<password>${env.DB_PASSWORD}</password>",
    "<dependency><groupId>org.example</groupId><artifactId>tool</artifactId><version>1.2.3</version></dependency>",
    '<add key="LogLevel" value="Information"/>',
    `<sha256 value="${hex}"/>`,
    "</password>",
    // React list keys and UI labels in JSX name a secret without holding one.
    '<option key="token" value="bearerAuth">Bearer token</option>',
    '<SelectItem key="api_key" value="apiKeyAuth">API key</SelectItem>',
    '<Tab key="secrets" value="secretsPanel">',
    "<ApiKey>Copied</ApiKey>",
    "<SecretKey>Reveal</SecretKey>",
    "<password>\n  <hint>Use eight characters or more</hint>\n</password>",
    "<key>ApiToken</key>\n<string>${API_TOKEN}</string>",
  ]);
});

test("a value is a reference only when references make up nearly all of it", () => {
  const rng = seeded(0x00c0ffe4);
  const around = (piece: string): string => [mixed(rng, 5), piece, mixed(rng, 9)].join("");
  const ruby = around("#{");
  const shell = around("$(");
  const mustache = around("{{");
  const braces = around("{}");
  const verb = around("%s!");
  const erb = around("<%");
  const url = around("#{");
  const azure = [mixed(rng, 3), "${XYZ}", mixed(rng, 11)].join("");
  const template = [mixed(rng, 18), "${n}"].join("");
  const leading = ["${n}", mixed(rng, 18)].join("");
  expectRedacted([
    [`DB_PASSWORD=${ruby}`, `DB_PASSWORD=${REDACTED}`],
    [`password: "${shell}"`, `password: "${REDACTED}"`],
    [`SECRET_KEY="${mustache}"`, `SECRET_KEY="${REDACTED}"`],
    [`api_key = "${braces}"`, `api_key = "${REDACTED}"`],
    [`DB_PASSWORD="${verb}"`, `DB_PASSWORD="${REDACTED}"`],
    [`DB_PASSWORD="${erb}"`, `DB_PASSWORD="${REDACTED}"`],
    [`postgres://app:${url}@db.internal:5432/app`, `postgres://app:${REDACTED}@db.internal:5432/app`],
    [`AccountName=acct;AccountKey=${azure}`, `AccountName=acct;AccountKey=${REDACTED}`],
    ["const password = `" + template + "`;", `const password = \`${REDACTED}\`;`],
    [`DB_PASSWORD="${leading}"`, `DB_PASSWORD="${REDACTED}"`],
  ], [ruby, shell, mustache, braces, verb, erb, url, azure, template, leading]);
  expectKept([
    'header: "Bearer ${TOKEN}"',
    'password: "{{ .Values.db.password }}"',
    "PASSWORD={{ .Values.password }}",
    "password: #{ENV['DB_PASSWORD']}",
    "token: \"<%= ENV['DEPLOY_TOKEN'] %>\"",
    'token = f"{prefix}{suffix}"',
    "const password = `pw-${name}-${run}-fixture`;",
    'url = "postgres://${DB_USER}:${DB_PASS}@db/app"',
    "token: ${{ secrets.DEPLOY_TOKEN }}  # deploy token for production",
    "const secret = `projects/${project}/secrets/applicationdatabase/versions/latest`;",
    'password: "${DB_PASSWORD:-changeme}"',
    'TOKEN="$(gh auth token)"',
    "DB_PASSWORD=$(cat /run/secrets/db)",
    'CREDENTIALS="${HOME}/.config/gcloud/credentials"',
  ]);
});

test("secret-named keys longer than the usual bound are still read whole", () => {
  const rng = seeded(0x00c0ffe5);
  const chosen = (): string => [pick(rng, UPPER, 1), pick(rng, LOWER, 5), pick(rng, DIGITS, 4), "!"].join("");
  const env = chosen();
  const property = chosen();
  const longEnv = "MYAPP_INTEGRATION_ENVIRONMENT_STAGING_PRIMARY_DATABASE_REPLICA_POOL_PASSWORD";
  const longProperty = "spring.datasource.hikari.data-source-properties.connection.primary.password";
  expectRedacted([
    [`${longEnv}=${env}`, `${longEnv}=${REDACTED}`],
    [`export ${longEnv}="${env}"`, `export ${longEnv}="${REDACTED}"`],
    [`${longProperty}=${property}`, `${longProperty}=${REDACTED}`],
  ], [env, property]);
  expectKept([
    "MYAPP_INTEGRATION_ENVIRONMENT_STAGING_PRIMARY_DATABASE_REPLICA_POOL_PASSWORD_MIN_LENGTH=12",
    `${longProperty}-file=/run/secrets/db`,
  ]);
});

test("a generated hex key is redacted as a string literal, and digests in git output and lockfiles stay", () => {
  const rng = seeded(0x00c0ffe6);
  const hex64 = (): string => pick(rng, HEX, 64);
  const hex40 = (): string => pick(rng, HEX, 40);
  const keys = [hex64(), hex64(), hex64(), hex64(), hex40(), hex64(), hex64()];
  expectRedacted([
    [`jwt.encode(payload, "${keys[0]}", algorithm="HS256")`, `jwt.encode(payload, "${REDACTED}", algorithm="HS256")`],
    [`hmac.new(b"${keys[1]}", msg, sha256)`, `hmac.new(b"${REDACTED}", msg, sha256)`],
    [`createHmac("sha256", "${keys[2]}")`, `createHmac("sha256", "${REDACTED}")`],
    [`const key = "${keys[3]}";`, `const key = "${REDACTED}";`],
    [`const key = '${keys[4]}';`, `const key = '${REDACTED}';`],
    [`HMAC_KEY=${keys[5]}`, `HMAC_KEY=${REDACTED}`],
    [`JWT_KEY=${keys[6]}`, `JWT_KEY=${REDACTED}`],
    // A list of keys stays a list of keys: each element is redacted, not only the first.
    [`signing_keys = [\n    "${keys[0]}",\n    "${keys[1]}",\n]`, `signing_keys = [\n    "${REDACTED}",\n    "${REDACTED}",\n]`],
  ], keys);
  const commit = hex40();
  const parent = hex40();
  const digest = hex64();
  expectKept([
    `commit ${commit}\nMerge: ${commit.slice(0, 7)} ${parent.slice(0, 7)}\nAuthor: Dev <dev at example>\n`,
    `${commit} refs/heads/main\n${parent} refs/tags/v1.0.0`,
    `"sha": "${commit}",`,
    `"sha256": "${digest}",`,
    `"gitHead": "${commit}",`,
    `"before": "${parent}", "after": "${commit}",`,
    `checksum = "${digest}"`,
    `"integrity": "${digest}"`,
    `- uses: actions/checkout@${commit} # v4.1.1`,
    `image: registry.example.test/app@sha256:${digest}`,
    `Pinned to \`${commit}\` in the release notes.`,
    `{\n  "name": "artifact-digest",\n  "value": "${digest}"\n}`,
    `const expected = sha256Hex(body);\nassert.equal(expected, "${digest}");`,
    ".secret-banner { color: #ff0000; background: #fff; }",
    // Every element of a list of commits, not only the one under the word that names the list.
    `{\n  "commits": [\n    "${commit}",\n    "${parent}",\n    "${hex40()}"\n  ]\n}`,
    `shas = [\n    '${commit}',\n    '${parent}',\n]`,
    // Hex with no word for a key near it: file-hash maps, run receipts, pinned commits, curve constants.
    `{\n  "lib/secret.ts": "${digest}",\n  "scripts/sign-in-link.mjs": "${hex64()}"\n}`,
    `{"schema":"app/private-characterization@1","matrix":[{"records":2592,"sha256":"${digest}"}]}`,
    `  "run_identity": "${digest}",`,
    `expected_sdk = '${commit}'`,
    `{"foreign_key_violations":0,"insert_writes":4,"qualified_dependencies":{"http-errors":{"entry":"${digest}"}}}`,
    `curve:{p:"${hex64()}",g:["${hex64()}","${hex64()}"]}`,
    `edges:[["${digest}","${hex64()}"],["${hex64()}","${hex64()}"]]`,
  ]);
});

test("tokens that are a prefix and hex, and password hashes, are redacted wherever they stand", () => {
  const rng = seeded(0x00c0ffe7);
  const hex = (n: number): string => pick(rng, HEX, n);
  const tokens = [
    j("dop", "_v1_", hex(64)), j("doo", "_v1_", hex(64)), j("sbp", "_", hex(40)), j("pul", "-", hex(40)), j("squ", "_", hex(40)),
    j("shippo", "_live_", hex(40)), j("GOC", "SPX-", mixed(rng, 28)),
  ];
  const cases: [string, string][] = [];
  for (const token of tokens) {
    cases.push([token, REDACTED], [`const api = createClient("${token}");`, `const api = createClient("${REDACTED}");`],
      [`tool auth init -t ${token}`, `tool auth init -t ${REDACTED}`]);
  }
  const apr1 = j("$ap", "r1$", mixed(rng, 8), "$", mixed(rng, 22));
  const md5 = j("$", "1$", mixed(rng, 8), "$", mixed(rng, 22));
  cases.push([`admin:${apr1}`, `admin:${REDACTED}`], [`root:${md5}:19000:0:99999:7:::`, `root:${REDACTED}:19000:0:99999:7:::`]);
  expectRedacted(cases, [...tokens, apr1, md5]);
  // The words that describe such a token, and a digest beside a word, are kept.
  expectKept(["/^dop_v1_[0-9a-f]{64}$/", `build_v1_${hex(12)}`, `cache_${hex(40)}`, "echo $1$2$3"]);
});

test("a bare pass key is a password when its value or its neighbours say so", () => {
  const rng = seeded(0x00c0ffe8);
  const chosen = j("Tr0ub4dor", "&3x");
  const random = mixed(rng, 16);
  const plain = j("correct", "horse");
  expectRedacted([
    [`auth: { user: "mailer", pass: "${chosen}" }`, `auth: { user: "mailer", pass: "${REDACTED}" }`],
    [`auth: { user: "m", pass: "${random}" }`, `auth: { user: "m", pass: "${REDACTED}" }`],
    [`smtp:\n  host: mail\n  pass: ${chosen}\n`, `smtp:\n  host: mail\n  pass: ${REDACTED}\n`],
    [`db:\n  user: admin\n  pass: ${plain}\n`, `db:\n  user: admin\n  pass: ${REDACTED}\n`],
    [`+  "pass": "${random}",`, `+  "pass": "${REDACTED}",`],
  ], [chosen, random, plain]);
  expectKept([
    "pass: 12, fail: 0", "{ pass: true, fail: false }", "pass = results.filter(r => r.ok).length;", "  pass: 1234\n", 'pass: "every check is green"',
    '"pass": "unit-tests"', "const pass = await run(suite);", "pass: v2.10.3", "    pass\n", 'auth: { user, pass }', 'auth: { user: env.USER, pass: env.PASS }',
    `auth: { user: "m", pass: process.env.SMTP_PASS }`, 'auth: { user: "m", pass: "<your-password>" }', '"pass": "\u6240\u306b\u306f1\u3064\u306e"',
  ]);
});

test("passwords in the arguments of a command are redacted", () => {
  const rng = seeded(0x00c0ffe9);
  const p = mixed(rng, 14);
  const chosen = j("hunter", "22!");
  expectRedacted([
    [`curl -u admin:${p} https://api.example.test/v1`, `curl -u admin:${REDACTED} https://api.example.test/v1`],
    [`curl -sSu 'admin:${chosen}' https://api.example.test`, `curl -sSu 'admin:${REDACTED}' https://api.example.test`],
    [`curl --user=admin:${p} -X POST https://api.example.test`, `curl --user=admin:${REDACTED} -X POST https://api.example.test`],
    [`+curl https://api.example.test \\\n+  --proxy-user "svc:${p}" \\\n+  -d @body.json`, `+curl https://api.example.test \\\n+  --proxy-user "svc:${REDACTED}" \\\n+  -d @body.json`],
    [`"deploy": "curl -u admin:${p}",`, `"deploy": "curl -u admin:${REDACTED}",`],
    [`mysql -h db.example.test -u root -p${p} app`, `mysql -h db.example.test -u root -p${REDACTED} app`],
    [`/usr/bin/mysqldump -p'${chosen}' app > out.sql`, `/usr/bin/mysqldump -p'${REDACTED}' app > out.sql`],
    [`sshpass -p ${p} ssh host`, `sshpass -p ${REDACTED} ssh host`],
    [`docker login -u me -p ${p} registry.example`, `docker login -u me -p ${REDACTED} registry.example`],
    [`helm registry login -p ${p} registry.example`, `helm registry login -p ${REDACTED} registry.example`],
    [`redis-cli -h cache -a ${p} ping`, `redis-cli -h cache -a ${REDACTED} ping`],
  ], [p, chosen]);
  expectKept([
    "curl -u admin https://api.example.test", 'curl -u "$USER:$PASS" https://api.example.test', "curl -u ${USER}:${PASS} https://api.example.test",
    "curl -u <user>:<password> https://api.example.test", "curl https://api.example.test -o out.json", "mysql -u root -p app", "mysql -p$MYSQL_PASS app",
    "docker run --name mysql -p3306:3306 mysql:8", "docker run --name mysql -p127.0.0.1:3306:3306 mysql:8", "sort -u names:values", "use curl; tar -u a:bcdef",
  ]);
});

test("a line of a PostgreSQL password file is redacted, and places in files and addresses are not", () => {
  const rng = seeded(0x00c0ffea);
  const p = mixed(rng, 14);
  expectRedacted([
    [`db.example.test:5432:app:admin:${p}`, `db.example.test:5432:app:admin:${REDACTED}`],
    [`# local\n+*:*:*:postgres:${p}\n`, `# local\n+*:*:*:postgres:${REDACTED}\n`],
    [`echo "localhost:5432:*:app:${p}" >> ~/.pgpass`, `echo "localhost:5432:*:app:${REDACTED}" >> ~/.pgpass`],
  ], [p]);
  expectKept([
    "cli.ts:1200:name:value:other", "src/cli.ts:120:foo:bar:bazqux", "fe80:1234:abcd:ef01:2345", "arn:aws:logs:*:*:log-group:thing", "arn:*:iam:x:role",
    "2026-12-21T10:100:20", "localhost:5432", "at run (index.js:100:20)", "db.example.test:5432:app:admin:$PGPASSWORD",
  ]);
});

test("a key written as adjacent string literals is redacted in every piece", () => {
  const rng = seeded(0x00c0ffeb);
  const live = j("sk", "_live_", mixed(rng, 24));
  const random = mixed(rng, 40);
  const a = live.slice(0, 16), b = live.slice(16);
  const chosen = [j("Sup3r", "S3cret"), j("Pass", "w0rd99")];
  expectRedacted([
    [`const k = "${a}" + "${b}";`, `const k = "${REDACTED}" + "${REDACTED}";`],
    [`k = ("${a}"\n     "${b}")`, `k = ("${REDACTED}"\n     "${REDACTED}")`],
    [`+  '${a}' +\n+  '${b}'`, `+  '${REDACTED}' +\n+  '${REDACTED}'`],
    [`$k = '${a}' . '${b}';`, `$k = '${REDACTED}' . '${REDACTED}';`],
    [`const k = "${live.slice(0, 11)}" + "${live.slice(11, 21)}" + "${live.slice(21)}";`, `const k = "${REDACTED}" + "${REDACTED}" + "${REDACTED}";`],
    [`const k = "${random.slice(0, 20)}" + "${random.slice(20)}";`, `const k = "${REDACTED}" + "${REDACTED}";`],
    [`const password = "${chosen[0]}" + "${chosen[1]}";`, `const password = "${REDACTED}" + "${REDACTED}";`],
  ], [a, b, random.slice(0, 20), random.slice(20), ...chosen]);
  const commit = pick(rng, HEX, 40);
  expectKept([
    'const text = "The request was refused because " + "the workspace is not shared.";', `git diff "${commit}" "${pick(rng, HEX, 40)}"`,
    'const name = "supervision" + "-" + "approval" + "-" + "helper";', "`src/BuildId` `gaeCwtbOu3Bm9oxWMYE`", '["alpha", "beta"]',
  ]);
});

test("a hex literal that a call decodes into bytes is a key, unless a word for a hash stands beside it", () => {
  const rng = seeded(0x00c0ffec);
  const key = pick(rng, HEX, 64);
  expectRedacted([
    [`const k = Buffer.from("${key}", "hex");`, `const k = Buffer.from("${REDACTED}", "hex");`],
    [`k = bytes.fromhex('${key}')`, `k = bytes.fromhex('${REDACTED}')`],
    [`const api = createClient("${key}");`, `const api = createClient("${REDACTED}");`],
  ], [key]);
  expectKept([
    `const digest = Buffer.from("${key}", "hex");`, `expected_sha256 = bytes.fromhex("${key}")`, `const text = Buffer.from("${key}", "utf8");`,
    `run("${key}");`, `git show ${key.slice(0, 40)}`,
  ]);
});

test("an env-style value that starts with a symbol is still the value", () => {
  const rng = seeded(0x00c0ffe7);
  const values = ["*", "&", "(", "<", "|", "{", "["].map((symbol) => [symbol, mixed(rng, 12)].join(""));
  const listed = ["(", mixed(rng, 12)].join("");
  expectRedacted([
    ...values.map((value): [string, string] => [`DB_PASSWORD=${value}`, `DB_PASSWORD=${REDACTED}`]),
    [`export API_TOKEN=${values[4]}`, `export API_TOKEN=${REDACTED}`],
    [`  - POSTGRES_PASSWORD=${listed}`, `  - POSTGRES_PASSWORD=${REDACTED}`],
  ], [...values, listed]);
  // Placeholders, templates, heredocs, empty lists and YAML anchors stay.
  expectKept([
    "API_KEY=<your-key>",
    "For live replan, put `MCP_TOKEN=<random hex>` in `.env.local` and restart the server.",
    "PASSWORD={{ .Values.password }}",
    "TOKENS=()",
    "SECRETS=[]",
    "SECRET=[redacted]",
    "CERT=<<EOF",
    "password: *default_password",
    "auth: &auth_defaults",
    // Object and list literals assigned to constants, as minified bundles write them.
    'var API_KEYS={prod:"abcdef",dev:"x"};',
    'export const DEFAULT_TOKEN_OPTIONS={expiresIn:3600,algorithm:"HS256"};',
    "TOKEN_LIST=[alpha, beta]",
    "e.CONNECTION_TOKEN_CHARS=[...e.HTAB,...e.SP,33,34,35];",
  ]);
});

test("overlapping matches are one redaction, named by the longest match", () => {
  const rng = seeded(0x0ddba11);
  const jwt = byId("jwt-hs256").fragment;
  const provider = byId("anthropic-0").fragment;
  const password = mixed(rng, 16);

  const bearer = redactForEgress(`Authorization: Bearer ${jwt}`);
  assert.equal(bearer.text, `Authorization: Bearer ${REDACTED}`);
  assert.equal(bearer.count, 1);

  const assigned = redactForEgress(`ANTHROPIC_API_KEY=${provider}`);
  assert.equal(assigned.text, `ANTHROPIC_API_KEY=${REDACTED}`);
  assert.deepEqual({ ...assigned.kinds }, { anthropic_key: 1 });

  const url = `postgres://app:${password}@db.example.test:5432/app`;
  const database = redactForEgress(`DATABASE_URL=${url}`);
  assert.equal(database.text, `DATABASE_URL=postgres://app:${REDACTED}@db.example.test:5432/app`);
  assert.deepEqual({ ...database.kinds }, { connection_string: 1 });

  // An address and a password in one value: the whole value goes, with no piece left beside the marker.
  const mailbox = ["ops", "example.org"].join("@");
  const combined = redactForEgress(`SMTP_AUTH=${mailbox}:${password}`);
  assert.equal(combined.text, `SMTP_AUTH=${REDACTED}`);
  assert.equal(combined.count, 1);
  assert.equal(combined.redactedChars, mailbox.length + 1 + password.length);

  // A key block is one redaction even though every line of it looks random.
  const block = byId("pem-openssh-private-key").fragment;
  const pem = redactForEgress(`key:\n${block}\ndone`);
  assert.equal(pem.text, `key:\n${REDACTED}\ndone`);
  assert.deepEqual({ ...pem.kinds }, { private_key: 1 });
  assert.equal(pem.redactedChars, block.length);

  // Two secrets side by side are two redactions.
  const pair = redactForEgress(`${provider} ${jwt}`);
  assert.equal(pair.text, `${REDACTED} ${REDACTED}`);
  assert.equal(pair.count, 2);
  assert.equal(pair.redactedChars, provider.length + jwt.length);

  // A marker that is already in the text is not counted, and a match that touches one swallows it whole.
  const marked = redactForEgress(`first ${REDACTED} then password="${password} ${REDACTED} tail"`);
  assert.equal(marked.text, `first ${REDACTED} then password="${REDACTED}"`);
  assert.equal(marked.count, 1);
  assert.equal(unsound(`first ${REDACTED} then password="${password} ${REDACTED} tail"`, marked), null);
});

test("mostlyRedacted is true only above one half", () => {
  const made = (redactedChars: number, totalChars: number): RedactionReport =>
    ({ text: "", count: redactedChars > 0 ? 1 : 0, redactedChars, totalChars, kinds: {} });
  assert.equal(mostlyRedacted(made(0, 0)), false);
  assert.equal(mostlyRedacted(made(0, 10)), false);
  assert.equal(mostlyRedacted(made(5, 10)), false);
  assert.equal(mostlyRedacted(made(6, 10)), true);
  assert.equal(mostlyRedacted(made(50, 101)), false);
  assert.equal(mostlyRedacted(made(51, 101)), true);
  assert.equal(mostlyRedacted(made(10, 10)), true);

  // The same boundary through the redactor: a 40-character token beside 40 and then 39 plain characters.
  const token = ["gh", "p_", mixed(seeded(0x5ca1ab1e), 36)].join("");
  const filler = " is the planted value in this fixture ok";
  assert.equal(token.length, 40);
  assert.equal(filler.length, 40);
  const half = redactForEgress(token + filler);
  assert.equal(half.text, REDACTED + filler);
  assert.equal(half.redactedChars, 40);
  assert.equal(half.totalChars, 80);
  assert.equal(mostlyRedacted(half), false);
  const over = redactForEgress(token + filler.slice(0, -1));
  assert.equal(over.redactedChars, 40);
  assert.equal(over.totalChars, 79);
  assert.equal(mostlyRedacted(over), true);
  assert.equal(mostlyRedacted(redactForEgress("nothing to see here")), false);
  assert.equal(mostlyRedacted(redactForEgress("")), false);
});

test("a second pass finds nothing, for planted cases and for random mixtures", () => {
  // Every planted case in every carrier is covered by the carrier tests. This is the mixture: fragments, carriers,
  // markers and punctuation glued together with a seeded generator, where secrets land in odd surroundings.
  const rng = seeded(0x1de0907e);
  const noise = [
    REDACTED, "[redact", "ed]", "password=", "token: ", "\"", "'", "`", "://", "@", "\n", " ", "=", ":", "/", "-----", ".",
    "Bearer ", "Basic ", "secret", "?", "#", "&", ";", ",", "(", ")", "{", "}", "\\n", "\\\"", "sk-", "eyJ", "-----BEGIN ",
    "PRIVATE KEY-----", "-----END ", "\t", "\r\n", "AKIA", "user:", "https", "KEY", "_", "+", "\u00e9", "\ud83d\ude00",
  ];
  const failures: string[] = [];
  for (let round = 0; round < 400; round++) {
    const pieces: string[] = [];
    const length = 2 + Math.floor(rng() * 10);
    for (let k = 0; k < length; k++) {
      const roll = rng();
      if (roll < 0.35) pieces.push(corpus[Math.floor(rng() * corpus.length)].fragment);
      else if (roll < 0.45) pieces.push(CARRIERS[Math.floor(rng() * CARRIERS.length)].wrap(corpus[Math.floor(rng() * corpus.length)].fragment));
      else if (roll < 0.55) pieces.push(pick(rng, ALNUM + "+/=_-", 1 + Math.floor(rng() * 60)));
      else pieces.push(noise[Math.floor(rng() * noise.length)]);
    }
    const input = pieces.join("");
    const report = redactForEgress(input);
    const broken = unsound(input, report);
    if (broken !== null) failures.push(`round ${round}: ${broken}`);
    assert.deepEqual(redactForEgress(input), report, "the same input gives the same report");
  }
  assert.deepEqual(failures, []);
});

test("odd input never throws", () => {
  const rng = seeded(0x0bad1dea);
  const token = ["gl", "pat", "-", mixed(rng, 20)].join("");
  const password = mixed(rng, 20);
  const inputs: string[] = [
    "",
    " ",
    "\n\n\n",
    "\u0000\u0001\u0002",
    "\ud800",
    "\udfff\ud800",
    `\ud800password=\udfff${password}\ud800`,
    `${"\ud83d".repeat(1000)}${token}`,
    `token\u0000=\u0000${password}`,
    "=".repeat(5000),
    "password=".repeat(2000),
    `${"x".repeat(300_000)} ${token}`,
    `${" ".repeat(5000)}password = "${password}"`,
    `${"a=b;".repeat(40_000)}password=${password}`,
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----\n",
    "-----END PRIVATE KEY-----",
    "://@://@://@",
    "@@@@.@@@@",
    "eyJ.eyJ.",
    "Bearer ",
    "password:",
    "password=\"",
    "password='''",
    "a".repeat(100_000),
    "\r".repeat(1000),
  ];
  for (const input of inputs) {
    const report = redactForEgress(input);
    assert.equal(unsound(input, report), null, JSON.stringify(input.slice(0, 40)));
  }
  // Secrets at the far end of long lines are still found.
  assert.ok(!redactForEgress(`${"x".repeat(300_000)} ${token}`).text.includes(token));
  assert.ok(!redactForEgress(`${" ".repeat(5000)}password = "${password}"`).text.includes(password));
  assert.ok(!redactForEgress(`${"a=b;".repeat(40_000)}password=${password}`).text.includes(password));
  assert.ok(!redactForEgress(`\ud800password=\udfff${password}\ud800`).text.includes(password.slice(1)));

  // A caller that passes something else still gets a report.
  for (const value of [undefined, null, 42, {}, []]) {
    const report = redactForEgress(value as unknown as string);
    assert.equal(typeof report.text, "string");
    assert.equal(report.totalChars, report.text.length - report.count * REDACTED.length + report.redactedChars);
  }
});

test("512 KB is scanned well inside the time limit, hostile shapes included", (t) => {
  const code = sourceFiles(ENGINE_DIR).map((file) => fs.readFileSync(file, "utf8")).join("\n");
  let realistic = "";
  for (let k = 0; realistic.length < INPUT_LIMIT; k++) {
    const from = (k * 4096) % Math.max(1, code.length - 4096);
    realistic += `${code.slice(from, from + 4096)}\n${CARRIERS[k % CARRIERS.length].wrap(corpus[k % corpus.length].fragment)}`;
  }
  realistic = realistic.slice(0, INPUT_LIMIT);
  const fill = (unit: string): string => unit.repeat(Math.ceil(INPUT_LIMIT / unit.length)).slice(0, INPUT_LIMIT);
  // Each of these repeats the prefix some detector looks for, so a detector that rescans would go quadratic.
  const shapes: [string, string][] = [
    ["source with planted secrets", realistic],
    ["one unbroken base64 line", fill("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456789+/")],
    ["one unbroken letter", fill("a")],
    ["key and separator", fill("password=")],
    ["key and open quote", fill("password: \"")],
    ["key characters only", fill("token.token_token-")],
    ["at signs", fill("a@a.")],
    ["scheme separators", fill("http://a:")],
    ["key block headers", fill("-----BEGIN PRIVATE KEY-----")],
    ["key block with no end", `-----BEGIN PRIVATE KEY-----\n${fill("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo\n")}`],
    ["token prefixes", fill("eyJhbGci.eyJ sk- xoxb- AKIA SG. Bearer ")],
    ["markers", fill(`${REDACTED}password=${REDACTED}x `)],
    ["slashes", fill("ab/")],
    ["lone surrogates", fill("\ud800")],
    ["XML elements", fill("<password>abc123</password><password>")],
    ["XML key attributes", fill('<add key="password" value="')],
    ["connection-string fields", fill("Server=a;Password=bcd;")],
    ["quoted hex", fill(`"${"0123456789abcdef".repeat(4).split("").reverse().join("")}" `)],
    ["long key names", fill(`${"a_".repeat(200)}password=abc123 `)],
    ["curl words", fill("curl ")],
    ["curl options", fill("curl -u a:")],
    ["password file fields", fill("a:5432:b:c:")],
    ["short literals side by side", fill('"ab" + ')],
    ["quotes and blanks", fill(`"a"${" ".repeat(150)}`)],
    ["pass and nothing", fill("pass: ")],
    ["reference pieces", fill("password=\"#{${{a}{}%s<%$(\"\n")],
  ];
  redactForEgress(realistic.slice(0, 64 * 1024)); // Warm the code paths so the first measurement is not compile time.
  for (const [name, input] of shapes) {
    assert.ok(input.length >= INPUT_LIMIT);
    const started = performance.now();
    const report = redactForEgress(input);
    const elapsed = performance.now() - started;
    t.diagnostic(`${name}: ${elapsed.toFixed(1)} ms for ${input.length} characters, ${report.count} redactions`);
    assert.ok(elapsed < 1500, `${name} took ${elapsed.toFixed(0)} ms`);
    assert.ok(report.kinds.fallback === undefined, `${name} fell back to redacting everything`);
    assert.equal(report.totalChars, input.length);
  }
});

test("YAML block scalars and next-line indented scalars redact sensitive values without eating nested mappings", () => {
  const rng = seeded(0x7a310001);
  const s1 = mixed(rng, 16);
  const s2 = mixed(rng, 16);
  const s3 = mixed(rng, 16);
  const s4 = mixed(rng, 16);
  const yaml = [
    "service:",
    "  api_key: |-",
    `    ${s1}`,
    `    ${s2}`,
    "  db_password: >",
    `    ${s3}`,
    "  client_secret:",
    `    ${s4}`,
    "  auth:",
    "    username: alice",
    "    items:",
    "      - one",
    "  public_name: demo",
    "",
  ].join("\n");
  const rep = redactForEgress(yaml);
  for (const secret of [s1, s2, s3, s4]) assert.equal(survivor(secret, rep.text), null, `secret leaked: ${secret}`);
  assert.ok(rep.text.includes("username: alice"), "nested mapping preserved");
  assert.ok(rep.text.includes("- one"), "YAML sequence item preserved");
  assert.ok(rep.text.includes("public_name: demo"), "sibling key preserved");
  assert.equal(unsound(yaml, rep), null);

  // Quoted next-line indented value.
  const qYaml = `token:\n  "${s1}"\nnext: ok\n`;
  const qRep = redactForEgress(qYaml);
  assert.equal(qRep.text, `token:\n  "${REDACTED}"\nnext: ok\n`);
  assert.equal(unsound(qYaml, qRep), null);
});

test("URL-encoded base64 signatures, sig/signature keys, new KEY_QUALIFIERS, uppercase BEARER/BASIC, and slash-prefixed secrets are redacted", () => {
  const rng = seeded(0x7a310002);
  const urlSig = `${mixed(rng, 10)}%2F${mixed(rng, 10)}%2B${mixed(rng, 10)}%3D%3D`;
  const urlWithSigKey = `https://storage.example.test/blob?sv=2024-01-01&sig=${urlSig}&se=2026-01-01`;
  const sigRep = redactForEgress(urlWithSigKey);
  assert.equal(sigRep.text, `https://storage.example.test/blob?sv=2024-01-01&sig=${REDACTED}&se=2026-01-01`);
  assert.equal(unsound(urlWithSigKey, sigRep), null);

  // Standalone URL-encoded high-entropy signature without a sensitive key name.
  const bareUrlSig = `https://cdn.example.test/file?x=${urlSig}&v=1`;
  const bareSigRep = redactForEgress(bareUrlSig);
  assert.equal(bareSigRep.text, `https://cdn.example.test/file?x=${REDACTED}&v=1`);
  assert.equal(unsound(bareUrlSig, bareSigRep), null);

  // X-Amz-Signature and webhook_signature.
  const sigVal = mixed(rng, 18);
  assert.equal(redactForEgress(`X-Amz-Signature=${sigVal}`).text, `X-Amz-Signature=${REDACTED}`);
  assert.equal(redactForEgress(`webhook_signature: "${sigVal}"`).text, `webhook_signature: "${REDACTED}"`);

  // New KEY_QUALIFIERS.
  for (const q of ["session", "jwt", "hmac", "cookie", "webhook", "client", "admin", "license", "openai", "stripe"]) {
    const val = mixed(rng, 16);
    const input = `${q}_key=${val}`;
    const rep = redactForEgress(input);
    assert.equal(rep.text, `${q}_key=${REDACTED}`, `${q}_key must be redacted`);
    assert.equal(unsound(input, rep), null);
  }

  // Uppercase BEARER and BASIC hints and case-insensitive matching.
  const bTok = mixed(rng, 24);
  assert.equal(redactForEgress(`Authorization: BEARER ${bTok}`).text, `Authorization: BEARER ${REDACTED}`);
  const basicCred = Buffer.from(`user:${mixed(rng, 14)}`).toString("base64");
  assert.equal(redactForEgress(`Authorization: BASIC ${basicCred}`).text, `Authorization: BASIC ${REDACTED}`);

  // Tightened PATH_VALUE: secrets starting with '/' are redacted while real filesystem paths stay intact.
  const slashLong = `/${mixed(rng, 28)}`;
  const slashShort = `/${mixed(rng, 12)}`;
  assert.equal(redactForEgress(`API_SECRET=${slashLong}`).text, `API_SECRET=${REDACTED}`);
  assert.equal(redactForEgress(`DB_PASSWORD=${slashShort}`).text, `DB_PASSWORD=${REDACTED}`);
  assert.equal(redactForEgress("SSL_KEY=/etc/ssl/certs/ca.pem").text, "SSL_KEY=/etc/ssl/certs/ca.pem");
  assert.equal(redactForEgress("AUTH_KEY=/usr/local/share/app/config.json").text, "AUTH_KEY=/usr/local/share/app/config.json");
});
