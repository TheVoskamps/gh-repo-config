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
# DIR is the directory to read, `.` when omitted. The script reads files
# under DIR only, and never executes, sources or installs anything from it
# or touches the network. JSON is parsed with jq, mise's TOML with awk.
#
# Output: zero or more key=value lines on stdout, in this order, each value
# validated before it is printed and never empty, so the output can be
# appended to $GITHUB_OUTPUT or read with `.` as it stands:
#
#   node           MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, from the first
#                  of package.json devEngines.runtime, mise.toml, .mise.toml
#                  and .tool-versions that specifies Node
#   node_source    the file `node` came from, relative to DIR
#   node_rejected  true: that first candidate is not a single exact version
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
#   2 -- more than one argument, DIR is not a directory, or no jq on PATH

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

# A Node version, optionally prefixed v, and a pnpm release, unanchored.
NODE_ERE='v?[0-9]+([.][0-9]+)?([.][0-9]+)?'
PNPM_ERE='[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z-]+([.][0-9A-Za-z-]+)*)?'

NODE_FORM='MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v'
PNPM_FORM='X.Y.Z with an optional -prerelease'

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

# A UTF-8 byte-order mark, which the awk readers drop from a file's first
# line so that line is read like any other.
BOM=$(printf '\357\273\277')

# mise_result <path> -- reads the mise file DIR/<path> and prints `none`
# when it names no Node tool, `ok <version>` when its [tools] table has
# exactly one node, nodejs or core:node key holding one quoted version and
# nothing else names Node, and `rejected` otherwise.
#
# A Node tool is named by such a key under [tools] or [[tools]], by a table
# or array-of-tables header [tools.<node>…], by a dotted key <node>.… under
# [tools], or, before any header, by a dotted key tools.<node>… or a
# `tools =` inline table with a <node> key. Each key segment is matched
# bare, double-quoted (escapes decoded) or single-quoted. A value spanning
# several lines, such as a multi-line array, inline table or string, is
# read to its end, so none of its lines is taken for a header or key.
#
# Both awk readers run in the C locale, so bytes that are not valid in the
# caller's locale cannot abort them, and send their stderr nowhere, since
# an awk error quotes the record it failed on.
mise_result() {
  LC_ALL=C awk -v q="'" -v ere="$NODE_ERE" -v bom="$BOM" '
    function is_node(k) { return k == "node" || k == "nodejs" || k == "core:node" }
    function blank(c) { return c == " " || c == "\t" }
    function hexval(h,   i, c, v) {
      v = 0
      for (i = 1; i <= length(h); i++) {
        c = index("0123456789abcdef", tolower(substr(h, i, 1)))
        if (!c) return -1
        v = v * 16 + c - 1
      }
      return v
    }
    # keypath(s, stop) -- parses the dotted key that opens s, after any
    # blanks, into KS[1..KN], and returns the offset in s of the character
    # after it, which must be one of stop, or 0 when s opens with no such key.
    function keypath(s, stop,   i, j, n, c, seg, len, v) {
      KN = 0
      i = 1
      n = length(s)
      for (;;) {
        while (i <= n && blank(substr(s, i, 1))) i++
        c = substr(s, i, 1)
        seg = ""
        if (c == "\"") {
          for (i++; ; i++) {
            if (i > n) return 0
            c = substr(s, i, 1)
            if (c == "\"") break
            if (c != "\\") { seg = seg c; continue }
            c = substr(s, ++i, 1)
            if (c == "u" || c == "U") {
              len = c == "u" ? 4 : 8
              v = hexval(substr(s, i + 1, len))
              if (v < 0 || i + len > n) return 0
              seg = seg (v > 0 && v < 128 ? sprintf("%c", v) : "\001")
              i += len
            } else if (index("btnfre", c)) {
              seg = seg "\001"
            } else {
              seg = seg c
            }
          }
          i++
        } else if (c == q) {
          j = index(substr(s, i + 1), q)
          if (!j) return 0
          seg = substr(s, i + 1, j - 1)
          i += j + 1
        } else {
          while (i <= n && substr(s, i, 1) ~ /[A-Za-z0-9_:-]/) seg = seg substr(s, i++, 1)
          if (seg == "") return 0
        }
        KS[++KN] = seg
        while (i <= n && blank(substr(s, i, 1))) i++
        c = substr(s, i, 1)
        if (c == ".") { i++; continue }
        return c != "" && index(stop, c) ? i : 0
      }
    }
    # scan(s) -- reads s as the next part of a value, carrying the nesting
    # depth D, the open string S and, in the outermost inline table, whether
    # a key is due (K) and whether a key named Node (NODE).
    function scan(s,   i, n, c, p) {
      n = length(s)
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (S != "") {
          if (c == "\\" && (S == "\"" || S == "\"\"\"")) i++
          else if (length(S) == 3 && substr(s, i, 3) == S) { S = ""; i += 2 }
          else if (c == S) S = ""
          continue
        }
        if (K && !blank(c)) {
          K = 0
          p = keypath(substr(s, i), "=")
          if (p) {
            if (is_node(KS[1])) NODE = 1
            i += p - 1
            continue
          }
        }
        if (c == "#") break
        if (substr(s, i, 3) == "\"\"\"" || substr(s, i, 3) == q q q) { S = substr(s, i, 3); i += 2 }
        else if (c == "\"" || c == q) S = c
        else if (c == "{" || c == "[") { if (++D == 1) { TOP = c; K = c == "{" } }
        else if (c == "}" || c == "]") D--
        else if (c == "," && D == 1 && TOP == "{") K = 1
      }
      if (S == "\"" || S == q) S = ""
    }
    # close_value -- ends a value; a `tools =` inline table that named Node
    # is a rejected form.
    function close_value() {
      open = 0
      if (root_tools && NODE) { keys++; bad = 1 }
    }
    BEGIN {
      accepted = "^(\"" ere "\"|" q ere q ")[ \t]*(#.*)?$"
      table = "root"
    }
    NR == 1 && substr($0, 1, 3) == bom { $0 = substr($0, 4) }
    { sub(/\r$/, "") }
    open {
      scan($0)
      if (D <= 0 && S == "") close_value()
      next
    }
    /^[ \t]*\[/ {
      header = $0
      sub(/^[ \t]*\[/, "", header)
      array = sub(/^\[/, "", header)
      table = "other"
      if (keypath(header, "]") && KS[1] == "tools") {
        if (KN == 1) { table = "tools"; tools_array = array }
        else if (is_node(KS[2])) { keys++; bad = 1 }
      }
      next
    }
    {
      p = keypath($0, "=")
      if (!p) next
      value = substr($0, p + 1)
      sub(/^[ \t]+/, "", value)
      root_tools = 0
      if (table == "root" && KS[1] == "tools") {
        if (KN > 1) { if (is_node(KS[2])) { keys++; bad = 1 } }
        else root_tools = 1
      } else if (table == "tools" && is_node(KS[1])) {
        keys++
        if (KN > 1 || tools_array || value !~ accepted) bad = 1
        else {
          match(value, /v?[0-9.]+/)
          found = substr(value, RSTART, RLENGTH)
          sub(/^v/, "", found)
        }
      }
      D = 0; S = ""; K = 0; NODE = 0; TOP = ""
      scan(value)
      open = 1
      if (D <= 0 && S == "") close_value()
    }
    END {
      if (open) close_value()
      if (!keys) print "none"
      else if (keys > 1 || bad) print "rejected"
      else print "ok " found
    }
  ' < "$dir/$1" 2>/dev/null
}

# tool_versions_result -- reads DIR/.tool-versions and prints `none` when
# no line names node or nodejs, `ok <version>` when exactly one does and
# holds one version, and `rejected` otherwise.
tool_versions_result() {
  LC_ALL=C awk -v ere="$NODE_ERE" -v bom="$BOM" '
    NR == 1 && substr($0, 1, 3) == bom { $0 = substr($0, 4) }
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
  ' < "$dir/.tool-versions" 2>/dev/null
}

node=
node_source=
node_rejected=
pnpm=
pnpm_rejected=

# node_from <path> <result> <accepted form> -- applies a candidate's result,
# and fails when the candidate does not specify Node.
node_from() {
  case $2 in
    "ok "*)
      node=${2#ok }
      node_source=$1
      ;;
    rejected)
      node_rejected=true
      warn "$1: Node is not pinned in an accepted form; accepted: $3"
      ;;
    *) return 1 ;;
  esac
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
if node_from package.json "$node_result" "exactly one devEngines.runtime entry named node, whose version is $NODE_FORM"; then
  :
elif readable mise.toml && node_from mise.toml "$(mise_result mise.toml)" "$mise_form"; then
  :
elif readable .mise.toml && node_from .mise.toml "$(mise_result .mise.toml)" "$mise_form"; then
  :
elif readable .tool-versions; then
  node_from .tool-versions "$(tool_versions_result)" \
    "exactly one node or nodejs line holding one version, $NODE_FORM" || true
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
