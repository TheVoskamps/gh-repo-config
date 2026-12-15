#!/usr/bin/env bash
#
# test-toolchain-versions.sh
#
# Self-test for .github/scripts/toolchain-versions.sh. Builds one
# throwaway fixture directory per case and asserts, for each:
#
#   - the exit status;
#   - the exact stdout;
#   - that reading that stdout with `.` in a POSIX shell sets exactly the
#     variables it names, to the values it names;
#   - the number of warning lines on stderr, that each carries the warning
#     prefix for the GITHUB_ACTIONS value the case runs under, and, where
#     the case gives one, that stderr names the expected text.
#
# The usage-error cases share one fixture and assert instead exit 2, no
# stdout and an error line on stderr.
#
# Exit codes:
#   0 -- all cases pass
#   1 -- any case fails, or toolchain-versions.sh is not executable
#
# bash 3.2 compatible (runs on macOS).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TV="$SCRIPT_DIR/toolchain-versions.sh"
BASH_BIN="$(command -v bash)"

if [ ! -x "$TV" ]; then
  echo "FAIL: toolchain-versions.sh not executable at $TV" >&2
  exit 1
fi

TMP=$(mktemp -d 2>/dev/null || mktemp -d -t toolchain-versions)
trap 'chmod -R u+rwx "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT

pass=0
fail=0

# The GITHUB_ACTIONS value each case runs under.
GH=false

# A sha512 hash in the form a packageManager pin carries: 128 hex digits.
H16=0123456789abcdef
HASH="$H16$H16$H16$H16$H16$H16$H16$H16"

# Reads the file named by $1 with `.` and prints back, in output order, a
# key=value line for each output variable it set.
SOURCE_CHECK="$TMP/source-check.sh"
cat > "$SOURCE_CHECK" <<'SH'
. "$1"
for k in node node_source node_rejected pnpm pnpm_sha512 pnpm_rejected; do
  eval "set_=\${$k+x} val_=\${$k-}"
  if [ -n "$set_" ]; then printf "%s=%s\n" "$k" "$val_"; fi
done
SH

# fixture <name> -- creates an empty fixture directory and points F at it.
fixture() {
  F="$TMP/$1"
  mkdir -p "$F"
}

# put <path> <line>... -- writes the lines to <path> under the fixture.
put() {
  local rel="$1"
  shift
  mkdir -p "$(dirname "$F/$rel")"
  printf '%s\n' "$@" > "$F/$rel"
}

# mise_node <path> <value> -- a mise config whose [tools] node is <value>.
mise_node() {
  put "$1" '[tools]' "node = \"$2\""
}

# report_fail <name> <reason> -- counts a failure and prints the reason,
# then the stdout and stderr of the run that failed.
report_fail() {
  fail=$((fail + 1))
  echo "FAIL [$1] $2"
  echo "----- stdout -----"
  cat "$TMP/out"
  echo "----- stderr -----"
  cat "$TMP/err"
  echo "------------------"
}

# expect <name> <warnings> <stderr-needle> [<key=value>...] -- runs the
# script on the fixture and asserts exit 0, stdout exactly the given lines,
# that `.` of that stdout sets exactly those variables, and <warnings>
# warning lines on stderr, each with the warning prefix GH selects, naming
# <stderr-needle> when it is not empty.
expect() {
  local name="$1" warnings="$2" needle="$3"
  shift 3
  if [ "$#" -gt 0 ]; then
    printf '%s\n' "$@" > "$TMP/expected"
  else
    : > "$TMP/expected"
  fi
  GITHUB_ACTIONS="$GH" "$BASH_BIN" "$TV" "$F" > "$TMP/out" 2> "$TMP/err"
  local status=$?
  if [ "$status" -ne 0 ]; then
    report_fail "$name" "expected exit 0, got $status"
    return
  fi
  if ! cmp -s "$TMP/expected" "$TMP/out"; then
    report_fail "$name" "stdout differs; expected: $(tr '\n' ' ' < "$TMP/expected")"
    return
  fi
  env -i /bin/sh "$SOURCE_CHECK" "$TMP/out" > "$TMP/sourced" 2>&1
  if ! cmp -s "$TMP/expected" "$TMP/sourced"; then
    report_fail "$name" "sourcing stdout with . set: $(tr '\n' ' ' < "$TMP/sourced")"
    return
  fi
  local lines prefix
  lines=$(wc -l < "$TMP/err" | tr -d ' ')
  if [ "$lines" != "$warnings" ]; then
    report_fail "$name" "expected $warnings warning line(s), got $lines"
    return
  fi
  if [ "$GH" = true ]; then
    prefix='::warning::'
  else
    prefix='toolchain-versions: warning: '
  fi
  local line
  while IFS= read -r line; do
    case "$line" in
      "$prefix"*) ;;
      *)
        report_fail "$name" "a warning line does not start with '$prefix'"
        return
        ;;
    esac
  done < "$TMP/err"
  if [ -n "$needle" ] && ! grep -q -F -- "$needle" "$TMP/err"; then
    report_fail "$name" "stderr does not name '$needle'"
    return
  fi
  pass=$((pass + 1))
  echo "PASS [$name]"
}

# expect_usage <name> <PATH> <arg>... -- runs the script with <arg>... under
# <PATH>, or the caller's PATH when it is empty, and asserts exit 2, no
# stdout and an error line on stderr.
expect_usage() {
  local name="$1" path="$2"
  shift 2
  if [ -n "$path" ]; then
    PATH="$path" "$BASH_BIN" "$TV" "$@" > "$TMP/out" 2> "$TMP/err"
  else
    "$BASH_BIN" "$TV" "$@" > "$TMP/out" 2> "$TMP/err"
  fi
  local status=$?
  if [ "$status" -ne 2 ]; then
    report_fail "$name" "expected exit 2, got $status"
  elif [ -s "$TMP/out" ]; then
    report_fail "$name" "expected no stdout"
  elif ! grep -q '^toolchain-versions: error: ' "$TMP/err"; then
    report_fail "$name" "expected an error line on stderr"
  else
    pass=$((pass + 1))
    echo "PASS [$name] (exit 2)"
  fi
}

# unreadable <path> -- makes <path> under the fixture unreadable, and
# reports whether it is: a root user reads it anyway, and then the case is
# skipped.
unreadable() {
  chmod 000 "$F/$1"
  if [ -r "$F/$1" ]; then
    echo "SKIP [$F/$1 stays readable to this user]"
    return 1
  fi
  return 0
}

# search_only <path> -- leaves the directory <path> under the fixture, or
# the fixture itself when <path> is `.`, searchable but not listable, and
# reports whether it is: a root user lists it anyway, and then the case is
# skipped. It is skipped too when the script's python3 has neither O_PATH
# nor O_SEARCH, since the script then cannot open such a directory.
search_only() {
  if ! python3 -I -c 'import os, sys; sys.exit(0 if getattr(os, "O_PATH", 0) or getattr(os, "O_SEARCH", 0) else 1)'; then
    echo "SKIP [$F/$1: python3 has neither O_PATH nor O_SEARCH]"
    return 1
  fi
  chmod 111 "$F/$1"
  if [ -r "$F/$1" ]; then
    echo "SKIP [$F/$1 stays listable to this user]"
    return 1
  fi
  return 0
}

# =====================================================================
# each Node candidate kind accepted
# =====================================================================
fixture devengines-object
put package.json '{"devEngines": {"runtime": {"name": "node", "version": "22.11.0"}}}'
expect "devEngines.runtime object" 0 "" node=22.11.0 node_source=package.json

fixture devengines-array
put package.json '{"devEngines": {"runtime": [{"name": "bun", "version": "1"}, {"name": "node", "version": "v20"}]}}'
expect "devEngines.runtime array" 0 "" node=20 node_source=package.json

fixture nvmrc
put .nvmrc 'v22.11.0'
expect ".nvmrc" 0 "" node=22.11.0 node_source=.nvmrc

fixture node-version
put .node-version '' '  22.4 ' ''
expect ".node-version with surrounding whitespace" 0 "" node=22.4 node_source=.node-version

i=0
for m in .mise.toml mise.toml mise/config.toml .mise/config.toml .config/mise.toml .config/mise/mise.toml .config/mise/config.toml; do
  i=$((i + 1))
  fixture "mise-$i"
  mise_node "$m" "22.$i"
  expect "$m" 0 "" "node=22.$i" "node_source=$m"
done

fixture mise-table
put mise.toml '[tools]' 'node = { version = "v24.1.0", postinstall = "x" }'
expect "mise [tools] node table" 0 "" node=24.1.0 node_source=mise.toml

fixture tool-versions-nodejs
put .tool-versions 'python 3.12.1' 'nodejs 22.3.0 # pinned'
expect ".tool-versions nodejs line with comment" 0 "" node=22.3.0 node_source=.tool-versions

fixture tool-versions-node
put .tool-versions '# node 18' 'node 22'
expect ".tool-versions node line" 0 "" node=22 node_source=.tool-versions

fixture nvmrc-comment
put .nvmrc '# pinned for CI' '22 # LTS'
expect ".nvmrc with # comments" 0 "" node=22 node_source=.nvmrc

fixture node-version-comment
put .node-version 'v20.1 # build'
expect ".node-version with a # comment" 0 "" node=20.1 node_source=.node-version

# A UTF-8 byte-order mark opening the file is not part of its content.
BOM=$(printf '\357\273\277')

fixture tool-versions-bom
put .tool-versions "${BOM}node 22"
expect ".tool-versions starting with a byte-order mark" 0 "" node=22 node_source=.tool-versions

fixture mise-bom
put mise.toml "${BOM}[tools]" 'node = "22"'
expect "mise.toml starting with a byte-order mark" 0 "" node=22 node_source=mise.toml

fixture nvmrc-bom
put .nvmrc "${BOM}22"
expect ".nvmrc starting with a byte-order mark" 0 "" node=22 node_source=.nvmrc

fixture package-bom
put package.json "${BOM}{\"devEngines\": {\"runtime\": {\"name\": \"node\", \"version\": \"22\"}}}"
expect "package.json starting with a byte-order mark" 0 "" node=22 node_source=package.json

fixture devengines-no-version-nvmrc
put package.json '{"devEngines": {"runtime": {"name": "node"}}}'
put .nvmrc '20'
expect "devEngines.runtime node entry with no version, beside .nvmrc" 0 "" node=20 node_source=.nvmrc

fixture devengines-no-version-alone
put package.json '{"devEngines": {"runtime": [{"name": "node"}]}}'
expect "devEngines.runtime node entry with no version, no other candidate" 0 ""

# =====================================================================
# precedence between every adjacent pair of candidates
# =====================================================================
fixture precedence-devengines-nvmrc
put package.json '{"devEngines": {"runtime": {"name": "node", "version": "22.1.0"}}}'
put .nvmrc '20'
expect "devEngines.runtime before .nvmrc" 0 "" node=22.1.0 node_source=package.json

fixture precedence-nvmrc-node-version
put .nvmrc '22'
put .node-version '20'
expect ".nvmrc before .node-version" 0 "" node=22 node_source=.nvmrc

fixture precedence-node-version-mise
put .node-version '22'
mise_node .mise.toml 20
expect ".node-version before .mise.toml" 0 "" node=22 node_source=.node-version

set -- .mise.toml mise.toml mise/config.toml .mise/config.toml .config/mise.toml .config/mise/mise.toml .config/mise/config.toml
i=0
while [ "$#" -gt 1 ]; do
  i=$((i + 1))
  fixture "precedence-mise-$i"
  mise_node "$1" 22
  mise_node "$2" 20
  expect "$1 before $2" 0 "" node=22 "node_source=$1"
  shift
done

fixture precedence-mise-tool-versions
mise_node .config/mise/config.toml 22
put .tool-versions 'node 20'
expect ".config/mise/config.toml before .tool-versions" 0 "" node=22 node_source=.config/mise/config.toml

fixture precedence-mise-without-node
put mise.toml '[tools]' 'python = "3.12"'
put .tool-versions 'node 20'
expect "a mise file naming no node does not stop the search" 0 "" node=20 node_source=.tool-versions

# =====================================================================
# rejected forms
# =====================================================================
fixture reject-range-nvmrc
put .nvmrc '>=22'
put .node-version '22'
expect "range >=22 in .nvmrc, later candidate not read" 1 ".nvmrc" node_rejected=true

fixture reject-caret-devengines
put package.json '{"devEngines": {"runtime": {"name": "node", "version": "^22"}}}'
put .nvmrc '22'
expect "range ^22 in devEngines.runtime" 1 "devEngines.runtime" node_rejected=true

fixture reject-lts-star
put .nvmrc 'lts/*'
expect "lts/* in .nvmrc" 1 "lts/*" node_rejected=true

fixture reject-lts-mise
mise_node mise.toml lts
expect "lts in mise.toml" 1 "mise.toml" node_rejected=true

fixture reject-latest
put .node-version 'latest'
expect "latest in .node-version" 1 ".node-version" node_rejected=true

fixture reject-node-alias
put .nvmrc 'node'
expect "node alias in .nvmrc" 1 ".nvmrc" node_rejected=true

fixture reject-unknown-codename
put .nvmrc 'lts/notacodename'
expect "unknown lts/ codename" 1 "lts/notacodename" node_rejected=true

fixture reject-two-node-entries
put package.json '{"devEngines": {"runtime": [{"name": "node", "version": "22"}, {"name": "node", "version": "20"}]}}'
expect "devEngines.runtime array with two node entries" 1 "devEngines.runtime" node_rejected=true

fixture reject-caret-devengines-after-long-entry
printf -v long '%400s' ''
long=${long// /x}
put package.json "{\"devEngines\": {\"runtime\": [{\"name\": \"bun\", \"version\": \"$long\"}, {\"name\": \"node\", \"version\": \"^22\"}]}}"
expect "range in devEngines.runtime after a long entry" 1 "^22" node_rejected=true

fixture reject-two-node-entries-after-long-entry
put package.json "{\"devEngines\": {\"runtime\": [{\"name\": \"bun\", \"version\": \"$long\"}, {\"name\": \"node\", \"version\": \"22\"}, {\"name\": \"node\", \"version\": \"20\"}]}}"
expect "devEngines.runtime with two node entries after a long entry" 1 '"version": "20"' node_rejected=true

fixture reject-two-lines
put .nvmrc '22' '20'
expect ".nvmrc with two versions" 1 ".nvmrc" node_rejected=true

fixture reject-mise-not-toml
put mise.toml '[tools' 'node = "22"'
put .tool-versions 'node 22'
expect "mise.toml that is not TOML" 1 "does not parse as TOML" node_rejected=true

fixture reject-mise-list
put mise.toml '[tools]' 'node = ["22", "20"]'
expect "mise [tools] node list" 1 "mise.toml" node_rejected=true

fixture reject-mise-date
put mise.toml '[tools]' 'node = 2024-01-01'
expect "mise [tools] node a TOML date" 1 "2024-01-01" node_rejected=true

fixture reject-mise-table-datetime
put mise.toml '[tools]' 'node = { version = 2024-01-01T12:00:00Z }'
expect "mise [tools] node table whose version is a TOML datetime" 1 "2024-01-01 12:00:00+00:00" node_rejected=true

fixture reject-tool-versions-list
put .tool-versions 'nodejs 22.1.0 20.1.0'
expect ".tool-versions node line with two versions" 1 ".tool-versions" node_rejected=true

fixture reject-tool-versions-two-lines
put .tool-versions 'node 22' 'nodejs 20'
expect ".tool-versions with two node lines" 1 ".tool-versions" node_rejected=true

# =====================================================================
# rejected file states
# =====================================================================
fixture state-symlink-nvmrc
put target '22'
ln -s target "$F/.nvmrc"
put .node-version '22'
expect ".nvmrc is a symlink" 1 ".nvmrc is a symlink" node_rejected=true

fixture state-symlink-tool-versions
put target 'node 22'
ln -s target "$F/.tool-versions"
expect ".tool-versions is a symlink" 1 ".tool-versions is a symlink" node_rejected=true

fixture state-symlinked-dir
mise_node real/config.toml 22
ln -s real "$F/mise"
expect "mise/config.toml reached through a symlinked directory" 1 "mise/config.toml is reached through a symlinked directory" node_rejected=true

fixture state-symlinked-dir-empty
mkdir -p "$F/real"
ln -s real "$F/.config"
put .tool-versions 'node 22'
expect "a symlinked directory holding no candidate is passed over" 0 "" node=22 node_source=.tool-versions

fixture state-not-regular-dir
mkdir -p "$F/.node-version"
expect ".node-version is a directory" 1 ".node-version is not a regular file" node_rejected=true

fixture state-not-regular-fifo
mkfifo "$F/.tool-versions"
expect ".tool-versions is a FIFO" 1 ".tool-versions is not a regular file" node_rejected=true

fixture state-unreadable
put .nvmrc '22'
if unreadable .nvmrc; then
  expect ".nvmrc cannot be read" 1 ".nvmrc cannot be read" node_rejected=true
fi

fixture state-unreadable-mise
mise_node .mise.toml 22
if unreadable .mise.toml; then
  expect ".mise.toml cannot be read" 1 ".mise.toml cannot be read" node_rejected=true
fi

# =====================================================================
# accepted versions: below 22, and lts/ codenames
# =====================================================================
fixture below-22
put .nvmrc '18'
expect "a version below 22 is printed as pinned" 0 "" node=18 node_source=.nvmrc

fixture codename-nvmrc
put .nvmrc 'lts/iron'
expect "lts/iron in .nvmrc" 0 "" node=20 node_source=.nvmrc

fixture codename-devengines
put package.json '{"devEngines": {"runtime": {"name": "node", "version": "lts/krypton"}}}'
expect "lts/krypton in devEngines.runtime" 0 "" node=24 node_source=package.json

# =====================================================================
# no candidate
# =====================================================================
fixture empty
expect "no candidate, no package.json" 0 ""

fixture no-candidate-package
put package.json '{"name": "x", "engines": {"node": ">=22"}}'
expect "no candidate, with a package.json" 0 ""

# A directory the user can search but not list still tells that a
# candidate is absent.
fixture no-candidate-search-only-dir
if search_only .; then
  expect "no candidate, DIR searchable but not listable" 0 ""
fi

fixture no-candidate-search-only-config
mkdir -p "$F/.config"
if search_only .config; then
  expect "no candidate, .config/ searchable but not listable" 0 ""
fi

fixture no-candidate-search-only-config-mise
mkdir -p "$F/.config/mise"
if search_only .config/mise; then
  expect "no candidate, .config/mise/ searchable but not listable" 0 ""
fi

fixture no-candidate-search-only-mise
mkdir -p "$F/mise"
if search_only mise; then
  expect "no candidate, mise/ searchable but not listable" 0 ""
fi

# =====================================================================
# directories searchable but not listable: their candidates are read
# =====================================================================
fixture search-only-dir-nvmrc
put .nvmrc '22'
if search_only .; then
  expect ".nvmrc in a DIR searchable but not listable" 0 "" node=22 node_source=.nvmrc
fi

fixture search-only-config-mise
mise_node .config/mise/config.toml 22
if search_only .config; then
  expect ".config/mise/config.toml under a .config/ searchable but not listable" 0 "" node=22 node_source=.config/mise/config.toml
fi

fixture search-only-dir-lock
put package.json 'not json'
put pnpm-lock.yaml "lockfileVersion: '9.0'"
if search_only .; then
  expect "unparseable package.json with pnpm-lock.yaml in a DIR searchable but not listable" 2 "pnpm-lock.yaml" pnpm_rejected=true
fi

fixture search-only-dir-lock-symlink-to-dir
put package.json 'not json'
mkdir -p "$F/lockdir"
ln -s lockdir "$F/pnpm-lock.yaml"
if search_only .; then
  expect "unparseable package.json, pnpm-lock.yaml a symlink to a directory in a DIR searchable but not listable" 2 "pnpm-lock.yaml" pnpm_rejected=true
fi

# =====================================================================
# package.json in each skipped state; reading continues with .nvmrc
# =====================================================================
fixture package-symlink
put real.json '{"devEngines": {"runtime": {"name": "node", "version": "20"}}}'
ln -s real.json "$F/package.json"
put .nvmrc '22'
expect "package.json is a symlink" 1 "package.json is a symlink" node=22 node_source=.nvmrc

fixture package-not-regular
mkdir -p "$F/package.json"
put .nvmrc '22'
expect "package.json is a directory" 1 "package.json is not a regular file" node=22 node_source=.nvmrc

fixture package-unreadable
put package.json '{"devEngines": {"runtime": {"name": "node", "version": "20"}}}'
put .nvmrc '22'
if unreadable package.json; then
  expect "package.json cannot be read" 1 "package.json cannot be read" node=22 node_source=.nvmrc
fi

fixture package-not-json
put package.json '{"devEngines":'
put .nvmrc '22'
expect "package.json is not JSON" 1 "package.json does not parse as JSON" node=22 node_source=.nvmrc

fixture package-not-object
put package.json '["pnpm@9.15.0"]'
put .nvmrc '22'
expect "package.json is not a JSON object" 1 "package.json is not a JSON object" node=22 node_source=.nvmrc

fixture package-not-json-lock
put package.json 'not json'
put pnpm-lock.yaml "lockfileVersion: '9.0'"
expect "unparseable package.json with pnpm-lock.yaml" 2 "package.json does not parse as JSON, so no pnpm pin was read, and \`pnpm-lock.yaml\` exists" pnpm_rejected=true

fixture package-symlink-lock
put real.json '{"packageManager": "pnpm@9.15.0"}'
ln -s real.json "$F/package.json"
put pnpm-lock.yaml "lockfileVersion: '9.0'"
expect "package.json a symlink, with pnpm-lock.yaml" 2 "package.json is a symlink, so no pnpm pin was read" pnpm_rejected=true

fixture package-not-json-nested-lock
put package.json 'not json'
put packages/app/pnpm-lock.yaml "lockfileVersion: '9.0'"
expect "unparseable package.json with a nested pnpm-lock.yaml" 2 "packages/app/pnpm-lock.yaml" pnpm_rejected=true

fixture package-not-json-ignored-lock
put package.json 'not json'
put node_modules/x/pnpm-lock.yaml "lockfileVersion: '9.0'"
put .git/pnpm-lock.yaml "lockfileVersion: '9.0'"
expect "unparseable package.json, pnpm-lock.yaml only under node_modules/ and .git/" 1 "package.json"

fixture package-not-json-symlinked-lock
mkdir -p "$TMP/outside-lock"
printf '%s\n' "lockfileVersion: '9.0'" > "$TMP/outside-lock/pnpm-lock.yaml"
put package.json 'not json'
ln -s "$TMP/outside-lock" "$F/linked"
expect "unparseable package.json, pnpm-lock.yaml only through a symlinked directory" 1 "package.json"

fixture package-not-json-lock-symlink-to-dir
put package.json 'not json'
mkdir -p "$F/lockdir"
ln -s lockdir "$F/pnpm-lock.yaml"
expect "unparseable package.json, pnpm-lock.yaml a symlink to a directory" 2 "pnpm-lock.yaml" pnpm_rejected=true

# =====================================================================
# pnpm
# =====================================================================
fixture pnpm-pinned
put package.json '{"packageManager": "pnpm@9.15.0"}'
expect "pnpm pinned without a hash" 0 "" pnpm=9.15.0

fixture pnpm-prerelease
put package.json '{"packageManager": "pnpm@10.0.0-rc.1"}'
expect "pnpm pinned to a prerelease" 0 "" pnpm=10.0.0-rc.1

fixture pnpm-sha512
put package.json "{\"packageManager\": \"pnpm@9.15.0+sha512.$HASH\"}"
expect "pnpm pinned with a sha512 hash" 0 "" pnpm=9.15.0 "pnpm_sha512=$HASH"

fixture pnpm-other-suffix
put package.json '{"packageManager": "pnpm@9.15.0+sha256.abc"}'
expect "pnpm pinned with another suffix" 1 "pnpm@9.15.0+sha256.abc" pnpm=9.15.0

fixture node-and-pnpm
put package.json "{\"devEngines\": {\"runtime\": {\"name\": \"node\", \"version\": \"22.11.0\"}}, \"packageManager\": \"pnpm@9.15.0+sha512.$HASH\"}"
expect "Node and pnpm together, in output order" 0 "" node=22.11.0 node_source=package.json pnpm=9.15.0 "pnpm_sha512=$HASH"

i=0
for pin in 'pnpm@' 'pnpm@9' 'pnpm@latest' 'pnpm@file:../x' 'pnpm@9.15.0;touch x'; do
  i=$((i + 1))
  fixture "pnpm-rejected-$i"
  put package.json "{\"packageManager\": \"$pin\"}"
  expect "pnpm rejected: $pin" 1 "$pin" pnpm_rejected=true
done

fixture pnpm-devengines
put package.json '{"devEngines": {"packageManager": {"name": "pnpm", "version": "10.1.0"}}}'
expect "pnpm pinned in devEngines.packageManager" 0 "" pnpm=10.1.0

fixture pnpm-devengines-array
put package.json '{"devEngines": {"packageManager": [{"name": "npm", "version": "10.9.0"}, {"name": "pnpm", "version": "10.1.0"}]}}'
expect "pnpm pinned in a devEngines.packageManager array" 0 "" pnpm=10.1.0

fixture pnpm-devengines-beside-other
put package.json "{\"devEngines\": {\"packageManager\": {\"name\": \"pnpm\", \"version\": \"10.1.0\"}}, \"packageManager\": \"pnpm@9.15.0+sha512.$HASH\"}"
expect "devEngines.packageManager before a different packageManager, no hash" 0 "" pnpm=10.1.0

fixture pnpm-devengines-beside-rejected
put package.json '{"devEngines": {"packageManager": {"name": "pnpm", "version": "10.1.0"}}, "packageManager": "pnpm@latest"}'
expect "devEngines.packageManager decides over a packageManager no install uses" 0 "" pnpm=10.1.0

fixture pnpm-devengines-same-hash
put package.json "{\"devEngines\": {\"packageManager\": {\"name\": \"pnpm\", \"version\": \"10.1.0\"}}, \"packageManager\": \"pnpm@10.1.0+sha512.$HASH\"}"
expect "devEngines.packageManager pin takes the hash of the same packageManager pin" 0 "" pnpm=10.1.0 "pnpm_sha512=$HASH"

fixture pnpm-devengines-range
put package.json '{"devEngines": {"packageManager": {"name": "pnpm", "version": ">=10"}}, "packageManager": "pnpm@10.1.0"}'
expect "range in devEngines.packageManager" 1 ">=10" pnpm_rejected=true

fixture pnpm-devengines-range-after-long-entry
printf -v long '%400s' ''
long=${long// /x}
put package.json "{\"devEngines\": {\"packageManager\": [{\"name\": \"npm\", \"version\": \"$long\"}, {\"name\": \"pnpm\", \"version\": \"^10.0.0\"}]}}"
expect "range in devEngines.packageManager after a long entry" 1 "^10.0.0" pnpm_rejected=true

fixture pnpm-devengines-two-entries
put package.json '{"devEngines": {"packageManager": [{"name": "pnpm", "version": "10.1.0"}, {"name": "pnpm", "version": "9.15.0"}]}}'
expect "devEngines.packageManager with two pnpm entries" 1 "devEngines.packageManager" pnpm_rejected=true

fixture pnpm-devengines-two-entries-after-long-entry
put package.json "{\"devEngines\": {\"packageManager\": [{\"name\": \"npm\", \"version\": \"$long\"}, {\"name\": \"pnpm\", \"version\": \"10.1.0\"}, {\"name\": \"pnpm\", \"version\": \"9.15.0\"}]}}"
expect "devEngines.packageManager with two pnpm entries after a long entry" 1 '"version": "9.15.0"' pnpm_rejected=true

fixture pnpm-devengines-no-version
put package.json '{"devEngines": {"packageManager": {"name": "pnpm"}}, "packageManager": "pnpm@9.15.0"}'
expect "devEngines.packageManager pnpm entry with no version leaves packageManager" 0 "" pnpm=9.15.0

fixture both-rejected
put package.json '{"packageManager": "pnpm@latest"}'
put .nvmrc 'lts/*'
expect "Node and pnpm both rejected" 2 "" node_rejected=true pnpm_rejected=true

fixture pnpm-unpinned-lock
put package.json '{"packageManager": "npm@10.9.0"}'
put pnpm-lock.yaml "lockfileVersion: '9.0'"
expect "no pnpm pin, with pnpm-lock.yaml" 0 ""

fixture pnpm-unpinned
put package.json '{"name": "x"}'
expect "no pnpm pin, without pnpm-lock.yaml" 0 ""

# =====================================================================
# warning prefixes
# =====================================================================
fixture warning-local
put .nvmrc '>=22'
GH=false
expect "warning prefix outside GitHub Actions" 1 "toolchain-versions: warning: .nvmrc" node_rejected=true

fixture warning-github
put .nvmrc '>=22'
GH=true
expect "::warning:: prefix under GitHub Actions" 1 "::warning::.nvmrc" node_rejected=true
GH=false

# =====================================================================
# exit 2
# =====================================================================
fixture usage
put a-file 'x'
expect_usage "two arguments" "" "$F" "$F"
expect_usage "a file, not a directory" "" "$F/a-file"
expect_usage "a missing path" "" "$F/missing"
expect_usage "an empty path" "" ""
mkdir -p "$TMP/no-python"
expect_usage "no python3 on PATH" "$TMP/no-python" "$F"
mkdir -p "$TMP/old-python"
printf '%s\n' '#!/bin/sh' 'exit 1' > "$TMP/old-python/python3"
chmod +x "$TMP/old-python/python3"
expect_usage "python3 older than 3.11" "$TMP/old-python" "$F"

# DIR defaults to `.`.
fixture default-dir
put .nvmrc '22'
out=$(cd "$F" && GITHUB_ACTIONS=false "$BASH_BIN" "$TV" 2>&1)
if [ "$out" = "$(printf '%s\n' node=22 node_source=.nvmrc)" ]; then
  pass=$((pass + 1))
  echo "PASS [no argument reads .]"
else
  fail=$((fail + 1))
  echo "FAIL [no argument reads .] got: $out"
fi

# =====================================================================
echo
echo "toolchain-versions self-test: $pass passed, $fail failed."
[ "$fail" -eq 0 ]
