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
# touches the network. JSON is parsed with jq; the mise files and
# .tool-versions are read line by line with awk, which parses no TOML.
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
#                  or its reader failed or printed nothing
#   pnpm           the pnpm release package.json pins, in
#                  devEngines.packageManager or else packageManager
#   pnpm_rejected  true: the field that decides pnpm is not a release
#
# Warnings go to stderr, one line each: `::warning::<message>` when
# GITHUB_ACTIONS is `true`, `toolchain-versions: warning: <message>`
# otherwise. No warning quotes what a file holds.
#
# Exit codes:
#   0 -- the versions were reported, warnings included
#   2 -- more than one argument, DIR is not a directory, or no jq or no awk
#        on PATH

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
if ! command -v jq >/dev/null 2>&1; then
  die "jq is required, and no jq is on PATH"
fi
if ! command -v awk >/dev/null 2>&1; then
  die "awk is required, and no awk is on PATH"
fi

# A Node version, optionally prefixed v, and a pnpm release, unanchored.
# Each numeric component is 0 or has no leading zero. Neither uses an
# interval expression, which not every awk supports.
NUM_ERE='(0|[1-9][0-9]*)'
VERSION_ERE="${NUM_ERE}([.]${NUM_ERE})?([.]${NUM_ERE})?"
NODE_ERE="v?${VERSION_ERE}"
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

# package_results -- reads DIR/package.json and prints `invalid` when it is
# not one JSON object. Otherwise prints two lines: the Node result of
# devEngines.runtime, then the pnpm result. Each is `none`, `ok <version>`
# or `rejected`, the pnpm one followed by the field it rejected.
#
# jq loads $HOME/.jq as definitions that can redefine builtins such as
# test, so HOME names a path under which no file can exist.
package_results() {
  HOME=/dev/null jq -r -s --arg node_ere "$NODE_ERE" --arg pnpm_ere "$PNPM_ERE" '
    def entries($field; $name):
      (.devEngines | if type == "object" then .[$field] else null end)
      | if type == "array" then .[] else . end
      | select(type == "object" and .name == $name);
    def is($re): type == "string" and test("\\A(" + $re + ")\\z");
    if length == 1 and (.[0] | type) == "object" then
      .[0]
      | ([entries("runtime"; "node")] as $nodes
         | if ($nodes | length) <= 1 and all($nodes[]; has("version") | not) then "none"
           elif ($nodes | length) == 1 and ($nodes[0].version | is($node_ere)) then
             "ok \($nodes[0].version | ltrimstr("v"))"
           else "rejected" end),
        ([entries("packageManager"; "pnpm")] as $pnpms
         | .packageManager as $manager
         | if ($pnpms | length) > 1 then "rejected devEngines.packageManager"
           elif ($pnpms | length) == 1 and ($pnpms[0] | has("version")) then
             if ($pnpms[0].version | is($pnpm_ere)) then "ok \($pnpms[0].version)"
             else "rejected devEngines.packageManager" end
           elif ($manager | type) == "string" and ($manager | startswith("pnpm@")) then
             ($manager | ltrimstr("pnpm@") | split("+") | .[0] // "") as $pin
             | if ($pin | is($pnpm_ere)) then "ok \($pin)" else "rejected packageManager" end
           else "none" end)
    else "invalid" end
  ' < "$dir/package.json" 2>/dev/null || echo invalid
}

# mise_result <path> -- reads the mise file DIR/<path> line by line, without
# parsing TOML, and prints `none` when it mentions no Node tool, `ok
# <version>` when the one mention is a node, nodejs or core:node key, bare
# or quoted, under [tools] holding one quoted version, and `rejected`
# otherwise.
#
# One left-to-right scan reads each line, tracking double- and
# single-quoted strings, the triple-quoted ''' and """ forms included, and
# ends the line at the first # outside them. A header line mentions Node
# when what the scan kept holds node or nodejs as a word, which core:node
# does, and any other line when one of its keys does. A key is the text
# before an `=` outside every quoted string, back to the previous such
# `=`, `,`, `{` or `[`; so a dotted key, a quoted key and a key inside an
# inline table naming Node each count, and a value naming Node, quoted or
# in an array, on the line it opens on does not.
# The keys of each line, a line of a multi-line value included, are read on
# their own as above. A separate scan of each line, from the state the line
# before left, carries a ''' or """ string and the [ brackets still open
# across lines, and a line that starts with either open is never a header
# and never a pin: a key on it naming Node is rejected.
#
# Both awk readers run in the C locale, so bytes that are not valid in the
# caller's locale cannot abort them, and send their stderr nowhere, since
# an awk error quotes the record it failed on.
mise_result() {
  LC_ALL=C awk -v q="'" -v ere="$NODE_ERE" '
    # names_node(s) -- whether s holds node or nodejs as a word. BSD awk
    # fails to match nodejs?[^a-z] against `node =`, hence (js)?.
    function names_node(s) { return s ~ /(^|[^A-Za-z0-9_-])node(js)?([^A-Za-z0-9_-]|$)/ }
    # scan(s, quote) -- reads s as starting inside the string quote opened,
    # or outside every string when quote is empty, and returns s up to its
    # first # outside every quoted string. Sets named when a key before an
    # = outside them names Node, first to the key before the first =
    # outside them, whether or not it names Node, value to the kept text
    # after that first =, opened to the [ outside them less the ], and left
    # to the three quotes of a multi-line string still open at the end of
    # s, or empty.
    # A string opened by three of one quote closes only at the same three,
    # which take up to two more of that quote with them, as TOML lets a
    # multi-line string end in one or two of its own quote.
    function scan(s, quote,    i, c, k, eq, n) {
      k = ""; named = eq = opened = 0; first = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (quote != "") {
          if (length(quote) == 3 && substr(s, i, 3) == quote) {
            for (n = 0; n < 2 && substr(s, i + 3, 1) == c; n++) { k = k c; i++ }
            k = k quote; i += 2; quote = ""; continue
          }
          if (c == quote) quote = ""
          else if (c == "\\" && substr(quote, 1, 1) == "\"") { i++; c = c substr(s, i, 1) }
        } else if (c == "#") break
        else if (c == "\"" || c == q) {
          if (substr(s, i, 3) == c c c) { quote = c c c; k = k quote; i += 2; continue }
          quote = c
        }
        else if (c == "=") {
          if (names_node(k)) named = 1
          if (!eq) { eq = i; first = k }
          k = ""; continue
        } else if (c == "," || c == "{" || c == "[") {
          if (c == "[") opened++
          k = ""; continue
        } else if (c == "]") opened--
        k = k c
      }
      s = substr(s, 1, i - 1)
      value = eq ? substr(s, eq + 1) : ""
      left = length(quote) == 3 ? quote : ""
      return s
    }
    BEGIN {
      name = "(node|nodejs|core:node)"
      key = "^[ \t]*(" name "|\"" name "\"|" q name q ")[ \t]*$"
      accepted = "^[ \t]*(\"" ere "\"|" q ere q ")[ \t]*$"
    }
    {
      sub(/\r$/, "")
      inside = open != "" || depth > 0
      scan($0, open)
      open = left; depth += opened
      if (depth < 0) depth = 0
      line = scan($0, "")
      if (!inside && line ~ /^[ \t]*\[/) {
        tools = line ~ /^[ \t]*\[[ \t]*tools[ \t]*\][ \t]*$/
        if (names_node(line)) { keys++; bad = 1 }
        next
      }
      if (!named) next
      keys++
      if (tools && !inside && first ~ key && value ~ accepted) { found = value; gsub(/[^0-9.]/, "", found) } else bad = 1
    }
    END {
      if (!keys) print "none"
      else if (keys > 1 || bad) print "rejected"
      else print "ok " found
    }
  ' < "$dir/$1" 2>/dev/null
}

# tool_versions_result <path> -- reads DIR/<path> as a .tool-versions file
# and prints `none` when no line names node or nodejs, `ok <version>` when
# exactly one does and holds one version, and `rejected` otherwise.
tool_versions_result() {
  LC_ALL=C awk -v ere="$NODE_ERE" '
    { sub(/\r$/, ""); sub(/#.*/, "") }
    $1 == "node" || $1 == "nodejs" {
      lines++
      if (NF == 2 && $2 ~ ("^" ere "$")) { found = $2; sub(/^v/, "", found) } else bad = 1
    }
    END {
      if (!lines) print "none"
      else if (lines > 1 || bad) print "rejected"
      else print "ok " found
    }
  ' < "$dir/$1" 2>/dev/null
}

node=
node_source=
node_rejected=
pnpm=
pnpm_rejected=

# node_from <path> <result> <accepted form> -- applies a candidate's result,
# and fails when the candidate does not specify Node. A result that is not
# `none`, `rejected` or `ok` followed by a version without its v, such as
# the empty one a failed awk leaves, is rejected with a warning of its own,
# so a reader that breaks never passes for a file that pins nothing.
node_from() {
  case $2 in
    none) return 1 ;;
    rejected)
      node_rejected=true
      warn "$1: Node is not pinned in an accepted form; accepted: $3"
      ;;
    *)
      if [[ $2 =~ $NODE_RESULT_RE ]]; then
        node=${2#ok }
        node_source=$1
      else
        node_rejected=true
        warn "$1: the file could not be read for its Node version; accepted: $3"
      fi
      ;;
  esac
}
NODE_RESULT_RE="^ok $VERSION_ERE\$"

# awk_candidate <path> <reader> <accepted form> -- applies the result
# <reader> prints for the candidate DIR/<path>, a reader that fails
# counting as one that printed nothing.
awk_candidate() {
  local result
  result=$("$2" "$1") || result=
  node_from "$1" "$result" "$3"
}

node_result=none
pnpm_result=none
if readable package.json; then
  package=$(package_results)
  if [ "$package" = invalid ]; then
    warn "package.json does not parse as a JSON object; skipped"
  else
    node_result=${package%%$'\n'*}
    pnpm_result=${package#*$'\n'}
  fi
fi

mise_form="[tools] node, nodejs or core:node set to one quoted $NODE_FORM"
if readable .mise.toml && awk_candidate .mise.toml mise_result "$mise_form"; then
  :
elif readable mise.toml && awk_candidate mise.toml mise_result "$mise_form"; then
  :
elif readable .tool-versions && awk_candidate .tool-versions tool_versions_result \
  "exactly one node or nodejs line holding one version, $NODE_FORM"; then
  :
else
  node_from package.json "$node_result" \
    "exactly one devEngines.runtime entry named node, whose version is $NODE_FORM" || true
fi

case $pnpm_result in
  "ok "*) pnpm=${pnpm_result#ok } ;;
  "rejected devEngines.packageManager")
    pnpm_rejected=true
    warn "package.json devEngines.packageManager: pnpm is not pinned in an accepted form; accepted: exactly one entry named pnpm, whose version is $PNPM_FORM"
    ;;
  "rejected packageManager")
    pnpm_rejected=true
    warn "package.json packageManager: pnpm is not pinned in an accepted form; accepted: pnpm@$PNPM_FORM, then an optional +suffix"
    ;;
esac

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
