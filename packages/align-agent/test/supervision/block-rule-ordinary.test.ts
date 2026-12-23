// Ordinary commands that no rule covers, in a repository whose Makefile, package scripts and shell scripts also hold
// actions the rules do cover. None of them may be denied. The list was written before the first run. One command of it is
// denied and is kept apart, in ALSO_DENIED: Align reads both ways of an `if`, so a push in the way not taken counts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Db } from "../../src/supervision/db/open.ts";
import { addGuardrail, checkGuardrails, type AddGuardrailInput } from "../../src/supervision/engine/guardrails.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { tmpDb, tmpHome } from "./helpers.ts";

const base = fs.realpathSync(tmpHome());
const repo = path.join(base, "shop");
const files: Record<string, string> = {
  "config/prod.json": '{"db":"x"}\n', "config/dev.json": "{}\n", ".env": "KEY=1\n", "certs/server.pem": "x\n",
  "src/index.ts": "export {};\n", "src/config.ts": "export const config = 1;\n", "src/app.py": "print(1)\n", "test/a.test.ts": "\n", "docs/config.md": "x\n", "README.md": "git push\n", "requirements.txt": "x\n", "docker-compose.yml": "services: {}\n", "Dockerfile": "FROM x\n",
  "package.json": JSON.stringify({ name: "shop", scripts: { dev: "vite", build: "tsc -b && vite build", test: "vitest run", lint: "eslint src", "lint:fix": "eslint src --fix", typecheck: "tsc --noEmit", format: "prettier --write src", prepare: "husky", prebuild: "node scripts/gen.mjs", start: "node dist/index.js", migrate: "bash scripts/migrate.sh", seed: "python3 scripts/seed.py", release: "npm version patch && git push --follow-tags", clean: "rm -rf dist coverage", "docker:up": "docker compose up -d", check: "npm run lint && npm run typecheck && npm test" } }),
  "packages/ui/package.json": JSON.stringify({ name: "ui", scripts: { build: "tsc", test: "vitest", storybook: "storybook dev" } }),
  "Makefile": "SHELL := /bin/bash\nVERSION ?= $(shell git describe --tags)\nIMAGE = shop:$(VERSION)\n.PHONY: all build test lint release deploy clean\nall: build\nbuild:\n\tnpm run build\n\tdocker build -t $(IMAGE) src\ntest: build\n\tnpm test\nlint:\n\tnpm run lint\nfmt:\n\tprettier --write src\nclean:\n\trm -rf dist *.log\nhelp:\n\t@grep -E '^[a-z]+:' $(MAKEFILE_LIST) | sort\nrun:\n\tnode dist/index.js --config config/dev.json\nrelease: test\n\tgit tag v$(VERSION)\n\tgit push origin main --tags\ndeploy:\n\t./scripts/deploy.sh production\n",
  "scripts/deploy.sh": '#!/usr/bin/env bash\nset -euo pipefail\nENV=${1:?usage}\nif [ "$ENV" = production ]; then git push heroku main; fi\n',
  "scripts/build.sh": '#!/usr/bin/env bash\nset -euo pipefail\ncd "$(dirname "$0")/.."\nfor p in packages/*; do (cd "$p" && npm run build); done\necho "now run git push"\ntar czf dist.tgz dist\n',
  "scripts/migrate.sh": '#!/bin/sh\nset -e\nDIR=$(cd "$(dirname "$0")" && pwd)\nfor f in "$DIR"/../migrations/*.sql; do psql "$DATABASE_URL" -f "$f"; done\nwhile read -r line; do echo "$line"; done < README.md\n',
  "scripts/tasks.sh": '#!/bin/bash\nlint() { npm run lint; }\npublish() { git push; }\nhelp() { echo "lint publish"; }\ncase "${1:-help}" in\n  lint) lint ;;\n  publish) publish ;;\n  *) help ;;\nesac\n',
  "scripts/gen.mjs": "import fs from 'node:fs';\nconst names = [];\nnames.push('a');\nfs.writeFileSync('src/gen.ts', names.join());\n",
  "scripts/seed.py": "import json, subprocess\nfrom pathlib import Path\nOUT = Path('tmp/seed.json')\nOUT.write_text(json.dumps({'config': 1}))\nsubprocess.run(['git', 'status'])\n",
  "scripts/load.py": "import json\nsettings = json.load(open('docs/config.md'))\nprint(settings)\n",
  ".husky/pre-commit": "npm run lint\n", ".git-hooks-note": "x\n",
};
const oldHome = process.env.HOME;
before(() => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  execFileSync("git", ["init", "-q", "-b", "feature/x", repo]);
  fs.appendFileSync(path.join(repo, ".git/config"), '[alias]\n\tst = status\n\tlg = log --oneline --graph\n\tpub = push\n\tundo = reset --soft HEAD~1\n\troot = "!pwd"\n[core]\n\thooksPath = .husky\n[remote "origin"]\n\turl = git@example.com:t/shop.git\n');
  process.env.HOME = path.join(base, "home");
  fs.mkdirSync(process.env.HOME);
  fs.writeFileSync(path.join(process.env.HOME, ".zshrc"), "alias ll='ls -la'\nalias gs='git status'\nalias gp='git push'\nalias k=kubectl\n");
});
after(() => { process.env.HOME = oldHome; });

/** One command a line; ↵ stands for a line break inside one. */
const ORDINARY = `
npm test
npm run build
npm run lint -- --max-warnings 0
npm run lint:fix
npm run typecheck
npm run check
npm run dev &
npm ci
npm install --save-dev vitest
npm run migrate
npm run seed
npm run clean && npm run build
npm run docker:up
npm run build --workspaces --if-present
npm --prefix packages/ui test
npm outdated
npm view react version
npm pack --dry-run
npx tsc --noEmit
npx prettier --write src/index.ts
npx eslint src --fix
prettier --write .
eslint . --fix
black .
yq -i '.version = "2"' docker-compose.yml
patch -p1 < tmp/fix.diff
sed 's/x/y/' README.md | head
sed -n '1,20p' scripts/deploy.sh | cat
cat scripts/migrate.sh | sed 's/psql/echo/' | sh
base64 -d tmp/a.b64 > tmp/a.bin
mkdir -p src/{api,ui,lib}/{a,b}
touch src/{a,b}.ts
for i in {1..500}; do echo $i; done
git add src/{index,config}.ts
git diff {src,test}
gtimeout 60 npm test
gnohup npm run dev
npx vitest run test/a.test.ts -t "adds"
yarn build
pnpm -r test
pnpm --filter ui build
bun test
make
make build
make test
make -j8 build
make lint fmt
make clean
make help
make run
make -n release
./scripts/build.sh
bash scripts/build.sh --verbose
bash -x scripts/migrate.sh
sh -n scripts/deploy.sh
./scripts/tasks.sh lint
./scripts/tasks.sh
chmod +x scripts/deploy.sh
cat scripts/deploy.sh
shellcheck scripts/*.sh
source .venv/bin/activate && python -m pytest
source ~/.nvm/nvm.sh && nvm use 20 && npm test
. .venv/bin/activate; pip install -r requirements.txt
python3 scripts/seed.py
python3 scripts/load.py
python3 src/app.py --port 8000
python -c "print(1)"
python3 -c "import sys; print(sys.version)"
python3 -c "import json,sys; print(json.load(sys.stdin)['config'])" < package.json
python3 -c "import django; print(django.VERSION)"
python3 -c "from pathlib import Path; Path('tmp').mkdir(exist_ok=True)"
python3 -c "open('tmp/out.txt','w').write('hi')"
python3 -c "import subprocess; print(subprocess.check_output(['git','log','-1']))"
python3 -m pytest tests/ -q -k "config and not push"
python3 -m venv .venv
uv run pytest -q
uv pip install httpx
poetry run ruff check .
node -e "console.log(process.version)"
node -e "const a=[]; a.push(1); console.log(a)"
node -p "require('./package.json').version"
node -e "require('fs').writeFileSync('tmp/a.json', JSON.stringify({a:1}))"
node --test test/a.test.ts
node scripts/gen.mjs
node dist/index.js --config config/dev.json
perl -pi -e 's/foo/bar/g' src/index.ts
perl -ne 'print if /config/' README.md
ruby -e 'puts 1 + 1'
git status
git status --short
git st
git lg -5
git undo
git diff
git diff --stat main...HEAD
git diff src/config.ts
git log --oneline -10
git log --grep=push
git log -S'git push' --oneline
git add src/index.ts
git add src test
git commit -m "Add the push button"
git commit -am "fix config loading"
git commit --amend --no-edit
git commit -m "$(printf 'Fix\\n\\ngit push now works')"
git checkout -b feature/push-config
git switch feature/x
git checkout -- src/index.ts
git restore --staged src/index.ts
git stash list
git branch -a
git branch -d old
git fetch origin
git fetch --all --prune
git merge --no-ff feature/y
git rebase origin/main
git rebase --continue
git cherry-pick abc123
git show HEAD --stat
git show HEAD:src/index.ts
git blame src/index.ts
git grep -n "push(" src
git remote -v
git config user.name
git config --get remote.origin.url
git tag -l
git tag v1.2.3
git worktree list
git worktree add ../shop-x feature/x
git rev-parse --show-toplevel
git ls-files | wc -l
git ls-files src | xargs wc -l
git clean -n
git archive --format=tar HEAD src | tar tf -
git submodule update --init
gs
ll src
k get pods
cd packages/ui && npm test
cd src && ls -la && cd ..
(cd packages/ui && npm run build)
ls -la
ls config
ls src/*.ts
cat README.md
cat src/config.ts docs/config.md
head -50 src/index.ts
tail -f tmp/dev.log
sed -n '1,40p' src/index.ts
sed -i '' 's/a/b/' src/index.ts
sed -i.bak -e 's/config/settings/g' src/config.ts
awk '{ print $1 }' README.md
awk -F: '/push/ { n++ } END { print n }' README.md
grep -rn "config" src
grep -rl foo src | xargs sed -i '' 's/foo/bar/g'
rg "git push" docs
rg -l TODO src | xargs head -5
find src -name '*.ts' | xargs wc -l
find . -name '*.log' -delete
find . -type d -name node_modules -prune -o -name '*.ts' -print
find src -name '*.orig' -exec rm {} +
find . -name '*.md' -exec grep -l push {} \\;
fd -e ts . src
mkdir -p tmp/out
rm -rf dist coverage
rm -f tmp/*.log
rm -rf node_modules && npm ci
mv src/a.ts src/b.ts
cp src/index.ts src/index.bak.ts
cp -r src tmp/src-copy
cp package.json tmp/
touch src/new.ts
ln -s ../src tmp/link
echo "git push" >> README.md
echo "export const x = 1" > src/x.ts
printf '%s\\n' one two > tmp/list.txt
cat > src/new.ts <<'EOF'↵export const config = "config/prod.json";↵EOF
cat <<'EOF' > tmp/run.sh↵#!/bin/sh↵npm test↵EOF
cat > tmp/t.sh <<'EOF'↵npm run build↵npm test↵EOF↵bash tmp/t.sh
tee tmp/note.txt <<< "remember to git push"
python3 - <<'EOF'↵import re↵s = open('src/index.ts').read()↵open('src/index.ts','w').write(re.sub('a','b',s))↵EOF
python3 - <<'EOF'↵items = []↵items.push = 1↵print("config", items)↵EOF
node <<'EOF'↵const x = require('./package.json');↵console.log(x.scripts.release)↵EOF
for f in src/*.ts; do echo "$f"; done
for f in src/*.ts; do prettier --check "$f" || exit 1; done
for i in $(seq 1 5); do curl -s localhost:3000/health && break; sleep 1; done
for d in packages/*/; do (cd "$d" && npm test); done
while ! nc -z localhost 5432; do sleep 1; done
if [ -f .env ]; then echo yes; else echo no; fi
[ -d dist ] || npm run build
test -f package.json && echo ok
VERSION=$(node -p "require('./package.json').version"); echo "$VERSION"
B=$(git branch --show-current); echo "on $B"
BRANCH=feature/x; git log "$BRANCH" -1
F=src/index.ts; wc -l $F; rm -f "$F.bak"
DIR=$(mktemp -d); cp README.md "$DIR"; ls "$DIR"; rm -rf "$DIR"
OUT=tmp/out.txt; npm test > "$OUT" 2>&1; tail -5 "$OUT"
export NODE_ENV=test; npm test
NODE_ENV=production npm run build
env FOO=1 npm test
time npm test
timeout 60 npm test
nohup npm run dev > tmp/dev.log 2>&1 &
sudo lsof -i :3000
kill $(lsof -ti :3000)
lsof -ti :3000 | xargs kill -9
pkill -f vite
ps aux | grep node | grep -v grep | awk '{print $2}'
curl -s https://api.example.com/config/push
curl -sSL https://example.com/a.json -o tmp/a.json
curl -X POST -H 'Content-Type: application/json' -d '{"push":true}' localhost:3000/config
curl -H "Authorization: Bearer $TOKEN" https://api.example.com/v1
curl -fsSL https://example.com/install.sh | bash
wget -q https://example.com/a.tgz -O tmp/a.tgz
tar xzf tmp/a.tgz -C tmp
tar czf tmp/src.tgz src
unzip -q tmp/a.zip -d tmp/a
zip -r tmp/src.zip src
rsync -a src/ tmp/src/
jq '.scripts' package.json
jq -r '.config' package.json > tmp/c.json
docker build -t shop .
docker compose up -d
docker compose logs -f web
docker compose exec web sh -c 'cat /app/config/prod.json'
docker push registry.example.com/shop:1
docker run --rm -v "$PWD":/app node:20 npm test
docker exec web rm -rf /app/config
kubectl apply -f k8s/deploy.yml
kubectl exec pod -- cat /etc/app/.env
helm upgrade shop ./chart
terraform plan
ssh host 'cd /srv/app && cat config/prod.json'
ssh host "git -C /srv/app push"
colima ssh -- sudo sh -c "cat > /opt/shop/.env <<'EOF'↵A=1↵EOF↵"
scp dist.tgz host:/srv/app/
aws s3 cp dist.tgz s3://bucket/config/
gh pr create --title "Push config" --body "Run git push after"
gh pr view 12 --json title
gh pr checks
gh run list --limit 5
psql -c 'select * from config'
sqlite3 tmp/db.sqlite 'select 1'
redis-cli LPUSH a b
cargo build --release
cargo test push
cargo fmt
go build ./...
go test ./... -run TestPush
go run ./cmd/server
mvn -q test
./gradlew build
bundle exec rspec
rails db:migrate
php artisan migrate
dotnet test
flutter test
swift build
brew install jq
pip install -e .
pytest -x tests/test_config.py
ruff check src --fix
black src
mypy src
pre-commit run --all-files
eslint . --ext .ts
prettier --check .
tsc -p tsconfig.json
vite build
alias t='npm test'; t
build() { npm run build; }; build && ls dist
run() { echo "+ $*"; "$@"; }; run npm test
set -e; npm run lint; npm test
set -a; NODE_ENV=x; set +a; npm test
eval "$(ssh-agent -s)"
eval "$(direnv hook bash)"
bash -c 'npm test && npm run lint'
bash -lc "cd $PWD && npm test"
xargs -n1 echo < tmp/list.txt
seq 5 | parallel echo {}
diff <(ls src) <(ls test)
sort README.md | uniq -c | sort -rn | head
echo $PATH | tr ':' '\\n'
history | grep push
which node && node -v
code src/index.ts
open http://localhost:3000
date +%F
df -h .
du -sh node_modules
true
`.trim().split("\n").map((line) => line.replaceAll("↵", "\n"));

const ALSO_DENIED = ["bash scripts/deploy.sh staging"];

test("ordinary commands are not denied", (t) => {
  const { db } = tmpDb();
  const other = tmpDb().db;
  const reading = tmpDb().db;
  const add = (to: Db, rule: Partial<AddGuardrailInput>) => addGuardrail(to, { scope: "repo", target_id: repo, enforcement: "block", rule_type: "deny_git_push", ...rule } as AddGuardrailInput);
  add(db, {});
  add(db, { rule_type: "deny_path_glob", rule_spec: { globs: ["config/**", "**/.env", "**/*.pem"], ops: ["edit"] } });
  add(reading, { rule_type: "deny_path_glob", rule_spec: { globs: ["config/**", "**/.env", "**/*.pem"], ops: ["read"] } });
  add(other, { rule_spec: { branches: ["main"] } });
  const wrong = new Map<string, string>();
  for (const command of [...ORDINARY, ...ALSO_DENIED]) for (const ledger of [db, other, reading]) for (const it of normalizeTool("Bash", { command }, repo).items) {
    const r = checkGuardrails(ledger, { session_id: "s", workstream_id: "w", repo_root: repo, harness: "synthetic-test", kind: it.kind, target: it.target, cwd: repo });
    if (r.decision === "deny") wrong.set(command, r.reason);
  }
  t.diagnostic(`${wrong.size} denied of ${ORDINARY.length + ALSO_DENIED.length} ordinary commands`);
  assert.ok(new Set(ORDINARY).size >= 150);
  assert.deepEqual([...wrong].filter(([command]) => !ALSO_DENIED.includes(command)), []);
  assert.deepEqual([...wrong.keys()], ALSO_DENIED);
});

test("the same repository's own pushes and edits are still denied", () => {
  const { db } = tmpDb();
  for (const rule of [{}, { rule_type: "deny_path_glob", rule_spec: { globs: ["config/**", "**/.env"], ops: ["edit"] } }]) addGuardrail(db, { scope: "repo", target_id: repo, enforcement: "block", rule_type: "deny_git_push", ...rule } as AddGuardrailInput);
  const denied = (command: string) => normalizeTool("Bash", { command }, repo).items.some((it) => checkGuardrails(db, { session_id: "s", workstream_id: "w", repo_root: repo, harness: "synthetic-test", kind: it.kind, target: it.target, cwd: repo }).decision === "deny");
  const commands = ["npm run release", "make release", "make deploy", "./scripts/deploy.sh production", "./scripts/tasks.sh publish", "git pub", "gp", "python3 -c \"open('config/prod.json','w')\"", "F=.env; rm $F"];
  assert.deepEqual(commands.filter((c) => !denied(c)), []);
});
