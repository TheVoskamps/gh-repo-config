#!/usr/bin/env bash
#
# toolchain-versions.sh
#
# Reports the Node and pnpm versions a repo pins, read from the repo's own
# version files, so GitHub workflows, CodeBuild buildspecs and developers
# all set up the same toolchain.
#
# Installed at <repo-root>/.github/scripts/toolchain-versions.sh by the
# converger (VERBATIM_SCRIPTS in src/converge/files.ts), alongside its
# self-test test-toolchain-versions.sh.
#
# Usage: toolchain-versions.sh [DIR]
#
# DIR is the directory to read, `.` when omitted. The script opens only the
# version files it names under DIR, following a symlink among them wherever
# it leads, and never executes, sources or installs anything from DIR or
# touches the network. The mise files and package.json are parsed with
# dasel v3, 3.12.0 or later, which must be on PATH, after any UTF-8
# byte-order mark at their start is removed; .tool-versions is read with a
# bash read loop.
#
# Output: zero or more key=value lines on stdout, in this order, each value
# validated before it is printed and never empty, so the output can be
# appended to $GITHUB_OUTPUT or read with `.` as it stands:
#
#   node           MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, from the first
#                  of .mise.toml, mise.toml, .tool-versions and package.json
#                  devEngines.runtime that specifies Node: the order a
#                  developer's shell activates them in, since mise or an
#                  asdf-style tool starts Node before its package manager
#                  reads devEngines
#   node_source    the file `node` came from, relative to DIR
#   node_rejected  true: that first candidate is not a single exact version,
#                  or is a mise file dasel could not read; or no earlier
#                  candidate specifies Node and package.json is unusable
#   pnpm           the pnpm release package.json pins, in
#                  devEngines.packageManager or else packageManager
#   pnpm_rejected  true: the field that decides pnpm is not a release, or
#                  package.json is unusable -- one that exists but that
#                  dasel cannot read as a JSON object
#
# Warnings go to stderr, one line each: `::warning::<message>` when
# GITHUB_ACTIONS is `true`, `toolchain-versions: warning: <message>`
# otherwise. No warning quotes what a file holds.
#
# Exit codes:
#   0 -- the versions were reported, warnings included
#   2 -- more than one argument, DIR is not a directory, or no dasel on PATH
#        that is major version 3 and 3.12.0 or later

set -euo pipefail

die() {
  printf 'toolchain-versions: error: %s\n' "$1" >&2
  exit 2
}

if [ "$#" -gt 1 ]; then
  die "takes at most one argument, got $#; usage: toolchain-versions.sh [DIR]"
fi
dir=${1-.}
if [ ! -d "$dir" ]; then
  die "'$dir' is not a directory"
fi
if ! command -v dasel >/dev/null 2>&1; then
  die "dasel v3 is required, and no dasel is on PATH"
fi
# The queries below need features added within 3.x, and before 3.12.0 dasel
# reads some invalid TOML or JSON as an empty or partial document instead of
# failing, which would pass for a file that pins nothing. A 3.12.0
# prerelease, such as 3.12.0-rc.1, precedes 3.12.0 and is older too.
dasel_version=$(dasel version 2>/dev/null) || dasel_version=
if [[ ! $dasel_version =~ ^v?3[.]([0-9]+)([.]([0-9]+))?([.-].*)?$ ]]; then
  die "dasel v3 is required, and the dasel on PATH is not version 3"
fi
dasel_minor=${BASH_REMATCH[1]}
dasel_patch=${BASH_REMATCH[3]}
dasel_rest=${BASH_REMATCH[4]}
if [[ $dasel_minor =~ ^0*([0-9]|1[01])$ ]] \
  || { [[ $dasel_minor =~ ^0*12$ && $dasel_patch =~ ^0*$ ]] && [[ $dasel_rest == -* ]]; }; then
  die "dasel 3.12.0 or later is required, and the dasel on PATH is older"
fi

# A Node version, optionally prefixed v, and a pnpm release, unanchored.
# Each numeric component is 0 or has no leading zero.
NUM_ERE='(0|[1-9][0-9]*)'
VERSION_ERE="${NUM_ERE}([.]${NUM_ERE})?([.]${NUM_ERE})?"
NODE_ERE="v?(${VERSION_ERE})"
PNPM_ERE="${NUM_ERE}[.]${NUM_ERE}[.]${NUM_ERE}(-[0-9A-Za-z-]+([.][0-9A-Za-z-]+)*)?"

NODE_FORM='MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v, no component with a leading zero'
PNPM_FORM='X.Y.Z with an optional -prerelease, no component of X.Y.Z with a leading zero'

warn() {
  if [ "${GITHUB_ACTIONS-}" = true ]; then
    printf '::warning::%s\n' "$1" >&2
  else
    printf 'toolchain-versions: warning: %s\n' "$1" >&2
  fi
}

# readable <path> -- whether DIR/<path> is a file the script can read,
# through any symlink.
readable() {
  [ -f "$dir/$1" ] && [ -r "$dir/$1" ]
}

# query <format> <path> <query> -- runs the dasel query on DIR/<path> read
# as <format> and prints its result as compact JSON, a string in double
# quotes, and fails when dasel does. dasel's stderr goes nowhere, since its
# parse errors quote the input. -c /dev/null names an empty config, since
# without -c a query loads ~/dasel.yaml from the account's home directory,
# whatever HOME says, and fails on every query when that file does not
# parse. A UTF-8 byte-order mark at the start of the file, which npm and
# mise accept, is read off before dasel reads the rest, so the file is read
# as if the mark were absent whatever the dasel on PATH does with one:
# read in the C locale counts bytes, and leaves the shared stdin right
# after the bytes it consumed, so dasel's stdin starts right after the mark.
query() {
  local LC_ALL=C mark=''
  IFS= read -r -d '' -n 3 mark < "$dir/$2" || true
  if [ "$mark" = $'\xef\xbb\xbf' ]; then
    { IFS= read -r -d '' -n 3 mark && dasel -c /dev/null -i "$1" -o json --compact "$3"; } < "$dir/$2" 2>/dev/null
  else
    dasel -c /dev/null -i "$1" -o json --compact "$3" < "$dir/$2" 2>/dev/null
  fi
}

# append <var> -- appends its stdin to the variable <var>. Each query below
# is fed in from a quoted heredoc, so its $names stay dasel variables rather
# than shell expansions, and is read with the read builtin, since the
# script runs no program but dasel.
append() {
  local text
  IFS= read -r -d '' text || true
  printf -v "$1" '%s%s' "${!1-}" "$text"
}

# A query's `entries` prelude sets $entries to the objects named $name in
# devEngines.<$field>, an object or an array of them, skipping every value
# that is not an object with a string name, and $one to the single such
# entry, or to an empty object when there is not exactly one.
append ENTRIES <<'DASEL'
$de = $root.has("devEngines") ? $root.devEngines : null;
$f = typeOf($de) == "map" ? ($de.has($field) ? $de.get($field) : null) : null;
$list = typeOf($f) == "array" ? $f : [$f];
$entries = $list.filter(typeOf($this) == "map" ? (has("name") ? (typeOf(name) == "string" ? name == $name : false) : false) : false);
$one = len($entries) == 1 ? $entries[0] : {};
DASEL

# Prints "map" when package.json is a single JSON object.
append PACKAGE_QUERY <<'DASEL'
typeOf($root)
DASEL

# Prints "none" when devEngines.runtime has no node entry, or one with no
# version; "ok <version>" when its one node entry has a string version; and
# "rejected" otherwise. <version> is not yet validated.
append RUNTIME_QUERY <<'DASEL'
$field = "runtime"; $name = "node";
DASEL
RUNTIME_QUERY+=$ENTRIES
append RUNTIME_QUERY <<'DASEL'
if (len($entries) == 0) { "none" }
elseif (len($entries) > 1) { "rejected" }
elseif ($one.has("version") == false) { "none" }
elseif (typeOf($one.version) == "string") { "ok " + $one.version }
else { "rejected" }
DASEL

# Prints "<field> <version>" for the field that decides pnpm;
# "rejected devEngines.packageManager" when that field has more than one
# pnpm entry, or its one pnpm entry has a version that is not a string; and
# "none" when neither field decides it: no pnpm entry, or one with no
# version, and a packageManager naming no pnpm. A packageManager that is
# not a string names no pnpm. <version> is not yet validated.
append PNPM_QUERY <<'DASEL'
$field = "packageManager"; $name = "pnpm";
DASEL
PNPM_QUERY+=$ENTRIES
append PNPM_QUERY <<'DASEL'
$pm = $root.has("packageManager") ? $root.packageManager : null;
$named = typeOf($pm) == "string" ? $pm.startsWith("pnpm@") : false;
$parts = $named ? $pm.trimPrefix("pnpm@").split("+") : [""];
if (len($entries) > 1) { "rejected devEngines.packageManager" }
elseif ($one.has("version")) {
  typeOf($one.version) == "string" ? "devEngines.packageManager " + $one.version : "rejected devEngines.packageManager"
}
elseif ($named) { "packageManager " + $parts[0] }
else { "none" }
DASEL

# Prints "none" when the tools table has no node, nodejs or core:node key;
# "ok <version>" when it has exactly one and its value is a string; and
# "rejected" otherwise. <version> is not yet validated. Keys outside tools
# are never read, as mise reads none of them for a tool.
append MISE_QUERY <<'DASEL'
$tools = typeOf($root) == "map" ? ($root.has("tools") ? $root.tools : null) : null;
$keys = typeOf($tools) == "map" ? $tools.keys().filter($this == "node" || $this == "nodejs" || $this == "core:node") : [];
$value = len($keys) == 1 ? $tools.get($keys[0]) : null;
if (len($keys) == 0) { "none" }
elseif (len($keys) > 1) { "rejected" }
elseif (typeOf($value) == "string") { "ok " + $value }
else { "rejected" }
DASEL

# mise_result <path> -- prints the Node result of the mise file DIR/<path>:
# `none`, `ok <version>` with any v removed, `rejected`, or `unreadable`
# when dasel fails on it or prints anything else.
mise_result() {
  local result
  result=$(query toml "$1" "$MISE_QUERY") || result=
  if [ "$result" = '"none"' ] || [ "$result" = '"rejected"' ]; then
    printf '%s\n' "${result//\"/}"
  elif [[ $result =~ ^\"ok\ $NODE_ERE\"$ ]]; then
    printf 'ok %s\n' "${BASH_REMATCH[1]}"
  elif [[ $result =~ ^\"ok\  ]]; then
    echo rejected
  else
    echo unreadable
  fi
}

# tool_versions_result <path> -- reads DIR/<path> as a .tool-versions file
# and prints `none` when no line names node or nodejs, `ok <version>` with
# any v removed when exactly one does and holds one version, and `rejected`
# otherwise. Reads in the C locale, so bytes that are not valid in the
# caller's locale are read as any other.
tool_versions_result() {
  local LC_ALL=C line word version extra lines=0 found='' bad=''
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    # Splits the line into its first word, its second, and the rest, each
    # with the blanks and any carriage return around it removed.
    line=${line//[[:space:]]/ }
    line=${line#"${line%%[! ]*}"}
    word=${line%% *}
    line=${line#"$word"}
    line=${line#"${line%%[! ]*}"}
    version=${line%% *}
    extra=${line#"$version"}
    extra=${extra// /}
    if [ "$word" != node ] && [ "$word" != nodejs ]; then
      continue
    fi
    lines=$((lines + 1))
    if [ -z "$extra" ] && [[ $version =~ ^$NODE_ERE$ ]]; then
      found=${BASH_REMATCH[1]}
    else
      bad=1
    fi
  done < "$dir/$1" 2>/dev/null
  if [ "$lines" -eq 0 ]; then
    echo none
  elif [ "$lines" -gt 1 ] || [ -n "$bad" ]; then
    echo rejected
  else
    echo "ok $found"
  fi
}

node=
node_source=
node_rejected=
pnpm=
pnpm_rejected=

# node_from <path> <result> <accepted form> -- applies a candidate's
# result, and fails when the candidate does not specify Node.
node_from() {
  case $2 in
    none) return 1 ;;
    "ok "*)
      node=${2#ok }
      node_source=$1
      ;;
    unreadable)
      node_rejected=true
      warn "$1: the file could not be read as TOML; accepted: $3"
      ;;
    unusable)
      # An unusable package.json was already warned about where it was read.
      node_rejected=true
      ;;
    *)
      node_rejected=true
      warn "$1: Node is not pinned in an accepted form; accepted: $3"
      ;;
  esac
}

# package.json is read first, since an unusable one decides pnpm too; it is
# applied as a Node candidate only after the others. An unusable one sets
# both results to `unusable`, which rejects pnpm always and Node when no
# earlier candidate specifies it.
runtime_result=none
pnpm_result='"none"'
if readable package.json; then
  package=$(query json package.json "$PACKAGE_QUERY") || package=
  runtime=
  if [ "$package" = '"map"' ]; then
    runtime=$(query json package.json "$RUNTIME_QUERY") || runtime=
    pnpm_result=$(query json package.json "$PNPM_QUERY") || pnpm_result=
  fi
  if [ "$runtime" = '"none"' ] || [ "$runtime" = '"rejected"' ]; then
    runtime_result=${runtime//\"/}
  elif [[ $runtime =~ ^\"ok\ $NODE_ERE\"$ ]]; then
    runtime_result="ok ${BASH_REMATCH[1]}"
  elif [[ $runtime =~ ^\"ok\  ]]; then
    runtime_result=rejected
  else
    runtime=
  fi
  # A query that fails, or prints a result in no form its query can print,
  # makes package.json unusable, as dasel failing to read it as JSON does.
  if [ -z "$runtime" ] || [[ ! $pnpm_result =~ ^\"(none|(rejected\ )?(devEngines[.])?packageManager[\ \"]) ]]; then
    warn "package.json could not be read as a JSON object, so neither Node nor pnpm is taken from it; accepted: a JSON object"
    runtime_result=unusable
    pnpm_result=unusable
  fi
fi

mise_form="a tools table with exactly one of node, nodejs and core:node, set to a string that is $NODE_FORM"
if readable .mise.toml && node_from .mise.toml "$(mise_result .mise.toml)" "$mise_form"; then
  :
elif readable mise.toml && node_from mise.toml "$(mise_result mise.toml)" "$mise_form"; then
  :
elif readable .tool-versions && node_from .tool-versions "$(tool_versions_result .tool-versions)" \
  "exactly one node or nodejs line holding one version, $NODE_FORM"; then
  :
else
  node_from package.json "$runtime_result" \
    "exactly one devEngines.runtime entry named node, whose version is $NODE_FORM" || true
fi

if [ "$pnpm_result" = unusable ]; then
  pnpm_rejected=true
elif [[ $pnpm_result =~ ^\"(devEngines[.])?packageManager\ ($PNPM_ERE)\"$ ]]; then
  pnpm=${BASH_REMATCH[2]}
elif [[ $pnpm_result =~ ^\"(rejected\ )?devEngines[.]packageManager[\ \"] ]]; then
  pnpm_rejected=true
  warn "package.json devEngines.packageManager: pnpm is not pinned in an accepted form; accepted: exactly one entry named pnpm, whose version is $PNPM_FORM"
elif [[ $pnpm_result =~ ^\"packageManager\  ]]; then
  pnpm_rejected=true
  warn "package.json packageManager: pnpm is not pinned in an accepted form; accepted: pnpm@$PNPM_FORM, then an optional +suffix"
fi

# emit <key> <value> -- prints key=value when the value is set.
emit() {
  if [ -n "$2" ]; then
    printf '%s=%s\n' "$1" "$2"
  fi
}

emit node "$node"
emit node_source "$node_source"
emit node_rejected "$node_rejected"
emit pnpm "$pnpm"
emit pnpm_rejected "$pnpm_rejected"
