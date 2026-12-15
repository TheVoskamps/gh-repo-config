#!/usr/bin/env bash
#
# auto-rebase-lockfile-regen.sh
#
# Shipped byte-for-byte by this repo's converger (src/converge/files.ts's
# VERBATIM_SCRIPTS) into the target repo at
# .github/scripts/auto-rebase-lockfile-regen.sh. It has NO placeholders.
#
# Regenerate npm and pnpm lockfiles that are desynced from their
# manifest, the single most common Dependabot failure: package.json
# bumped, but package-lock.json / pnpm-lock.yaml not regenerated to
# match, so the dependency-install gate (`npm ci --ignore-scripts` /
# `pnpm install --frozen-lockfile --ignore-scripts`) fails. This is the
# shape of the recurring DIRTY Dependabot PRs.
#
# The caller (.github/workflows/auto-rebase-prs.yml) runs this with the
# PR head branch already checked out. This script does NOT commit, push,
# or touch git history -- it only mutates the lockfiles in the working
# tree and reports, via its exit code, whether a commit-and-force-push
# is warranted. Keeping git out of this script makes it cheaply
# self-testable (see test-auto-rebase-lockfile-regen.sh).
#
# Acts ONLY when the desync is LOCKFILE-ONLY (the guardrail):
#   - A manifest whose replay fails with its package manager's
#     lockfile-out-of-sync signature is regenerated:
#       npm:  replay `npm ci --ignore-scripts`, regen
#             `npm install --package-lock-only --ignore-scripts`.
#       pnpm: replay `pnpm install --frozen-lockfile --ignore-scripts`,
#             regen `pnpm install --lockfile-only --ignore-scripts`.
#     --ignore-scripts is the bundled-dep / lifecycle-script caveat: a
#     fresh worktree has no node_modules, so a postinstall like
#     `quasar prepare` would fail, and it matches the gate's own replay.
#     It does not stop pnpm loading a PR head's `.pnpmfile.cjs`, whose
#     hooks run in this process and can read the App token the checkout
#     persisted in .git/config and the CodeArtifact token. Skipping the
#     pnpmfile is no option: pnpm 9 and 10 then leave the lockfile's
#     `pnpmfileChecksum` uncomputed, so the frozen replay of an in-sync
#     lockfile in a repo with a pnpmfile fails with
#     ERR_PNPM_LOCKFILE_CONFIG_MISMATCH.
#   - If the regenerated lockfile then replays cleanly, the desync was
#     lockfile-only and the regen fixed it: record CHANGED.
#   - If the replay fails with something OTHER than the desync signature
#     (e.g. a genuinely unresolvable manifest), OR the regen does not
#     make the replay pass, this is NOT a fixable lockfile-only desync:
#     record UNFIXABLE and exit non-zero so the caller leaves the PR for
#     a human. Regenerating a lockfile cannot fix an unsatisfiable
#     manifest, and guessing a manifest resolution is not safe.
#   - pnpm is the one the workflow installed, the pnpm the default
#     branch's root package.json pins, or none where it pins none. A
#     lockfile whose nearest `packageManager` pins a different pnpm
#     version is replayed and regenerated with the pinned version, which
#     this script installs for it with npm, since a lockfile regenerated
#     by another pnpm is not the one the project would write. So is a
#     lockfile whose nearest `packageManager` pins a pnpm version where no
#     pnpm can be run. Where that install fails, the lockfile is
#     UNFIXABLE, with an error naming it and the pinned version, and no
#     pnpm install runs for it. Where no pnpm can be run and a lockfile's
#     nearest `packageManager` pins no pnpm, the lockfile is UNFIXABLE,
#     with an error naming it and saying to pin pnpm in the root
#     package.json's `packageManager`, and no pnpm is installed for it.
#   - A directory tracking both package-lock.json and pnpm-lock.yaml is
#     UNFIXABLE and neither lockfile is regenerated: which one the
#     project means is not this script's call.
#
# pip is intentionally out of scope: pip does not use a lockfile the way
# npm does, and a pip gate failure is an unresolvable pin set (NOT
# lockfile-only), which must be left for a human. yarn lockfile
# regeneration is out of scope too.
#
# Why force-push-and-re-run is sufficient verification: a bad regen
# cannot slip through. The caller's force-push re-triggers the
# dependency-install gate (and any build gate); a still-broken lockfile
# fails the gate again and the PR stays red rather than merging. So this
# script does not need to pre-prove its own output beyond the local
# replay.
#
# Inputs: the current working tree / checkout.
# `npm`, `pnpm`, and `node` run by name from PATH, but for a pnpm this
# script installs, which runs by its own path; no environment
# variable substitutes another binary for any of them.
#
# Output: human-readable progress on stdout. The machine-readable result
# is the exit code.
#
# Exit codes:
#   0 -- at least one lockfile was regenerated and now replays cleanly,
#        and NO manifest was left in an unfixable state. The caller
#        should commit the changed lockfile(s) and force-push.
#   1 -- at least one lockfile is UNFIXABLE: its replay failed without
#        the desync signature, its regen command failed, its regen did
#        not make the replay pass, no pnpm can be run and its nearest
#        `packageManager` pins none, that field cannot be read or pins a
#        pnpm version that this script cannot install, or its directory
#        tracks both package-lock.json and pnpm-lock.yaml.
#        The caller MUST NOT push; leave the PR for a human.
#   3 -- nothing to do: every npm and pnpm manifest already replays
#        cleanly (no desync). The caller should not commit or push.
#   2 -- usage / environment error.
#
# Used by .github/workflows/auto-rebase-prs.yml. Self-tested by
# .github/scripts/test-auto-rebase-lockfile-regen.sh.

set -uo pipefail

# The matchers below feed `grep -q` through a process substitution, never
# a pipe: `grep -q` exits on its first match, a `printf` still writing
# into the pipe then dies of SIGPIPE, and pipefail turns a match into a
# failure (exit 141).

# Discover tracked lockfiles named exactly $1 at any depth: a file whose
# name only ends in it, such as old-package-lock.json, is not one. The
# match and the exclusions of generated/vendored trees are those of
# dependency-install-gate.sh, so the regen touches no lockfile the gate
# does not replay. `git ls-files` lists only tracked files, so gitignored
# generated manifests under node_modules/ / cdk.out/ / .build/ never
# appear; the grep is belt-and-suspenders in case any such path is ever
# force-added. Paths are NUL-terminated (`-z`), so git never quotes one
# and the grep's `^` anchors at the path's first character.
discover() {
  git ls-files -z ":(glob)**/$1" \
    | grep -zvE '(^|/)(node_modules|cdk\.out|\.build)/' || true
}

# Does `npm ci` output carry the lockfile-out-of-sync signature?
# npm reports a desynced package.json/package-lock.json with an EUSAGE
# error whose text is one of:
#   - "`npm ci` can only install packages when your package.json and
#      package-lock.json ... are in sync ..."
#   - "Missing: <pkg>@<ver> from lock file"
#   - "Invalid: lock file's <pkg>@... does not satisfy <pkg>@..."
# Any of these means the lockfile does not match the manifest -- exactly
# the lockfile-only desync this script is allowed to fix. Other npm
# failures (a registry 404, an unresolvable manifest, a network error)
# do NOT match and are left for a human.
is_npm_desync() {
  local out="$1"
  grep -qE \
    'can only install packages when your package\.json and package-lock\.json|Missing: .* from lock file|Invalid: lock file' \
    < <(printf '%s' "$out")
}

# Does a pnpm frozen-lockfile replay carry the out-of-sync signature?
# Matched on the error code alone, never the message text after it.
is_pnpm_desync() {
  local out="$1"
  grep -q 'ERR_PNPM_OUTDATED_LOCKFILE' < <(printf '%s' "$out")
}

MODE_NPM_CI=(npm ci --ignore-scripts)
MODE_NPM_REGEN=(npm install --package-lock-only --ignore-scripts)
# The pnpm arguments; select_pnpm picks the pnpm that runs them.
MODE_PNPM_CI=(install --frozen-lockfile --ignore-scripts)
MODE_PNPM_REGEN=(install --lockfile-only --ignore-scripts)

# The pnpm select_pnpm picked for the lockfile being checked.
PNPM_CMD=pnpm

# The directory each pinned pnpm is installed under, one subdirectory
# per version, made on first use and removed on exit.
PINNED_PNPM_ROOT=""
trap 'if [ -n "$PINNED_PNPM_ROOT" ]; then rm -rf "$PINNED_PNPM_ROOT"; fi' EXIT

# Read discovered lockfiles into arrays. Avoid `mapfile` (bash 4+) so
# this script and its self-test also run under macOS bash 3.2.
NPM_LOCKFILES=()
while IFS= read -r -d '' line; do
  [ -z "$line" ] && continue
  NPM_LOCKFILES+=("$line")
done < <(discover package-lock.json)

PNPM_LOCKFILES=()
while IFS= read -r -d '' line; do
  [ -z "$line" ] && continue
  PNPM_LOCKFILES+=("$line")
done < <(discover pnpm-lock.yaml)

if [ "${#NPM_LOCKFILES[@]}" -eq 0 ] && [ "${#PNPM_LOCKFILES[@]}" -eq 0 ]; then
  echo "No npm or pnpm lockfiles discovered. Nothing to regenerate."
  exit 3
fi

if [ "${#NPM_LOCKFILES[@]}" -gt 0 ]; then
  echo "Discovered ${#NPM_LOCKFILES[@]} npm lockfile(s):"
  printf '  %s\n' "${NPM_LOCKFILES[@]}"
  echo
fi
if [ "${#PNPM_LOCKFILES[@]}" -gt 0 ]; then
  echo "Discovered ${#PNPM_LOCKFILES[@]} pnpm lockfile(s):"
  printf '  %s\n' "${PNPM_LOCKFILES[@]}"
  echo
fi

changed=()      # lockfiles regenerated and now replaying cleanly
unfixable=()    # lockfiles left for a human: not a fixable lockfile-only desync

# Directories tracking both an npm and a pnpm lockfile, newline-joined.
MIXED_DIRS=""
if [ "${#NPM_LOCKFILES[@]}" -gt 0 ] && [ "${#PNPM_LOCKFILES[@]}" -gt 0 ]; then
  for npm_lock in "${NPM_LOCKFILES[@]}"; do
    for pnpm_lock in "${PNPM_LOCKFILES[@]}"; do
      if [ "$(dirname "$npm_lock")" = "$(dirname "$pnpm_lock")" ]; then
        dir="$(dirname "$npm_lock")"
        echo "::error file=$pnpm_lock::$dir tracks both package-lock.json and pnpm-lock.yaml; regenerating neither. Leaving for a human."
        unfixable+=("$npm_lock" "$pnpm_lock")
        MIXED_DIRS="$MIXED_DIRS$dir"$'\n'
      fi
    done
  done
fi

# is_mixed_dir <dir>: succeed when <dir> tracks both lockfiles. The loop
# above has already recorded both as unfixable, so check_lockfile skips it.
is_mixed_dir() {
  grep -qxF -- "$1" < <(printf '%s' "$MIXED_DIRS")
}

# nearest_package_manager <dir>: print the `packageManager` field of the
# package.json nearest <dir>, walking up to the working directory (the
# repo root), or nothing when no package.json on the way declares one.
# Returns non-zero when a package.json on the way does not parse.
nearest_package_manager() {
  local dir="$1" pm
  while :; do
    if [ -f "$dir/package.json" ]; then
      pm="$(node -e '
        const manifest = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        if (typeof manifest.packageManager === "string") process.stdout.write(manifest.packageManager);
      ' "$dir/package.json")" || return 1
      if [ -n "$pm" ]; then
        printf '%s' "$pm"
        return 0
      fi
    fi
    [ "$dir" = "." ] && return 0
    dir="$(dirname "$dir")"
  done
}

# install_pinned_pnpm <lockfile> <version>: set PNPM_CMD to a pnpm at
# <version>, installed with npm under PINNED_PNPM_ROOT the first time a
# lockfile pins it. npm runs from /, so no project's .npmrc chooses the
# registry, and only a release version (MAJOR.MINOR.PATCH with an
# optional prerelease) is installed, so a pin naming a URL, a path or a
# dist-tag never fetches anything but a pnpm release. On failure, or
# when the installed pnpm reports another version, print an error naming
# <lockfile> and <version> and fail.
install_pinned_pnpm() {
  local lockfile="$1" version="$2" prefix reported
  local release='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
  local failed="::error file=$lockfile::Could not install pnpm $version, which packageManager pins for $lockfile; running no pnpm install for it. Leaving for a human."
  if ! [[ "$version" =~ $release ]]; then
    echo "$failed"
    return 1
  fi
  if [ -z "$PINNED_PNPM_ROOT" ] && ! PINNED_PNPM_ROOT="$(mktemp -d)"; then
    PINNED_PNPM_ROOT=""
    echo "$failed"
    return 1
  fi
  prefix="$PINNED_PNPM_ROOT/$version"
  if [ ! -x "$prefix/bin/pnpm" ]; then
    echo "Installing pnpm $version, which packageManager pins for $lockfile."
    if ! ( cd / && npm install --global --prefix "$prefix" "pnpm@$version" --ignore-scripts ); then
      echo "$failed"
      return 1
    fi
  fi
  if ! reported="$( cd / && "$prefix/bin/pnpm" --version )" || [ "$reported" != "$version" ]; then
    echo "$failed"
    return 1
  fi
  PNPM_CMD="$prefix/bin/pnpm"
}

# select_pnpm <lockfile> <dir>: set PNPM_CMD to the pnpm that replays and
# regenerates <lockfile>: the installed one when the nearest
# `packageManager` for <dir> pins it or pins no pnpm, and the pinned
# version, which install_pinned_pnpm installs, when it pins another or no
# pnpm can be run. When the field cannot be read, no pnpm can be run and
# the field pins none, or the pinned pnpm cannot be installed, print an
# error naming <lockfile> and fail. The installed version is read outside
# the repo, so no project's `packageManager` can change which pnpm
# answers, and from stdout alone, so a warning pnpm or Node writes to
# stderr is never part of it.
select_pnpm() {
  local lockfile="$1" dir="$2" pm pinned installed
  PNPM_CMD=pnpm
  if ! pm="$(nearest_package_manager "$dir")"; then
    echo "::error file=$lockfile::Could not read the packageManager field for $lockfile; running no pnpm install for it. Leaving for a human."
    return 1
  fi
  installed="$( cd / && pnpm --version )" || installed=""
  case "$pm" in
    pnpm@*) ;;
    *)
      if [ -z "$installed" ]; then
        echo "::error file=$lockfile::No pnpm could be run for $lockfile, and no packageManager pins one for it; pin pnpm in the root package.json's packageManager. Running no pnpm install for it. Leaving for a human."
        return 1
      fi
      return 0
      ;;
  esac
  # `packageManager` is `pnpm@<version>[+<integrity>]`.
  pinned="${pm#pnpm@}"
  pinned="${pinned%%+*}"
  if [ -z "$installed" ]; then
    echo "No pnpm could be run for $lockfile; using pnpm $pinned, which packageManager pins for it."
    install_pinned_pnpm "$lockfile" "$pinned" || return 1
  elif [ "$installed" != "$pinned" ]; then
    echo "$lockfile is pinned to pnpm $pinned by packageManager, but the installed pnpm is $installed; using pnpm $pinned for it."
    install_pinned_pnpm "$lockfile" "$pinned" || return 1
  fi
}

# check_lockfile <pm> <lockfile>: replay, and on a desync regenerate and
# replay again, recording the lockfile in `changed` or `unfixable`.
check_lockfile() {
  local pm="$1" lockfile="$2"
  local dir ci_out ci_rc regen_desc
  local -a replay regen
  dir="$(dirname "$lockfile")"

  if is_mixed_dir "$dir"; then
    return
  fi

  if [ "$pm" = "npm" ]; then
    replay=("${MODE_NPM_CI[@]}")
    regen=("${MODE_NPM_REGEN[@]}")
    regen_desc="npm install --package-lock-only --ignore-scripts"
  fi

  echo "::group::$pm lockfile check: $lockfile"

  if [ "$pm" = "pnpm" ]; then
    if ! select_pnpm "$lockfile" "$dir"; then
      unfixable+=("$lockfile")
      echo "::endgroup::"
      return
    fi
    replay=("$PNPM_CMD" "${MODE_PNPM_CI[@]}")
    regen=("$PNPM_CMD" "${MODE_PNPM_REGEN[@]}")
    regen_desc="pnpm install --lockfile-only --ignore-scripts"
  fi

  ci_out="$( cd "$dir" && "${replay[@]}" 2>&1 )"
  ci_rc=$?

  if [ "$ci_rc" -eq 0 ]; then
    if [ "$pm" = "npm" ]; then
      echo "IN SYNC: $lockfile (npm ci replays cleanly; nothing to do)"
    else
      echo "IN SYNC: $lockfile (pnpm install --frozen-lockfile replays cleanly; nothing to do)"
    fi
    echo "::endgroup::"
    return
  fi

  local desync=1
  if [ "$pm" = "npm" ]; then
    is_npm_desync "$ci_out" || desync=0
  else
    is_pnpm_desync "$ci_out" || desync=0
  fi
  if [ "$desync" -eq 0 ]; then
    # Gate-red, but not the lockfile-out-of-sync signature. Could be an
    # unresolvable manifest, a registry error, etc. Not a fixable
    # lockfile-only desync -- leave for a human.
    echo "$ci_out"
    if [ "$pm" = "npm" ]; then
      echo "::error file=$lockfile::npm ci failed for a reason that is not a lockfile-only desync; leaving for a human."
    else
      echo "::error file=$lockfile::pnpm install --frozen-lockfile failed for a reason that is not a lockfile-only desync; leaving for a human."
    fi
    unfixable+=("$lockfile")
    echo "::endgroup::"
    return
  fi

  echo "DESYNC DETECTED: $lockfile -- regenerating with '$regen_desc'"
  if ! ( cd "$dir" && "${regen[@]}" ); then
    echo "::error file=$lockfile::Lockfile regeneration command failed; leaving for a human."
    unfixable+=("$lockfile")
    echo "::endgroup::"
    return
  fi

  # Re-verify: the regenerated lockfile must now replay cleanly. If it
  # does not, the desync was not lockfile-only (the manifest itself is
  # unsatisfiable) -- do NOT push a still-broken lockfile.
  if ( cd "$dir" && "${replay[@]}" >/dev/null 2>&1 ); then
    echo "REGENERATED: $lockfile now replays cleanly."
    changed+=("$lockfile")
  elif [ "$pm" = "npm" ]; then
    echo "::error file=$lockfile::Regenerated lockfile still fails npm ci; the manifest is not satisfiable. Leaving for a human."
    unfixable+=("$lockfile")
  else
    echo "::error file=$lockfile::Regenerated lockfile still fails pnpm install --frozen-lockfile; the manifest is not satisfiable. Leaving for a human."
    unfixable+=("$lockfile")
  fi
  echo "::endgroup::"
}

for lockfile in ${NPM_LOCKFILES[@]+"${NPM_LOCKFILES[@]}"}; do
  check_lockfile npm "$lockfile"
done
for lockfile in ${PNPM_LOCKFILES[@]+"${PNPM_LOCKFILES[@]}"}; do
  check_lockfile pnpm "$lockfile"
done

echo
echo "Summary: ${#changed[@]} regenerated, ${#unfixable[@]} unfixable."

# Guardrail: if ANY manifest is unfixable, whatever its package manager,
# leave the whole PR for a human even if another lockfile regenerated
# cleanly. A partial push would re-run the gate red on the unfixable
# manifest anyway, and mixing a regen commit with a still-broken
# manifest only muddies the PR.
if [ "${#unfixable[@]}" -gt 0 ]; then
  echo "FAILED: leaving PR for a human (unfixable manifest present):"
  printf '  %s\n' "${unfixable[@]}"
  exit 1
fi

if [ "${#changed[@]}" -gt 0 ]; then
  echo "Regenerated lockfile(s) ready to commit:"
  printf '  %s\n' "${changed[@]}"
  exit 0
fi

echo "No desynced lockfiles found; nothing to commit."
exit 3
