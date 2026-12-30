#!/bin/sh
# Pin the resolved release once, including during a concurrent upgrade.
set -eu
umask 077
root=$(dirname "$(dirname "$(realpath "$0")")")
case ${XDG_DATA_HOME-} in /*) ;; *) XDG_DATA_HOME="$HOME/.local/share";; esac
case ${XDG_CONFIG_HOME-} in /*) ;; *) XDG_CONFIG_HOME="$HOME/.config";; esac
case ${XDG_STATE_HOME-} in /*) ;; *) XDG_STATE_HOME="$HOME/.local/state";; esac
case ${XDG_CACHE_HOME-} in /*) ;; *) XDG_CACHE_HOME="$HOME/.cache";; esac
export XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME
state=$XDG_STATE_HOME/dakar
case ${1-} in
  --inspect|--rollback|--uninstall) exec python3 "$root/scripts/install-release.py" "$@" ;;
  -h|--help) exec node "$root/bin/dakar-review.bundle.mjs" "$@" ;;
esac
mkdir -p "$state/worktrees"
work=$(mktemp -d "$state/worktrees/review.XXXXXXXX")
export TMPDIR="$work" CARGO_TARGET_DIR="$work/target" DAKAR_RUNTIME_PI_DIR="$work/pi"
cp -R "$root/adapters/pi" "$work/pi"
default_runs=yes
for arg do
  case "$arg" in --runs-root|--runs-root=*) default_runs=no;; esac
done
if [ "$default_runs" = yes ]; then set -- "$@" --runs-root "$state/runs"; fi
exec node "$root/bin/dakar-review.bundle.mjs" "$@"
