#!/bin/bash
# Exercise an archived release without exposing any real provider.
set -euo pipefail
src=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export npm_config_cache=${npm_config_cache:-$HOME/.npm} npm_config_offline=true
export HOME="$work/test home" XDG_CONFIG_HOME=relative XDG_CACHE_HOME=relative
export XDG_DATA_HOME="$HOME/user data" XDG_STATE_HOME="$HOME/user state"
export CODEX_HOME="$HOME/.codex" CLAUDE_CONFIG_DIR="$HOME/.claude" DAKAR_BIN_HOME="$HOME/.local/bin"
export PATH="$DAKAR_BIN_HOME:$work/fake:$PATH" DAKAR_SKIP_CONTEXT_WARMUP=1
export CALLS="$work/log" FAIL_IDS='^$'
unset OPENAI_API_KEY DAKAR_LANGUAGE_SKILLS_DIR
mkdir -p "$work/fake" "$HOME/.config/dakar" "$work/repo" "$work/source"
cp "$src/tests/fixtures/checkpoint/pi" "$work/fake/pi"
sed -i '/const s=/i fs.appendFileSync(process.env.CALLS,JSON.stringify([process.argv,process.cwd(),process.env.CARGO_TARGET_DIR,process.env.PI_CODING_AGENT_DIR])+"\\n");fs.mkdirSync(process.env.CARGO_TARGET_DIR,{recursive:true});fs.writeFileSync(process.env.CARGO_TARGET_DIR+"/product","fixture");fs.accessSync(process.env.PI_CODING_AGENT_DIR+"/extensions/flex-tier.ts")' "$work/fake/pi"
git ls-files -z -- bin scripts src workflows examples schemas skills adapters odw.config.json package.json package-lock.json install.sh | tar --null -T - -cf - | tar -C "$work/source" -xf -
cd "$work/source"
git init -q -b main
git add .
git -c user.name=Test -c user.email=test@example.invalid commit -qm fixture
./install.sh --standalone --profile luna6 --codex --claude &
first=$!
./install.sh --standalone --profile luna6 &
second=$!
wait "$first"
wait "$second"
active="$XDG_DATA_HOME/dakar/current"
original=$(realpath "$active")
test -r "$CODEX_HOME/skills/dakar-review/SKILL.md"
test -r "$CLAUDE_CONFIG_DIR/skills/dakar-review/SKILL.md"
test -z "$(find "$original" -type l -lname '/*')"
for lang in rust python typescript; do
  router="$XDG_DATA_HOME/dakar/language-skills/$lang-router"
  mkdir -p "$router"
  echo "fixture-$lang-router" > "$router/SKILL.md"
done
sed -i '/^const id=/a if (s.includes("fixture-python-router") !== Boolean(id) || /fixture-(rust|typescript)-router/.test(s)) throw Error("unexpected router selection")' "$work/fake/pi"
cd "$work/repo"
git init -q -b main
git remote add origin https://example.invalid/fixtures/install.git
git -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm base
git switch -qc change
echo 'x=1' > change.py
git add .
git -c user.name=Test -c user.email=test@example.invalid commit -qm topic
mv "$work/source" "$work/hidden"
dakar-review --help > /dev/null
dakar-review --inspect | grep luna6
dakar-review --dry-run --base main > "$work/dry"
dakar-review --base main > "$work/result" &
review=$!
dakar-review --base main --state-root "$work/other" > "$work/other.json" &
other=$!
(cd "$work/hidden"; npm_config_cache="$work/empty" ./install.sh --standalone --profile default && exit 1; exit 0)
test "$(realpath "$active")" = "$original"
(cd "$work/hidden"; ./install.sh --standalone --profile default)
wait "$review"
wait "$other"
dakar-review --rollback
test "$(realpath "$active")" = "$original"
python3 - "$work" <<'PY'
import json, os, pathlib, sys
work = pathlib.Path(sys.argv[1])
state = pathlib.Path(os.environ["XDG_STATE_HOME"]) / "dakar"
for file in ("result", "other.json"):
    result = json.loads((work/file).read_text())
    assert result["ok"] and result["recorded"]["ok"] and len(result["findings"]) == 1
    assert result["metrics"]["completedTaskCount"] == result["metrics"]["requiredShards"] == 1
    assert [x["model"] for x in result["metrics"]["ledger"]] == ["gpt-6-luna", "gpt-6.1-terra"]
    assert "df12-code-review.yaml" in result["config"]
    assert pathlib.Path(result["stateFile"]).exists()
calls = [json.loads(x) for x in (work/"log").read_text().splitlines() if x.startswith("[")]
assert len(calls) == 4 and len({x[2] for x in calls}) == 2
for argv, cwd, target, pi in calls:
    assert "high" in argv and ("gpt-6-luna" in argv or "gpt-6.1-terra" in argv)
    assert pathlib.Path(target, "product").is_file()
    for name in (target, pi, cwd):
        assert pathlib.Path(name).is_relative_to(state), name
PY
touch "$HOME/.config/dakar/keep" "$DAKAR_BIN_HOME/unrelated"
dakar-review --uninstall
test ! -L "$DAKAR_BIN_HOME/dakar-review"
test -e "$HOME/.config/dakar/keep" && test -e "$DAKAR_BIN_HOME/unrelated"
test -d "$XDG_STATE_HOME/dakar/fixtures"
