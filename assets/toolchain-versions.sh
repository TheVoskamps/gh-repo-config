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
# or touches the network, so a trusted copy can read an untrusted
# checkout. JSON and TOML are parsed by python3 3.11 or later, run in
# isolated mode (`-I`) so nothing under DIR or the caller's directory is
# imported.
#
# Output: zero or more key=value lines on stdout, in this order, each value
# validated against its form before it is printed and never empty, so the
# output can be appended to $GITHUB_OUTPUT or read with `.` as it stands:
#
#   node           MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH
#   node_source    the version file `node` came from, relative to DIR
#   node_rejected  true: the search for Node stopped at a candidate it does
#                  not accept: the first one naming Node is not a pin, or a
#                  mise file is not TOML, or a version file other than
#                  package.json is in a state the script refuses to read
#   pnpm           the pnpm release root package.json pins: the version of
#                  devEngines.packageManager's one pnpm entry when it has
#                  one, else packageManager's pnpm@ pin
#   pnpm_sha512    that release's sha512 hash, 128 hex digits, from a
#                  packageManager pinning the same release
#   pnpm_rejected  true: the field that decides pnpm names it in a form no
#                  install uses, or package.json is skipped and a
#                  pnpm-lock.yaml exists under DIR outside node_modules/
#                  and .git/
#
# Warnings go to stderr, one line each: `::warning::<message>` when
# GITHUB_ACTIONS is `true`, `toolchain-versions: warning: <message>`
# otherwise.
#
# Exit codes:
#   0 -- the versions were reported, warnings included
#   1 -- internal error: a value failed its output form; nothing was printed
#        for it or any key after it
#   2 -- more than one argument, DIR is not a directory, or no python3 3.11
#        or later

set -euo pipefail

die() {
  printf 'toolchain-versions: error: %s\n' "$1" >&2
  exit 2
}

if [ "$#" -gt 1 ]; then
  die "takes at most one argument, got $#; usage: toolchain-versions.sh [DIR]"
fi
if [ "$#" -eq 0 ]; then
  dir=.
else
  dir=$1
fi
if [ ! -d "$dir" ]; then
  die "'$dir' is not a directory"
fi
if ! command -v python3 >/dev/null 2>&1; then
  die "python3 3.11 or later is required, and no python3 is on PATH"
fi
if ! python3 -I -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1; then
  die "python3 3.11 or later is required"
fi

exec python3 -I - "$dir" <<'PY'
import json
import os
import re
import stat
import sys
import tomllib

ROOT = sys.argv[1]

# The Node LTS codename an lts/<codename> pin names, to its major version.
# A codename missing here is rejected, so a new LTS line's is added here.
CODENAMES = {
    "argon": "4",
    "boron": "6",
    "carbon": "8",
    "dubnium": "10",
    "erbium": "12",
    "fermium": "14",
    "gallium": "16",
    "hydrogen": "18",
    "iron": "20",
    "jod": "22",
    "krypton": "24",
}

NODE_VERSION = r"[0-9]+(?:\.[0-9]+){0,2}"
PNPM_VERSION = r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"

# The form each output key's value must have before it is printed, in
# output order.
OUTPUT_FORMS = (
    ("node", NODE_VERSION),
    ("node_source", r"[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*"),
    ("node_rejected", r"true"),
    ("pnpm", PNPM_VERSION),
    ("pnpm_sha512", r"[0-9a-fA-F]{128}"),
    ("pnpm_rejected", r"true"),
)

# The mise config files, in the order mise reads them.
MISE_FILES = (
    ".mise.toml",
    "mise.toml",
    "mise/config.toml",
    ".mise/config.toml",
    ".config/mise.toml",
    ".config/mise/mise.toml",
    ".config/mise/config.toml",
)

# The Node pin forms version() accepts, as a rejection warning names them.
VERSION_FORMS = (
    "MAJOR, MAJOR.MINOR or MAJOR.MINOR.PATCH, optionally prefixed v, or lts/<codename> ("
    + ", ".join(CODENAMES)
    + ")"
)


def warn(message):
    """Writes message to stderr as one warning line. Under GitHub Actions
    it is a workflow command, whose message must escape %, CR and LF."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        escaped = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
        sys.stderr.write("::warning::" + escaped + "\n")
    else:
        sys.stderr.write("toolchain-versions: warning: " + message + "\n")


def quote(text):
    """Text cut to 300 characters, with every character outside printable
    ASCII escaped so the warning stays one line, in backticks."""
    cut = text[:300]
    return "`" + "".join(c if " " <= c <= "~" else c.encode("unicode_escape").decode("ascii") for c in cut) + "`"


def version(value):
    """The version a pin names, without any v, or None when value is not a
    pin in an accepted form."""
    if not isinstance(value, str):
        return None
    match = re.fullmatch("v?(" + NODE_VERSION + ")", value)
    if match:
        return match.group(1)
    if value.startswith("lts/"):
        return CODENAMES.get(value[4:])
    return None


class Unusable(Exception):
    """A path in a state the script refuses to read: a symlink, reached
    through a symlinked directory, not a regular file, or unreadable."""

    def __init__(self, state):
        super().__init__(state)
        self.state = state


class Rejected(Exception):
    """A Node candidate that specifies Node in a form or state not accepted."""


def lstat_at(name, dir_fd):
    """The lstat of name in the directory dir_fd, or None when nothing
    exists there. Raises Unusable when it cannot be read."""
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        raise Unusable("cannot be read")


def open_at(name, dir_fd, flags):
    """A descriptor for name in the directory dir_fd, opened with flags and
    O_NOFOLLOW, or None when nothing exists there. Raises Unusable when it
    cannot be opened, as when a symlink was put in its place."""
    try:
        return os.open(name, os.O_RDONLY | os.O_NOFOLLOW | flags, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError:
        raise Unusable("cannot be read")


# The open flag for a directory the script only looks names up in, so that
# search permission on it is enough: O_PATH on Linux, O_SEARCH on macOS. 0
# where the platform has neither, and there a directory that grants search
# but not read permission cannot be opened: a version file below it that
# exists, readable or not, is refused as one that cannot be read, and a
# pnpm-lock.yaml below it is not found.
SEARCH = getattr(os, "O_PATH", 0) or getattr(os, "O_SEARCH", 0)


def open_dir(name, dir_fd=None):
    """A descriptor for the directory name, relative to dir_fd when one is
    given and then opened with O_NOFOLLOW. It is opened for reading, so it
    can be listed, when the directory grants read permission, and for search
    alone otherwise. Raises FileNotFoundError when nothing exists there,
    PermissionError when it can be opened neither way, and another OSError
    when it is not a directory, as when a symlink was put in its place."""
    flags = os.O_DIRECTORY | (os.O_NOFOLLOW if dir_fd is not None else 0)
    try:
        fd = os.open(name, os.O_RDONLY | flags, dir_fd=dir_fd)
    except PermissionError:
        if not SEARCH:
            raise
        fd = os.open(name, SEARCH | flags, dir_fd=dir_fd)
    # Linux's O_PATH with O_NOFOLLOW can open a symlink itself rather than
    # fail on it, so the type is checked on the descriptor.
    if not stat.S_ISDIR(os.fstat(fd).st_mode):
        os.close(fd)
        raise NotADirectoryError(name)
    return fd


def exists_unopened(rel):
    """None when nothing exists at DIR/rel, which lies below a directory the
    script cannot open. Raises Unusable otherwise: what exists there cannot
    be opened without a directory descriptor to keep the open inside DIR."""
    try:
        os.lstat(os.path.join(ROOT, rel))
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        pass
    raise Unusable("cannot be read")


def read(rel):
    """The bytes of DIR/rel, or None when nothing exists there. Raises
    Unusable for a path that exists but is a symlink, is reached through a
    symlinked directory, is not a regular file, or cannot be read.

    Each component below DIR is opened relative to its parent directory's
    descriptor with O_NOFOLLOW, so a component swapped for a symlink after
    its lstat fails the open rather than leading the read out of DIR. A
    symlinked intermediate directory is followed only to tell whether rel
    exists through it, never to open anything through it. Where the
    platform has O_PATH or O_SEARCH a directory needs only search
    permission, so one the user can search but not list still yields
    nothing when rel is absent from it."""
    parts = rel.split("/")
    fds = []
    try:
        try:
            fds.append(open_dir(ROOT))
        except PermissionError:
            return exists_unopened(rel)
        except OSError:
            raise Unusable("cannot be read")
        for part in parts[:-1]:
            st = lstat_at(part, fds[-1])
            if st is None:
                return None
            if stat.S_ISLNK(st.st_mode):
                if os.path.lexists(os.path.join(ROOT, rel)):
                    raise Unusable("is reached through a symlinked directory")
                return None
            if not stat.S_ISDIR(st.st_mode):
                return None
            try:
                fds.append(open_dir(part, fds[-1]))
            except FileNotFoundError:
                return None
            except PermissionError:
                return exists_unopened(rel)
            except OSError:
                raise Unusable("cannot be read")
        st = lstat_at(parts[-1], fds[-1])
        if st is None:
            return None
        if stat.S_ISLNK(st.st_mode):
            raise Unusable("is a symlink")
        if not stat.S_ISREG(st.st_mode):
            raise Unusable("is not a regular file")
        # O_NONBLOCK keeps the open from hanging on a FIFO put in the file's
        # place after the lstat.
        fd = open_at(parts[-1], fds[-1], getattr(os, "O_NONBLOCK", 0))
        if fd is None:
            return None
        with os.fdopen(fd, "rb") as f:
            # The path can change between the lstat and the open.
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise Unusable("is not a regular file")
            try:
                return f.read()
            except OSError:
                raise Unusable("cannot be read")
    finally:
        for fd in fds:
            os.close(fd)


def read_candidate(rel):
    """read(rel) for a Node candidate, raising Rejected where read raises
    Unusable, so a candidate in such a state ends the search."""
    try:
        return read(rel)
    except Unusable as e:
        raise Rejected(rel + " " + e.state + "; rejected without reading it")


def rejected_form(rel, found, accepted):
    """The Rejected for a candidate whose Node entry, found, is not in the
    accepted form; the caller raises it."""
    return Rejected(rel + ": rejected " + quote(found) + "; accepted: " + accepted)


def dev_engine_entries(pkg, field, name):
    """(value, entries): devEngines.<field> as found, and its entries, an
    object or the objects of an array, whose name is name. (None, []) when
    devEngines has no such field."""
    dev = pkg.get("devEngines")
    if not isinstance(dev, dict) or field not in dev:
        return None, []
    value = dev[field]
    entries = value if isinstance(value, list) else [value]
    return value, [e for e in entries if isinstance(e, dict) and e.get("name") == name]


def node_from_package(pkg):
    """The version devEngines.runtime pins, None when no entry named node
    has a version. Raises Rejected when it has more than one node entry, or
    that entry's version is not a pin."""
    _, nodes = dev_engine_entries(pkg, "runtime", "node")
    if not any("version" in e for e in nodes):
        return None
    if len(nodes) == 1:
        pin = nodes[0].get("version")
        found = version(pin)
        if found:
            return found
    # A lone entry's version is quoted alone, and several node entries
    # without the field's other entries, so the cut in quote never drops
    # what was rejected behind entries that come before it in the field.
    if len(nodes) > 1:
        rejected = json.dumps(nodes, default=str)
    elif isinstance(pin, str):
        rejected = pin
    else:
        rejected = json.dumps(pin, default=str)
    raise rejected_form(
        "package.json devEngines.runtime",
        rejected,
        'exactly one entry named "node", whose version is ' + VERSION_FORMS,
    )


def node_from_line_file(rel, data):
    """The version an .nvmrc or .node-version pins. Raises Rejected unless
    the file holds exactly one line that is not blank once any # comment is
    removed, and that line is a pin."""
    text = data.decode("utf-8-sig", errors="replace")
    lines = [s for s in (line.split("#", 1)[0].strip() for line in text.splitlines()) if s]
    if len(lines) == 1:
        found = version(lines[0])
        if found:
            return found
    raise rejected_form(rel, text.strip(), "one line holding " + VERSION_FORMS)


def node_from_mise(rel, data):
    """The pinned version, None when the file names no Node. Raises Rejected
    when the file is not TOML or its [tools] node is not a pin."""
    accepted = "[tools] node set to " + VERSION_FORMS + ", or to a table whose version is one"
    try:
        config = tomllib.loads(data.decode("utf-8-sig"))
    except (ValueError, RecursionError):
        raise Rejected(rel + ": does not parse as TOML; accepted: " + accepted)
    tools = config.get("tools")
    if not isinstance(tools, dict) or "node" not in tools:
        return None
    node = tools["node"]
    found = version(node.get("version") if isinstance(node, dict) else node)
    if found:
        return found
    # default=str quotes a TOML date, time or datetime, which JSON has no form for.
    raise rejected_form(rel, json.dumps(node, default=str), accepted)


def node_from_tool_versions(data):
    """The pinned version, None when the file names no Node. Raises Rejected
    unless exactly one line names node or nodejs, and holds one version
    that is a pin."""
    text = data.decode("utf-8-sig", errors="replace")
    lines = []
    for line in text.splitlines():
        words = line.split("#", 1)[0].split()
        if words and words[0] in ("node", "nodejs"):
            lines.append(words)
    if not lines:
        return None
    if len(lines) == 1 and len(lines[0]) == 2:
        found = version(lines[0][1])
        if found:
            return found
    raise rejected_form(
        ".tool-versions",
        " | ".join(" ".join(words) for words in lines),
        "exactly one node or nodejs line holding one version, " + VERSION_FORMS,
    )


def resolve_node(pkg):
    """(version, source) from the first candidate that specifies Node, or
    None. Raises Rejected when that candidate is not accepted, or when a
    version file other than package.json reached before it is in a state
    read raises Unusable for, or is a mise file that does not parse as
    TOML."""
    if pkg is not None:
        found = node_from_package(pkg)
        if found:
            return found, "package.json"
    for rel in (".nvmrc", ".node-version"):
        data = read_candidate(rel)
        if data is not None:
            return node_from_line_file(rel, data), rel
    for rel in MISE_FILES:
        data = read_candidate(rel)
        if data is not None:
            found = node_from_mise(rel, data)
            if found:
                return found, rel
    data = read_candidate(".tool-versions")
    if data is not None:
        found = node_from_tool_versions(data)
        if found:
            return found, ".tool-versions"
    return None


def lock_and_subdirs(fd):
    """Whether the directory fd holds a pnpm-lock.yaml entry that is not
    itself a directory, and the sorted names of its subdirectories other
    than node_modules and .git. No symlink is followed, so a symlink named
    pnpm-lock.yaml is the lock whatever it points at. A directory that
    cannot be listed has no subdirectories to walk, but is still searched
    for the lock by name."""
    try:
        with os.scandir(fd) as entries:
            lock = False
            subdirs = []
            for entry in entries:
                try:
                    is_dir = entry.is_dir(follow_symlinks=False)
                except OSError:
                    continue
                if is_dir:
                    if entry.name not in ("node_modules", ".git"):
                        subdirs.append(entry.name)
                elif entry.name == "pnpm-lock.yaml":
                    lock = True
            return lock, sorted(subdirs)
    except OSError:
        pass
    try:
        st = os.stat("pnpm-lock.yaml", dir_fd=fd, follow_symlinks=False)
    except OSError:
        return False, []
    return not stat.S_ISDIR(st.st_mode), []


def find_pnpm_lock():
    """The path of a pnpm-lock.yaml under DIR outside node_modules/ and
    .git/, relative to DIR, or None. Walks DIR depth first, in name order,
    opening each directory with open_dir relative to its parent's
    descriptor, so it never descends into a symlink, even one swapped in
    after the directory is listed. A directory that cannot be opened is
    passed over, since what it holds cannot be told."""
    try:
        root_fd = open_dir(ROOT)
    except OSError:
        return None
    # One entry per directory on the path being walked: its descriptor, its
    # path relative to DIR, and its subdirectories not yet walked, None
    # until it has been searched for the lock.
    stack = [(root_fd, ".", None)]
    try:
        while stack:
            fd, rel, names = stack[-1]
            if names is None:
                lock, subdirs = lock_and_subdirs(fd)
                if lock:
                    return os.path.normpath(os.path.join(rel, "pnpm-lock.yaml"))
                names = iter(subdirs)
                stack[-1] = (fd, rel, names)
            name = next(names, None)
            if name is None:
                stack.pop()
                os.close(fd)
                continue
            try:
                child = open_dir(name, fd)
            except OSError:
                continue
            stack.append((child, os.path.join(rel, name), None))
        return None
    finally:
        for fd, _, _ in stack:
            os.close(fd)


def load_package():
    """(pkg, skipped): pkg is the root package.json as a dict, or None.
    skipped is None unless a package.json exists but is skipped, with a
    warning, and is then the reason: it is in a state read raises Unusable
    for, or does not parse as a JSON object."""
    try:
        data = read("package.json")
    except Unusable as e:
        skipped = e.state
    else:
        if data is None:
            return None, None
        try:
            pkg = json.loads(data)
        except (ValueError, RecursionError):
            skipped = "does not parse as JSON"
        else:
            if isinstance(pkg, dict):
                return pkg, None
            skipped = "is not a JSON object"
    warn("package.json " + skipped + "; skipped")
    return None, skipped


# The packageManager forms pnpm_from_package_manager accepts, as a rejection
# warning names them.
PNPM_FORMS = "pnpm@X.Y.Z with an optional -prerelease and +sha512.<hash>"


def pnpm_from_package_manager(manager, out):
    """Sets out's pnpm keys from packageManager, a pnpm@ string, warning
    when it rejects the pin or ignores a suffix that is not a sha512 hash."""
    pin, plus, suffix = manager[len("pnpm@"):].partition("+")
    if not re.fullmatch(PNPM_VERSION, pin):
        out["pnpm_rejected"] = "true"
        warn("package.json packageManager " + quote(manager) + ": rejected; accepted: " + PNPM_FORMS)
        return
    out["pnpm"] = pin
    if plus:
        sha = re.fullmatch(r"sha512\.([0-9a-fA-F]{128})", suffix)
        if sha:
            out["pnpm_sha512"] = sha.group(1)
        else:
            warn(
                "package.json packageManager "
                + quote(manager)
                + ": the suffix is not sha512.<128 hex digits>, so it is ignored"
            )


def pnpm_from_dev_engines(pkg, manager, out):
    """Sets out's pnpm keys from devEngines.packageManager and returns True
    when it decides the pnpm result: it has more than one pnpm entry, or
    exactly one, with a version. A version that is not a pin, or more than
    one pnpm entry, sets pnpm_rejected with a warning. Returns False
    otherwise, leaving the result to packageManager. The hash is taken from manager, packageManager, only
    when it pins the same version with a sha512 hash."""
    _, entries = dev_engine_entries(pkg, "packageManager", "pnpm")
    if not entries or (len(entries) == 1 and "version" not in entries[0]):
        return False
    pin = entries[0].get("version") if len(entries) == 1 else None
    if not isinstance(pin, str) or not re.fullmatch(PNPM_VERSION, pin):
        out["pnpm_rejected"] = "true"
        # A lone entry's version is quoted alone, and several pnpm entries
        # without the field's other entries, so the cut in quote never drops
        # what was rejected behind entries that come before it in the field.
        if len(entries) > 1:
            found = json.dumps(entries, default=str)
        elif isinstance(pin, str):
            found = pin
        else:
            found = json.dumps(pin, default=str)
        warn(
            "package.json devEngines.packageManager "
            + quote(found)
            + ': rejected; accepted: exactly one entry named "pnpm", whose version is X.Y.Z with an optional -prerelease'
        )
        return True
    out["pnpm"] = pin
    if isinstance(manager, str):
        sha = re.fullmatch(r"pnpm@" + re.escape(pin) + r"\+sha512\.([0-9a-fA-F]{128})", manager)
        if sha:
            out["pnpm_sha512"] = sha.group(1)
    return True


def main():
    """Prints a key=value line for each output key set, in OUTPUT_FORMS
    order, and exits 1 at the first value that fails its form."""
    out = {}
    pkg, pkg_skipped = load_package()

    try:
        node = resolve_node(pkg)
    except Rejected as e:
        warn(str(e))
        out["node_rejected"] = "true"
    else:
        if node:
            out["node"], out["node_source"] = node

    if pkg is not None:
        manager = pkg.get("packageManager")
        decided = pnpm_from_dev_engines(pkg, manager, out)
        if not decided and isinstance(manager, str) and manager.startswith("pnpm@"):
            pnpm_from_package_manager(manager, out)
    elif pkg_skipped:
        lock = find_pnpm_lock()
        if lock:
            out["pnpm_rejected"] = "true"
            warn("package.json " + pkg_skipped + ", so no pnpm pin was read, and " + quote(lock) + " exists; pnpm rejected")

    for key, form in OUTPUT_FORMS:
        if key in out:
            if not re.fullmatch(form, out[key]):
                sys.exit("toolchain-versions: internal error: invalid " + key + " " + quote(out[key]))
            print(key + "=" + out[key])


main()
PY
