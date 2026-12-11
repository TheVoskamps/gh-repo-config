#!/usr/bin/env bash
#
# test-auto-rebase-lockfile-regen.sh
#
# Shipped byte-for-byte by this repo's converger (src/converge/files.ts's
# VERBATIM_SCRIPTS) into the target repo at
# .github/scripts/test-auto-rebase-lockfile-regen.sh. It has NO
# placeholders.
#
# Self-test for .github/scripts/auto-rebase-lockfile-regen.sh. Builds
# throwaway git repos under a temp dir and FAKE `npm` and `pnpm`
# binaries (so no registry, no network) that simulate the states the
# regen script must distinguish:
#   - in-sync:    the replay (`npm ci` / `pnpm install --frozen-lockfile`)
#     exits 0.
#   - fixable desync: the replay exits non-zero with the lockfile-out-of-
#     sync signature, and the regen (`npm install --package-lock-only` /
#     `pnpm install --lockfile-only`) makes a subsequent replay pass.
#   - unfixable:  the replay fails with the desync signature, but even
#     after a regen it still fails (an unsatisfiable manifest); OR the
#     replay fails for a reason that is NOT the desync signature; OR
#     the nearest `packageManager` pins a pnpm version other than the
#     installed one that cannot be installed; OR no pnpm can be run, no
#     `packageManager` pins one, and the latest pnpm cannot be
#     installed; OR PNPM_ROOT_UNREADABLE is `true` for a pnpm
#     lockfile and the PR head's root package.json is one
#     pnpm/action-setup cannot read either; OR one directory tracks both
#     package-lock.json and pnpm-lock.yaml.
#
# Each fake keys its behavior off a sentinel string in its lockfile so
# each case is deterministic. The regen step writes a "fixed" sentinel
# into the lockfile so the post-regen replay observes the repaired
# state. The fake `pnpm` reports $FAKE_PNPM_VERSION as its version, fails
# every call as a missing pnpm would when that is empty, writes a warning
# to stderr on every call when $FAKE_PNPM_WARN is set, and appends each
# call to a log with its version, so a case can assert which commands
# ran and with which pnpm. The fake `npm` logs each call too, and its
# `install --global --prefix <dir> pnpm@<version>` writes a pnpm into
# <dir>/bin that runs the fake pnpm as <version>, or as $FAKE_PNPM_LATEST
# for `pnpm@latest`, or fails when $FAKE_NPM_INSTALL_FAILS is set.
# The fakes reach the regen script by their directory being prepended to
# PATH; the regen script's `node` is the real one.
#
# Cases:
#   (a) lockfile already in sync          -> exit 3 (nothing to do)
#   (b) fixable lockfile-only desync       -> exit 0, lockfile rewritten
#   (c) desync that regen cannot fix       -> exit 1 (unfixable)
#   (d) gate-red but NOT a desync signature-> exit 1 (unfixable)
#   (e) no lockfiles at all                -> exit 3 (nothing to do)
#   (f) two manifests: one fixable, one    -> exit 1 (any unfixable =>
#       unfixable                              leave PR for human)
#   (g) pnpm lockfile already in sync      -> exit 3
#   (h) fixable pnpm desync                -> exit 0, lockfile rewritten
#   (i) pnpm replay fails WITHOUT          -> exit 1
#       ERR_PNPM_OUTDATED_LOCKFILE
#   (j) pnpm desync that regen cannot fix  -> exit 1
#   (k) fixable npm + unfixable pnpm       -> exit 1
#   (l) one directory tracking both        -> exit 1, neither rewritten
#       package-lock.json and pnpm-lock.yaml
#   (m) packageManager pins another pnpm   -> exit 0, the pinned pnpm is
#                                              installed and runs the
#                                              replay and the regen
#   (n) desynced lockfiles only under      -> exit 3, neither rewritten
#       .build/
#   (o) packageManager pins the installed  -> exit 3 (the +<integrity>
#       pnpm, with an integrity hash           suffix is not part of the
#                                              version)
#   (p) only the repo root pins another    -> exit 3, replayed with the
#       pnpm                                   root's pin (the nearest pin
#                                              is found by walking up)
#   (q) a nearer package.json pins the     -> exit 3 (the nearest pin
#       installed pnpm, the root another       wins)
#   (r) no pnpm can be run, and no         -> exit 0, the latest pnpm is
#       packageManager pins one                installed and runs the
#                                              replay and the regen
#   (s) the pinned pnpm cannot be          -> exit 1, error names the
#       installed                              lockfile and the pinned
#                                              version, no pnpm install
#   (t) packageManager pins pnpm by a      -> exit 1, nothing installed,
#       spec that is not a release             no pnpm install
#   (u) pnpm warns on stderr               -> exit 3 (the warning is not
#                                              part of the version)
#   (v) the workflow set up no pnpm        -> exit 1, error names the
#       because pnpm/action-setup cannot       lockfile and the root
#       read the default branch's root         package.json, no pnpm run
#       package.json, and it cannot read
#       the PR head's either
#   (w) no pnpm can be run, and            -> exit 0, the pinned pnpm is
#       packageManager pins one                installed and runs the
#                                              replay and the regen
#   (x) desynced files whose names only    -> exit 3, neither rewritten,
#       end in a lockfile name                 no npm or pnpm run
#   (y) desynced lockfiles under           -> exit 3, neither rewritten,
#       node_modules/ and cdk.out/ at          no npm or pnpm run
#       paths git quotes
#   (z) fixable desyncs at paths git       -> exit 0, both rewritten
#       quotes, outside the excluded trees
#   (aa) no pnpm can be run, no            -> exit 1, error names the
#        packageManager pins one, and the     lockfile, no pnpm install
#        latest pnpm cannot be installed
#   (ab) the workflow set up no pnpm       -> exit 0, the PR head's pinned
#        because pnpm/action-setup cannot     pnpm is installed and runs
#        read the default branch's root       the replay and the regen
#        package.json, and the PR head's
#        is readable and pins pnpm
#
# Exit codes:
#   0 -- all cases pass
#   1 -- any case fails

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGEN="$SCRIPT_DIR/auto-rebase-lockfile-regen.sh"

if [ ! -f "$REGEN" ]; then
  echo "FAIL: regen script not found at $REGEN" >&2
  exit 1
fi

TMP=$(mktemp -d 2>/dev/null || mktemp -d -t auto-rebase-lockfile-regen)
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0

git_init_repo() {
  local dir="$1"
  mkdir -p "$dir"
  git -C "$dir" init -q -b main
  git -C "$dir" config user.email "test@example.com"
  git -C "$dir" config user.name "Test User"
  git -C "$dir" config commit.gpgsign false
}

# Create and track a manifest dir with a package.json and a
# package-lock.json carrying a sentinel that the fake npm reads.
make_manifest() {
  local repo="$1" subdir="$2" sentinel="$3"
  local dir="$repo/$subdir"
  mkdir -p "$dir"
  printf '{ "name": "x", "version": "1.0.0" }\n' > "$dir/package.json"
  printf '{ "lockfileVersion": 3, "sentinel": "%s" }\n' "$sentinel" \
    > "$dir/package-lock.json"
  git -C "$repo" add "$subdir/package.json" "$subdir/package-lock.json"
  git -C "$repo" commit -q -m "add $subdir manifest"
}

# Write a fake `npm` into $1/bin. The fake appends `<cwd> npm <args>` to
# $FAKE_CALL_LOG. Its `install --global --prefix <dir> pnpm@<version>`
# writes into <dir>/bin a pnpm that runs the fake pnpm as <version>, or
# as $FAKE_PNPM_LATEST for `pnpm@latest`, or fails when
# $FAKE_NPM_INSTALL_FAILS is set. Any other call reads the
# sentinel in ./package-lock.json:
#   sentinel=insync      -> `npm ci` succeeds.
#   sentinel=desync      -> `npm ci` fails with the out-of-sync signature;
#                           `npm install --package-lock-only` rewrites the
#                           sentinel to `fixed` so the next `npm ci` passes.
#   sentinel=fixed       -> `npm ci` succeeds.
#   sentinel=hard-desync -> `npm ci` fails with the signature; regen
#                           rewrites to `still-broken`.
#   sentinel=still-broken-> `npm ci` fails with the signature (regen did
#                           not help -> unfixable).
#   sentinel=other-error -> `npm ci` fails WITHOUT the signature (a
#                           non-desync failure -> unfixable).
make_fake_npm() {
  local root="$1"
  local bindir="$root/bin"
  mkdir -p "$bindir"
  cat > "$bindir/npm" <<'FAKE'
#!/usr/bin/env bash
set -u
echo "$PWD npm $*" >> "$FAKE_CALL_LOG"

# `npm install --global --prefix <dir> pnpm@<version> --ignore-scripts`
if [ "${1:-}" = "install" ] && [ "${2:-}" = "--global" ]; then
  if [ -n "${FAKE_NPM_INSTALL_FAILS:-}" ]; then
    echo "npm error code E404" >&2
    exit 1
  fi
  version="${5#pnpm@}"
  if [ "$version" = "latest" ]; then
    version="$FAKE_PNPM_LATEST"
  fi
  mkdir -p "$4/bin"
  printf "#!/usr/bin/env bash\nFAKE_PNPM_VERSION='%s' exec '%s' \"\$@\"\n" \
    "$version" "$(dirname "$0")/pnpm" > "$4/bin/pnpm"
  chmod +x "$4/bin/pnpm"
  exit 0
fi

sentinel=""
if [ -f package-lock.json ]; then
  sentinel="$(sed -n 's/.*"sentinel": "\([^"]*\)".*/\1/p' package-lock.json)"
fi

# `npm ci --ignore-scripts`
if [ "${1:-}" = "ci" ]; then
  case "$sentinel" in
    insync|fixed)
      echo "added 1 package, and audited 2 packages"
      exit 0
      ;;
    other-error)
      echo "npm error code ENOTFOUND" >&2
      echo "npm error network request failed" >&2
      exit 1
      ;;
    *)
      # desync / hard-desync / still-broken: out-of-sync signature.
      echo "npm error code EUSAGE" >&2
      echo "npm error \`npm ci\` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync." >&2
      echo "npm error Missing: left-pad@1.3.0 from lock file" >&2
      exit 1
      ;;
  esac
fi

# `npm install --package-lock-only --ignore-scripts`
if [ "${1:-}" = "install" ]; then
  case "$sentinel" in
    desync)
      printf '{ "lockfileVersion": 3, "sentinel": "fixed" }\n' > package-lock.json
      ;;
    hard-desync)
      printf '{ "lockfileVersion": 3, "sentinel": "still-broken" }\n' > package-lock.json
      ;;
    *)
      : # leave the lockfile as-is
      ;;
  esac
  echo "up to date, audited 2 packages"
  exit 0
fi

echo "fake npm: unhandled args: $*" >&2
exit 99
FAKE
  chmod +x "$bindir/npm"
}

# Create and track a manifest dir with a package.json and a
# pnpm-lock.yaml carrying a sentinel that the fake pnpm reads. A fourth
# argument becomes the package.json's `packageManager` field.
make_pnpm_manifest() {
  local repo="$1" subdir="$2" sentinel="$3" package_manager="${4:-}"
  local dir="$repo/$subdir"
  mkdir -p "$dir"
  if [ -n "$package_manager" ]; then
    printf '{ "name": "x", "version": "1.0.0", "packageManager": "%s" }\n' \
      "$package_manager" > "$dir/package.json"
  else
    printf '{ "name": "x", "version": "1.0.0" }\n' > "$dir/package.json"
  fi
  printf "lockfileVersion: '9.0'\nsentinel: %s\n" "$sentinel" \
    > "$dir/pnpm-lock.yaml"
  git -C "$repo" add "$subdir/package.json" "$subdir/pnpm-lock.yaml"
  git -C "$repo" commit -q -m "add $subdir pnpm manifest"
}

# Write a fake `pnpm` into $1/bin. The fake appends
# `<cwd> pnpm <args> (version <version>)` to $FAKE_CALL_LOG, and writes
# a warning to stderr when $FAKE_PNPM_WARN is set. When
# $FAKE_PNPM_VERSION is empty it then fails every call with exit 127, as
# a missing pnpm would. Otherwise it prints $FAKE_PNPM_VERSION for
# `--version`, and reads the sentinel in ./pnpm-lock.yaml with the same
# meanings as the fake npm's, where the out-of-sync signature is the
# ERR_PNPM_OUTDATED_LOCKFILE code.
make_fake_pnpm() {
  local root="$1"
  local bindir="$root/bin"
  mkdir -p "$bindir"
  cat > "$bindir/pnpm" <<'FAKE'
#!/usr/bin/env bash
set -u
echo "$PWD pnpm $* (version $FAKE_PNPM_VERSION)" >> "$FAKE_CALL_LOG"
if [ -n "${FAKE_PNPM_WARN:-}" ]; then
  echo "(node:1234) ExperimentalWarning: a warning on stderr" >&2
fi
if [ -z "$FAKE_PNPM_VERSION" ]; then
  echo "pnpm: command not found" >&2
  exit 127
fi
if [ "${1:-}" = "--version" ]; then
  echo "$FAKE_PNPM_VERSION"
  exit 0
fi
sentinel=""
if [ -f pnpm-lock.yaml ]; then
  sentinel="$(sed -n 's/^sentinel: *//p' pnpm-lock.yaml)"
fi

# `pnpm install --frozen-lockfile --ignore-scripts`
if [ "${1:-}" = "install" ] && [ "${2:-}" = "--frozen-lockfile" ]; then
  case "$sentinel" in
    insync|fixed)
      echo "Lockfile is up to date, resolution step is skipped"
      exit 0
      ;;
    other-error)
      echo " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/left-pad: Not Found - 404" >&2
      exit 1
      ;;
    *)
      echo " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date with package.json" >&2
      exit 1
      ;;
  esac
fi

# `pnpm install --lockfile-only --ignore-scripts`
if [ "${1:-}" = "install" ] && [ "${2:-}" = "--lockfile-only" ]; then
  case "$sentinel" in
    desync)
      printf "lockfileVersion: '9.0'\nsentinel: fixed\n" > pnpm-lock.yaml
      ;;
    hard-desync)
      printf "lockfileVersion: '9.0'\nsentinel: still-broken\n" > pnpm-lock.yaml
      ;;
    *)
      : # leave the lockfile as-is
      ;;
  esac
  echo "Done"
  exit 0
fi

echo "fake pnpm: unhandled args: $*" >&2
exit 99
FAKE
  chmod +x "$bindir/pnpm"
}

# Output of the most recent run_case, for cases that assert on it.
LAST_OUT=""

# run_case <name> <expected exit> <repo>: run the regen script in <repo>
# with the fakes' directory first on PATH, so its `npm` and `pnpm`
# resolve to the fakes.
run_case() {
  local name="$1" expected_exit="$2" repo="$3"
  local actual
  : > "$FAKE_CALL_LOG"
  set +e
  LAST_OUT=$( cd "$repo" && PATH="$FAKE_BIN:$PATH" bash "$REGEN" 2>&1 )
  actual=$?
  set -e
  if [ "$actual" = "$expected_exit" ]; then
    pass=$((pass + 1))
    echo "PASS [$name] (exit $actual)"
  else
    fail=$((fail + 1))
    echo "FAIL [$name] expected exit $expected_exit, got $actual"
    echo "----- regen output -----"
    echo "$LAST_OUT"
    echo "------------------------"
  fi
}

# check <name> <command…>: count a PASS when the command succeeds.
check() {
  local name="$1"
  shift
  if "$@"; then
    pass=$((pass + 1)); echo "PASS [$name]"
  else
    fail=$((fail + 1)); echo "FAIL [$name]"
    echo "----- regen output -----"
    echo "$LAST_OUT"
    echo "------------------------"
  fi
}

# check_lacks <name> <pattern> <file>: count a PASS when no line of <file>
# matches <pattern>.
check_lacks() {
  local name="$1" pattern="$2" file="$3"
  if grep -q -- "$pattern" "$file"; then
    check "$name" false
  else
    check "$name" true
  fi
}

FAKE_CALL_LOG="$TMP/fake-calls.log"
export FAKE_CALL_LOG
FAKE_PNPM_VERSION="10.4.1"
export FAKE_PNPM_VERSION
FAKE_PNPM_LATEST="11.2.0"
export FAKE_PNPM_LATEST
FAKE_BIN="$TMP/fake/bin"
make_fake_npm "$TMP/fake"
make_fake_pnpm "$TMP/fake"

# ---------------------------------------------------------------
# Case (a): lockfile already in sync -> exit 3
# ---------------------------------------------------------------
REPO_A="$TMP/case-a"
git_init_repo "$REPO_A"
make_manifest "$REPO_A" "apps/frontend" "insync"
run_case "a: already in sync" 3 "$REPO_A"

# ---------------------------------------------------------------
# Case (b): fixable lockfile-only desync -> exit 0, lockfile rewritten
# ---------------------------------------------------------------
REPO_B="$TMP/case-b"
git_init_repo "$REPO_B"
make_manifest "$REPO_B" "apps/frontend" "desync"
run_case "b: fixable desync" 0 "$REPO_B"
if grep -q '"sentinel": "fixed"' "$REPO_B/apps/frontend/package-lock.json"; then
  pass=$((pass + 1)); echo "PASS [b: lockfile actually rewritten]"
else
  fail=$((fail + 1)); echo "FAIL [b: lockfile not rewritten to fixed state]"
fi

# ---------------------------------------------------------------
# Case (c): desync that regen cannot fix -> exit 1 (unfixable)
# ---------------------------------------------------------------
REPO_C="$TMP/case-c"
git_init_repo "$REPO_C"
make_manifest "$REPO_C" "apps/frontend" "hard-desync"
run_case "c: regen cannot fix" 1 "$REPO_C"

# ---------------------------------------------------------------
# Case (d): gate-red but NOT a desync signature -> exit 1 (unfixable)
# ---------------------------------------------------------------
REPO_D="$TMP/case-d"
git_init_repo "$REPO_D"
make_manifest "$REPO_D" "apps/frontend" "other-error"
run_case "d: non-desync gate failure" 1 "$REPO_D"

# ---------------------------------------------------------------
# Case (e): no lockfiles at all -> exit 3
# ---------------------------------------------------------------
REPO_E="$TMP/case-e"
git_init_repo "$REPO_E"
echo "readme" > "$REPO_E/README.md"
git -C "$REPO_E" add README.md
git -C "$REPO_E" commit -q -m "no manifests"
run_case "e: no lockfiles" 3 "$REPO_E"

# ---------------------------------------------------------------
# Case (f): one fixable + one unfixable -> exit 1 (any unfixable wins)
# ---------------------------------------------------------------
REPO_F="$TMP/case-f"
git_init_repo "$REPO_F"
make_manifest "$REPO_F" "apps/frontend" "desync"
make_manifest "$REPO_F" "apps/backend" "hard-desync"
run_case "f: mixed fixable + unfixable" 1 "$REPO_F"

# ---------------------------------------------------------------
# Case (g): pnpm lockfile already in sync -> exit 3
# ---------------------------------------------------------------
REPO_G="$TMP/case-g"
git_init_repo "$REPO_G"
make_pnpm_manifest "$REPO_G" "." "insync"
run_case "g: pnpm already in sync" 3 "$REPO_G"
check "g: the frozen-lockfile replay ran, ignoring scripts and not the pnpmfile" \
  grep -qF "pnpm install --frozen-lockfile --ignore-scripts (version" "$FAKE_CALL_LOG"
check_lacks "g: no pnpm call skipped the pnpmfile" '--ignore-pnpmfile' "$FAKE_CALL_LOG"
check_lacks "g: no pnpm was installed" ' npm install --global' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (h): fixable pnpm desync -> exit 0, lockfile rewritten
# ---------------------------------------------------------------
REPO_H="$TMP/case-h"
git_init_repo "$REPO_H"
make_pnpm_manifest "$REPO_H" "apps/web" "desync"
run_case "h: fixable pnpm desync" 0 "$REPO_H"
check "h: pnpm lockfile actually rewritten" \
  grep -q '^sentinel: fixed$' "$REPO_H/apps/web/pnpm-lock.yaml"
check "h: the regen ignored scripts and not the pnpmfile" \
  grep -qF "pnpm install --lockfile-only --ignore-scripts (version" "$FAKE_CALL_LOG"
check_lacks "h: no pnpm call skipped the pnpmfile" '--ignore-pnpmfile' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (i): pnpm replay fails without ERR_PNPM_OUTDATED_LOCKFILE -> exit 1
# ---------------------------------------------------------------
REPO_I="$TMP/case-i"
git_init_repo "$REPO_I"
make_pnpm_manifest "$REPO_I" "apps/web" "other-error"
run_case "i: pnpm non-desync failure" 1 "$REPO_I"
check_lacks "i: no pnpm regen ran" '--lockfile-only' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (j): pnpm desync that regen cannot fix -> exit 1
# ---------------------------------------------------------------
REPO_J="$TMP/case-j"
git_init_repo "$REPO_J"
make_pnpm_manifest "$REPO_J" "apps/web" "hard-desync"
run_case "j: pnpm regen cannot fix" 1 "$REPO_J"

# ---------------------------------------------------------------
# Case (k): fixable npm + unfixable pnpm -> exit 1
# ---------------------------------------------------------------
REPO_K="$TMP/case-k"
git_init_repo "$REPO_K"
make_manifest "$REPO_K" "apps/frontend" "desync"
make_pnpm_manifest "$REPO_K" "apps/web" "hard-desync"
run_case "k: npm fixable + pnpm unfixable" 1 "$REPO_K"

# ---------------------------------------------------------------
# Case (l): one directory tracks both lockfiles -> exit 1, neither
# regenerated
# ---------------------------------------------------------------
REPO_L="$TMP/case-l"
git_init_repo "$REPO_L"
make_manifest "$REPO_L" "apps/frontend" "desync"
printf "lockfileVersion: '9.0'\nsentinel: desync\n" \
  > "$REPO_L/apps/frontend/pnpm-lock.yaml"
git -C "$REPO_L" add apps/frontend/pnpm-lock.yaml
git -C "$REPO_L" commit -q -m "add a pnpm lockfile beside the npm one"
run_case "l: npm and pnpm lockfile in one directory" 1 "$REPO_L"
check "l: npm lockfile not regenerated" \
  grep -q '"sentinel": "desync"' "$REPO_L/apps/frontend/package-lock.json"
check "l: pnpm lockfile not regenerated" \
  grep -q '^sentinel: desync$' "$REPO_L/apps/frontend/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (m): packageManager pins a pnpm other than the installed one ->
# exit 0, the pinned pnpm is installed and replays and regenerates
# ---------------------------------------------------------------
REPO_M="$TMP/case-m"
git_init_repo "$REPO_M"
make_pnpm_manifest "$REPO_M" "apps/web" "desync" "pnpm@9.15.0+sha512.0123abcd"
run_case "m: packageManager pins another pnpm" 0 "$REPO_M"
check "m: the pinned pnpm was installed, ignoring scripts" \
  grep -qE '^/ npm install --global --prefix [^ ]+/9\.15\.0 pnpm@9\.15\.0 --ignore-scripts$' "$FAKE_CALL_LOG"
check "m: the replay ran with the pinned pnpm" \
  grep -qF 'pnpm install --frozen-lockfile --ignore-scripts (version 9.15.0)' "$FAKE_CALL_LOG"
check "m: the regen ran with the pinned pnpm" \
  grep -qF 'pnpm install --lockfile-only --ignore-scripts (version 9.15.0)' "$FAKE_CALL_LOG"
check_lacks "m: no pnpm install ran with the installed pnpm" \
  ' pnpm install .*(version 10\.4\.1)' "$FAKE_CALL_LOG"
check "m: pnpm lockfile regenerated" \
  grep -q '^sentinel: fixed$' "$REPO_M/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (n): desynced lockfiles only under .build/ -> exit 3, neither
# rewritten (the gate does not replay them either)
# ---------------------------------------------------------------
REPO_N="$TMP/case-n"
git_init_repo "$REPO_N"
make_manifest "$REPO_N" ".build/npm" "desync"
make_pnpm_manifest "$REPO_N" "apps/.build/web" "desync"
run_case "n: lockfiles under .build/ ignored" 3 "$REPO_N"
check "n: npm lockfile not regenerated" \
  grep -q '"sentinel": "desync"' "$REPO_N/.build/npm/package-lock.json"
check "n: pnpm lockfile not regenerated" \
  grep -q '^sentinel: desync$' "$REPO_N/apps/.build/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (o): packageManager pins the installed pnpm with an integrity
# hash -> exit 3, the hash is not part of the compared version
# ---------------------------------------------------------------
REPO_O="$TMP/case-o"
git_init_repo "$REPO_O"
make_pnpm_manifest "$REPO_O" "apps/web" "insync" "pnpm@10.4.1+sha512.0123abcd"
run_case "o: packageManager with an integrity hash" 3 "$REPO_O"

# ---------------------------------------------------------------
# Case (p): only the repo root's package.json pins pnpm, and to another
# version -> exit 3, the nested lockfile is replayed with the root pin
# ---------------------------------------------------------------
REPO_P="$TMP/case-p"
git_init_repo "$REPO_P"
printf '{ "name": "root", "private": true, "packageManager": "pnpm@9.15.0" }\n' \
  > "$REPO_P/package.json"
git -C "$REPO_P" add package.json
git -C "$REPO_P" commit -q -m "root package.json"
make_pnpm_manifest "$REPO_P" "apps/web" "insync"
run_case "p: the root pins another pnpm" 3 "$REPO_P"
check "p: the nested lockfile was replayed with the root's pin" \
  grep -qF "$REPO_P/apps/web pnpm install --frozen-lockfile --ignore-scripts (version 9.15.0)" \
  "$FAKE_CALL_LOG"
check_lacks "p: no pnpm install ran with the installed pnpm" \
  ' pnpm install .*(version 10\.4\.1)' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (q): the lockfile's own package.json pins the installed pnpm and
# the root pins another -> exit 3, the nearest pin wins
# ---------------------------------------------------------------
REPO_Q="$TMP/case-q"
git_init_repo "$REPO_Q"
printf '{ "name": "root", "private": true, "packageManager": "pnpm@9.15.0" }\n' \
  > "$REPO_Q/package.json"
git -C "$REPO_Q" add package.json
git -C "$REPO_Q" commit -q -m "root package.json"
make_pnpm_manifest "$REPO_Q" "apps/web" "insync" "pnpm@10.4.1"
run_case "q: the nearest pin wins" 3 "$REPO_Q"

# ---------------------------------------------------------------
# Case (r): no pnpm can be run, and no packageManager pins one -> exit 0,
# the latest pnpm is installed and replays and regenerates
# ---------------------------------------------------------------
REPO_R="$TMP/case-r"
git_init_repo "$REPO_R"
make_pnpm_manifest "$REPO_R" "apps/web" "desync"
FAKE_PNPM_VERSION="" run_case "r: no pnpm can be run, and nothing pins one" 0 "$REPO_R"
check "r: the latest pnpm was installed with npm, ignoring scripts" \
  grep -qE '^/ npm install --global --prefix [^ ]+/latest pnpm@latest --ignore-scripts$' "$FAKE_CALL_LOG"
check "r: the replay ran with the latest pnpm" \
  grep -qF "pnpm install --frozen-lockfile --ignore-scripts (version $FAKE_PNPM_LATEST)" "$FAKE_CALL_LOG"
check "r: the regen ran with the latest pnpm" \
  grep -qF "pnpm install --lockfile-only --ignore-scripts (version $FAKE_PNPM_LATEST)" "$FAKE_CALL_LOG"
check_lacks "r: no pnpm install ran without the latest version" \
  ' pnpm install .*(version )$' "$FAKE_CALL_LOG"
check "r: pnpm lockfile regenerated" \
  grep -q '^sentinel: fixed$' "$REPO_R/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (s): the pinned pnpm cannot be installed -> exit 1, the error
# names the lockfile and the pinned version, no pnpm install run
# ---------------------------------------------------------------
REPO_S="$TMP/case-s"
git_init_repo "$REPO_S"
make_pnpm_manifest "$REPO_S" "apps/web" "desync" "pnpm@9.15.0"
FAKE_NPM_INSTALL_FAILS=1 run_case "s: the pinned pnpm cannot be installed" 1 "$REPO_S"
check "s: the error names the lockfile and the pinned version" \
  grep -qF '::error file=apps/web/pnpm-lock.yaml::Could not install pnpm 9.15.0, which packageManager pins for apps/web/pnpm-lock.yaml' \
  <<< "$LAST_OUT"
check_lacks "s: no pnpm install ran" ' pnpm install' "$FAKE_CALL_LOG"
check "s: pnpm lockfile not regenerated" \
  grep -q '^sentinel: desync$' "$REPO_S/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (t): packageManager pins pnpm by a spec that is not a release ->
# exit 1, nothing installed, no pnpm install run
# ---------------------------------------------------------------
REPO_T="$TMP/case-t"
git_init_repo "$REPO_T"
make_pnpm_manifest "$REPO_T" "apps/web" "desync" "pnpm@file:../evil"
run_case "t: the pin is not a release" 1 "$REPO_T"
check "t: the error names the lockfile and the pin" \
  grep -qF 'Could not install pnpm file:../evil, which packageManager pins for apps/web/pnpm-lock.yaml' \
  <<< "$LAST_OUT"
check_lacks "t: nothing was installed" ' npm install --global' "$FAKE_CALL_LOG"
check_lacks "t: no pnpm install ran" ' pnpm install' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (u): pnpm writes a warning to stderr -> exit 3, the warning is
# not read as part of the version
# ---------------------------------------------------------------
REPO_U="$TMP/case-u"
git_init_repo "$REPO_U"
make_pnpm_manifest "$REPO_U" "apps/web" "insync" "pnpm@10.4.1"
FAKE_PNPM_WARN=1 run_case "u: pnpm warns on stderr" 3 "$REPO_U"
check_lacks "u: no pnpm was installed" ' npm install --global' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (v): the workflow set up no pnpm because pnpm/action-setup cannot
# read the default branch's root package.json, and the PR head's root
# package.json names pnpm with no version -> exit 1, the error names the
# lockfile and the root package.json, no pnpm run
# ---------------------------------------------------------------
REPO_V="$TMP/case-v"
git_init_repo "$REPO_V"
make_pnpm_manifest "$REPO_V" "." "desync" "pnpm@+sha512.0123abcd"
make_pnpm_manifest "$REPO_V" "apps/web" "desync"
FAKE_PNPM_VERSION="" PNPM_ROOT_UNREADABLE=true \
  run_case "v: the root package.json is unreadable on both branches" 1 "$REPO_V"
check "v: the error names the lockfile and the root package.json" \
  grep -qF "::error file=apps/web/pnpm-lock.yaml::pnpm/action-setup cannot read the root package.json on the default branch or on the PR head" \
  <<< "$LAST_OUT"
check_lacks "v: nothing was installed" ' npm install --global' "$FAKE_CALL_LOG"
check_lacks "v: no pnpm ran" ' pnpm ' "$FAKE_CALL_LOG"
check "v: pnpm lockfile not regenerated" \
  grep -q '^sentinel: desync$' "$REPO_V/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (w): no pnpm can be run, and packageManager pins one -> exit 0,
# the pinned pnpm is installed and replays and regenerates
# ---------------------------------------------------------------
REPO_W="$TMP/case-w"
git_init_repo "$REPO_W"
make_pnpm_manifest "$REPO_W" "apps/web" "desync" "pnpm@9.15.0"
FAKE_PNPM_VERSION="" run_case "w: no pnpm can be run, and the lockfile pins one" 0 "$REPO_W"
check "w: the pinned pnpm was installed, ignoring scripts" \
  grep -qE '^/ npm install --global --prefix [^ ]+/9\.15\.0 pnpm@9\.15\.0 --ignore-scripts$' "$FAKE_CALL_LOG"
check "w: the replay ran with the pinned pnpm" \
  grep -qF 'pnpm install --frozen-lockfile --ignore-scripts (version 9.15.0)' "$FAKE_CALL_LOG"
check "w: the regen ran with the pinned pnpm" \
  grep -qF 'pnpm install --lockfile-only --ignore-scripts (version 9.15.0)' "$FAKE_CALL_LOG"
check_lacks "w: no pnpm install ran without the pinned version" \
  ' pnpm install .*(version )$' "$FAKE_CALL_LOG"
check "w: pnpm lockfile regenerated" \
  grep -q '^sentinel: fixed$' "$REPO_W/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (x): desynced files whose names only end in a lockfile name ->
# exit 3, neither rewritten, no npm or pnpm run
# ---------------------------------------------------------------
REPO_X="$TMP/case-x"
git_init_repo "$REPO_X"
mkdir -p "$REPO_X/apps/web"
printf '{ "name": "x", "version": "1.0.0" }\n' > "$REPO_X/package.json"
printf '{ "lockfileVersion": 3, "sentinel": "desync" }\n' \
  > "$REPO_X/old-package-lock.json"
printf '{ "name": "x", "version": "1.0.0" }\n' > "$REPO_X/apps/web/package.json"
printf "lockfileVersion: '9.0'\nsentinel: desync\n" \
  > "$REPO_X/apps/web/old-pnpm-lock.yaml"
git -C "$REPO_X" add package.json old-package-lock.json \
  apps/web/package.json apps/web/old-pnpm-lock.yaml
git -C "$REPO_X" commit -q -m "add files that only end in a lockfile name"
run_case "x: names that only end in a lockfile name" 3 "$REPO_X"
check "x: npm-named file not rewritten" \
  grep -q '"sentinel": "desync"' "$REPO_X/old-package-lock.json"
check "x: pnpm-named file not rewritten" \
  grep -q '^sentinel: desync$' "$REPO_X/apps/web/old-pnpm-lock.yaml"
check_lacks "x: no npm ran" ' npm ' "$FAKE_CALL_LOG"
check_lacks "x: no pnpm ran" ' pnpm ' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (y): desynced lockfiles under node_modules/ and cdk.out/ at paths
# git quotes -> exit 3, neither rewritten, no npm or pnpm run
# ---------------------------------------------------------------
REPO_Y="$TMP/case-y"
git_init_repo "$REPO_Y"
git -C "$REPO_Y" config core.quotePath true
make_manifest "$REPO_Y" "node_modules/é" "desync"
make_pnpm_manifest "$REPO_Y" 'cdk.out/a"b' "desync"
run_case "y: quoted paths under excluded trees ignored" 3 "$REPO_Y"
check "y: npm lockfile not regenerated" \
  grep -q '"sentinel": "desync"' "$REPO_Y/node_modules/é/package-lock.json"
check "y: pnpm lockfile not regenerated" \
  grep -q '^sentinel: desync$' "$REPO_Y/cdk.out/a\"b/pnpm-lock.yaml"
check_lacks "y: no npm ran" ' npm ' "$FAKE_CALL_LOG"
check_lacks "y: no pnpm ran" ' pnpm ' "$FAKE_CALL_LOG"

# ---------------------------------------------------------------
# Case (z): fixable desyncs at paths git quotes, outside the excluded
# trees -> exit 0, both rewritten in place
# ---------------------------------------------------------------
REPO_Z="$TMP/case-z"
git_init_repo "$REPO_Z"
git -C "$REPO_Z" config core.quotePath true
make_manifest "$REPO_Z" "apps/é" "desync"
make_pnpm_manifest "$REPO_Z" 'apps/a"b' "desync"
run_case "z: quoted paths outside excluded trees regenerated" 0 "$REPO_Z"
check "z: npm lockfile regenerated" \
  grep -q '"sentinel": "fixed"' "$REPO_Z/apps/é/package-lock.json"
check "z: pnpm lockfile regenerated" \
  grep -q '^sentinel: fixed$' "$REPO_Z/apps/a\"b/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (aa): no pnpm can be run, no packageManager pins one, and the
# latest pnpm cannot be installed -> exit 1, the error names the
# lockfile, no pnpm install run
# ---------------------------------------------------------------
REPO_AA="$TMP/case-aa"
git_init_repo "$REPO_AA"
make_pnpm_manifest "$REPO_AA" "apps/web" "desync"
FAKE_PNPM_VERSION="" FAKE_NPM_INSTALL_FAILS=1 \
  run_case "aa: the latest pnpm cannot be installed" 1 "$REPO_AA"
check "aa: the error names the lockfile" \
  grep -qF '::error file=apps/web/pnpm-lock.yaml::No pnpm could be run for apps/web/pnpm-lock.yaml, no packageManager pins one for it, and the latest pnpm could not be installed' \
  <<< "$LAST_OUT"
check_lacks "aa: no pnpm install ran" ' pnpm install' "$FAKE_CALL_LOG"
check "aa: pnpm lockfile not regenerated" \
  grep -q '^sentinel: desync$' "$REPO_AA/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Case (ab): the workflow set up no pnpm because pnpm/action-setup cannot
# read the default branch's root package.json, and the PR head's root
# package.json is readable and pins pnpm -> exit 0, the pinned pnpm is
# installed and replays and regenerates
# ---------------------------------------------------------------
REPO_AB="$TMP/case-ab"
git_init_repo "$REPO_AB"
printf '{ "name": "root", "private": true, "packageManager": "pnpm@9.15.0" }\n' \
  > "$REPO_AB/package.json"
git -C "$REPO_AB" add package.json
git -C "$REPO_AB" commit -q -m "root package.json"
make_pnpm_manifest "$REPO_AB" "apps/web" "desync"
FAKE_PNPM_VERSION="" PNPM_ROOT_UNREADABLE=true \
  run_case "ab: the PR head repairs the root package.json" 0 "$REPO_AB"
check "ab: the PR head's pinned pnpm was installed, ignoring scripts" \
  grep -qE '^/ npm install --global --prefix [^ ]+/9\.15\.0 pnpm@9\.15\.0 --ignore-scripts$' "$FAKE_CALL_LOG"
check "ab: the replay ran with the pinned pnpm" \
  grep -qF 'pnpm install --frozen-lockfile --ignore-scripts (version 9.15.0)' "$FAKE_CALL_LOG"
check "ab: the regen ran with the pinned pnpm" \
  grep -qF 'pnpm install --lockfile-only --ignore-scripts (version 9.15.0)' "$FAKE_CALL_LOG"
check "ab: pnpm lockfile regenerated" \
  grep -q '^sentinel: fixed$' "$REPO_AB/apps/web/pnpm-lock.yaml"

# ---------------------------------------------------------------
# Summary
# ---------------------------------------------------------------
echo ""
echo "Results: $pass passed, $fail failed"
if [ "$fail" -gt 0 ]; then
  exit 1
fi
exit 0
