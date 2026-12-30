#!/bin/bash
# Run a fully offline mixed-language probe against a disposable Git fixture.
set -euo pipefail
src=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo="$work/original checkout"
git init -q -b main "$repo"
cd "$repo"
git config user.name Test
git config user.email test@example.invalid
git remote add origin https://example.invalid/fixtures/mixed.git
git commit --allow-empty -qm base
git switch -qc topic
mkdir -p rust/src python app/local
printf '[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n' > rust/Cargo.toml
echo 'fn main() {}' >rust/src/main.rs
cat >rust/build.rs <<'RS'
fn main() {
    assert!(std::env::var("OPENAI_API_KEY").is_err());
    std::fs::write(std::env::var("OUT_DIR").unwrap()+"/generated.txt", "ready").unwrap();
}
RS
(cd rust; cargo generate-lockfile --offline)
printf '[project]\nname="fixture"\nversion="0.1.0"\nrequires-python=">=3.11"\n' >python/pyproject.toml
(cd python; uv lock --offline --python /usr/bin/python3)
echo '{"name":"demo","version":"1.0.0","dependencies":{"local":"file:local"},"scripts":{"build":"node build.cjs"}}' >app/package.json
echo '{"name":"local","version":"1.0.0","main":"index.js"}' >app/local/package.json
echo 'module.exports=42' >app/local/index.js
echo 'if(process.env.OPENAI_API_KEY || require("local")!==42) process.exit(1);require("fs").writeFileSync("generated","ready")' >app/build.cjs
(cd app; npm install --offline --package-lock-only --ignore-scripts --no-audit)
git add .
git commit -qm 'mixed fixture'
base=$(git rev-parse main)
probe() {
  OPENAI_API_KEY=fixture python3 "$src/scripts/prepare-tools.py" "$repo" "$base" "$(git rev-parse HEAD)" "$work/state"
}
cold=$(probe)
echo "$cold"
root=$(jq -er '.root' <<<"$cold")
test -e "$root/app/generated"
test -L "$root/app/node_modules/local"
test -f "$root/rust/target/debug/fixture"
"$root/python/.venv/bin/python" -I -c 'import sys;assert sys.prefix != sys.base_prefix'
warm=$(probe)
echo "$warm"
jq -e '.ready and .cacheHit and (.projects|length == 3) and all(.projects[]; .workers == 2)' <<<"$warm"
test "$root" = "$(jq -r .root <<<"$warm")"
test -z "$(git status --porcelain)"
rm "$root/app/generated"
probe | jq -e '.ready and (.cacheHit == false)'
git rm -q rust/Cargo.lock
git commit -qm 'missing lock'
probe | jq -e '.ready == false and .cacheHit == false and any(.projects[]; (.error // "") | startswith("Missing Cargo.lock"))'
export PATH="$src/tests/fixtures/checkpoint:$PATH" DAKAR_SKIP_CONTEXT_WARMUP=1 CALLS="$work/calls" FAIL_IDS='^$'
if node "$src/bin/dakar-review.mjs" --base main --state-root "$work/state" --prepare-tools required >"$work/status"; then
  exit 1
fi
jq -e '.stage == "preparation" and .preparation.degraded' "$work/status"
test ! -e "$CALLS"
