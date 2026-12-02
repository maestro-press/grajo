#!/usr/bin/python3
"""crow-admin - the root-side half of Crow's admin commands (spec #41, Tasks 1-2).

Run as ``python3 -I -S /usr/local/libexec/crow-admin`` behind a systemd socket that
only the gateway's uid can open. One request per invocation on stdin, exactly one
JSON line per response on stdout::

    request    {"v":1,"verb":<str>,"req":{...}}
    response   {"ok":true,...} | {"ok":false,"code":<fixed code>}

Everything that decides anything is read from root-owned files that live outside
crow.db (which every contained bot can write):

    POLICY    /etc/crow/admin/policy.json   the owner's ceiling: per bot, the
                                            programs and argument shapes allowed,
                                            and whether packages are allowed
    KILL      /etc/crow/admin/disabled      the kill switch (its presence is "on")
    TOTP_KEY  /etc/crow/admin/totp.key      the "Crow admin" authenticator secret
    STATE     /var/lib/crow-admin/          the used-request ledger, the TOTP step
                                            ledger, the bad-code ledger (the
                                            failures and the lockout), the
                                            pkg-simulate rate ledger, the request
                                            claims and the lock that serialises
                                            them

Checks run in one fixed order, and every refusal is a fixed machine code plus
exactly ONE fixed English journal line on stderr (the unit journal). Those lines
are operator text: this file never produces an owner-facing string, and a refusal
never echoes request content. Check order::

    lockout -> kill -> parse -> card limits -> program shape -> package grant
         -> deny list -> program chain -> policy -> admin TOTP -> single use / expiry
         -> run

The lockout is judged first: while it is in force every check that verifies a code
answers ``locked`` without comparing the code, whatever else is true of the request.
Five wrong codes inside fifteen minutes trip it: the kill switch is turned on and
admin commands are locked for an hour. Both facts live in STATE, so a restart of the
helper neither forgets them nor forgives them.

The program is verified component by component with O_PATH|O_NOFOLLOW from the
root (every component root-owned, no group or other write bit, no symlink) and the
verified fd is what gets exec'd, in the child, so the check and the exec happen in
one process.

The check and the claim are a read-modify-write over STATE, and systemd's
``Accept=yes`` runs one helper per connection, so several of them can be deciding at
once: without a lock two helpers could accept one TOTP step, or claim one request id,
twice. Every verb that verifies a code or claims a request therefore holds an
exclusive ``flock`` on ``STATE/lock`` from just before the code check until the claim
is durably written (the claim file and its directory fsynced), and releases it BEFORE
the command runs, so a long install never blocks a kill-switch call or another
request. The request id is also claimed by one atomic ``O_EXCL`` create of
``STATE/req/<request_id>``.

The installed mode is ``--accept --peer-uid <n>``. Under systemd's ``Accept=yes``
and ``StandardInput=socket`` the accepted connection is fd 0, so the helper reads
``SO_PEERCRED`` on it FIRST: any other uid — or a file descriptor that is not a
connected unix socket at all, which has no peer credential — is one fixed journal
line and exit 3, before a single byte of the request is read. Then one request line
from fd 0 and one response line on stdout, which the same unit points at that
connection.

The only mode that ever deviates is the pinned test mode ``--selftest-root <dir>
--stdio``, which re-bases the four paths under <dir>, treats "root-owned" as "owned
by this process's uid", and runs the program directly instead of through
systemd-run. It is refused outright when the effective uid is 0, so it cannot be a
live bypass. It combines with ``--accept``, which is how the door is tested over a
real socketpair.

The one repair mode is ``--reset-lockout``, run DIRECTLY as root (it is never a
socket verb, and it is refused with ``--accept`` or ``--stdio``). Under STATE/lock
it clears the bad-code ledger and the lockout — and nothing else: the kill switch
stays on (the owner turns it off with a code) and the used-step ledger with its
high-water mark is untouched, so a code spent a moment ago is still spent. It
writes exactly one journal line, ``crow-admin: lockout reset by root``. In the
pinned test mode the euid check is skipped exactly as it is for every other
selftest run.

A program that is a script is judged by the interpreter its ``#!`` line names: the
interpreter path is walked component by component against the REAL filesystem,
because the kernel follows that line itself at exec. Every directory on the way and
the final file must be root-owned with no group or other write bit, and a symlink is
followed only when the link itself is root's — its parent has already passed, since
the walk reached it from the root — so a link in a directory someone else can write
is refused rather than trusted. An interpreter that is itself a ``#!`` script is
refused too: no nested interpreters.
"""

import base64
import errno
import fcntl
import hashlib
import hmac
import json
import os
import posixpath
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import time

# --------------------------------------------------------------------------- paths
# Module constants: the four root-owned locations. --selftest-root re-bases them.
ROOT = "/"
POLICY = "/etc/crow/admin/policy.json"
KILL = "/etc/crow/admin/disabled"
TOTP_KEY = "/etc/crow/admin/totp.key"
STATE = "/var/lib/crow-admin/"
USED_IDS = "used-ids"
TOTP_STATE = "totp-last-step"
BAD_CODES = "bad-codes"
SIMULATE_CALLS = "pkg-simulate-calls"
LOCK_FILE = "lock"
REQ_DIR = "req"

# The two programs this helper is pinned to; both are root-owned and verified like
# any other program before they run. The unit's child is always started through the
# interpreter explicitly (never through its own shebang), with -I -S like the unit.
EXEC_CHILD = "/usr/local/libexec/crow-admin"
PYTHON = "/usr/bin/python3"
SYSTEMD_RUN = "/usr/bin/systemd-run"
APT = "/usr/bin/apt-get"

# -------------------------------------------------------------------------- codes
KILLED = "killed"
BAD_REQUEST = "bad_request"
NOT_ALLOWED = "not_allowed"
DENIED = "denied"
TOO_LONG = "too_long"
NOT_ROOT_OWNED = "not_root_owned"
BAD_CODE = "bad_code"
CODE_REUSED = "code_reused"
USED = "used"
EXPIRED = "expired"
TIMEOUT = "timeout"
FAILED = "failed"
PLAN_CHANGED = "plan_changed"
PKG_NOT_GRANTED = "pkg_not_granted"
PKG_UNAVAILABLE = "pkg_unavailable"
PEER_REFUSED = "peer_refused"
LOCKED = "locked"
BUSY = "busy"

# One fixed journal line per code. Operator-only text; nothing here is owner-facing.
JOURNAL = {
    KILLED: "crow-admin: killed: the admin kill switch is on",
    BAD_REQUEST: "crow-admin: bad_request: the request was not well formed",
    NOT_ALLOWED: "crow-admin: not_allowed: the request is outside this bot's policy",
    DENIED: "crow-admin: denied: the request names a denied program or path",
    TOO_LONG: "crow-admin: too_long: the request is over a card limit",
    NOT_ROOT_OWNED: "crow-admin: not_root_owned: the program path is not root-owned, or is writable by group or other",
    BAD_CODE: "crow-admin: bad_code: the admin code did not verify",
    CODE_REUSED: "crow-admin: code_reused: that admin code step was already used",
    USED: "crow-admin: used: that request was already used",
    EXPIRED: "crow-admin: expired: the approval window has closed",
    TIMEOUT: "crow-admin: timeout: the command hit its time limit",
    FAILED: "crow-admin: failed: the command could not be run",
    PLAN_CHANGED: "crow-admin: plan_changed: the install plan changed; ask again",
    PKG_NOT_GRANTED: "crow-admin: pkg_not_granted: this bot may not install software",
    PKG_UNAVAILABLE: "crow-admin: pkg_unavailable: that software is not available from this machine's sources",
    PEER_REFUSED: "crow-admin: peer_refused: the connection did not come from the gateway's user",
    LOCKED: "crow-admin: locked: too many wrong admin codes; admin commands are stopped for an hour",
    BUSY: "crow-admin: busy: too many requests; try again shortly",
}

# Two lines that are not refusals, so they are not in JOURNAL. The first is written
# once, at the moment a lockout starts (the per-request `locked` line above stays as
# it is); the second is the whole output of the root repair mode.
LOCKOUT_STARTED = "crow-admin: lockout started: 5 wrong admin codes in 15 minutes"
LOCKOUT_RESET = "crow-admin: lockout reset by root"

# ------------------------------------------------------------------------- limits
MAX_ARGS = 24
MAX_ARG_BYTES = 256
MAX_RENDERED = 1024
MAX_PACKAGES = 16
MAX_DEPTH = 32
MAX_LINE = 1 << 20
MAX_REQUEST = 64 * 1024
MAX_LEDGER = 4 << 20

STEP_S = 30
OUTPUT_CAP = 8192
SIMULATE_CAP = 64 * 1024
DEFAULT_TIMEOUT_S = 300
MAX_TIMEOUT_S = 1800
PKG_INSTALL_TIMEOUT_S = 1800
PKG_REFRESH_TIMEOUT_S = 600
PKG_SIMULATE_TIMEOUT_S = 120
APPROVAL_WINDOW_S = 125  # the approval is usable for two minutes, plus clock skew

# The bad-code ledger: five wrong codes inside fifteen minutes lock admin commands
# for an hour and turn the kill switch on. Both facts live in STATE, so the ledger
# survives a helper (or host) restart. A success never clears an older failure: the
# rolling window is the whole memory.
BAD_CODE_WINDOW_S = 15 * 60
BAD_CODE_LIMIT = 5
LOCKOUT_S = 60 * 60

# The simulate rate: at most ten `apt-get -s install` runs a minute, host-wide.
SIMULATE_WINDOW_S = 60
SIMULATE_LIMIT = 10

# The one lock over STATE, and how long a helper waits for it before answering
# `failed`: a code check that cannot be serialised cannot prove a step is unused.
LOCK_TIMEOUT_S = 10
LOCK_POLL_S = 0.01

# --accept: the accepted connection, its peer credential and how long a peer may
# take to send its one line.
CONNECTION_FD = 0
PEER_CRED_SIZE = 12  # struct ucred: pid_t, uid_t, gid_t
PEER_REFUSED_EXIT = 3
REQUEST_READ_TIMEOUT_S = 10
# SO_PEERCRED is 17 on every asm-generic Linux. A kernel that answers nothing is a
# refusal, so a missing constant can only ever fail closed.
SO_PEERCRED = getattr(socket, "SO_PEERCRED", 17)

BASE_ENV = {
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
    "LANG": "C.UTF-8",
    "HOME": "/root",
}
NONINTERACTIVE = {"DEBIAN_FRONTEND": "noninteractive"}

# The deny list is a ceiling over the (root-owned) policy: a program name here is
# refused even when the policy names it. It covers the shells and interpreters (a
# shell is a way around every argument shape), the editors and pagers (one of them
# writes any file), the tools that move or copy a file, the tools that change
# ownership or mount something, and the tools that reach the network. The names are
# matched by basename, and by the basename with a trailing version suffix removed
# (`python3.12` and `node18` are `python` and `node`).
DENY_PROGRAMS = frozenset("""
add-apt-repository apt-key at awk bash busybox chage chgrp chmod chown chpasswd chroot cp csh
crontab curl dash dd docker dpkg ed env expect find fish gawk gdb gpasswd groupadd groupmod
install journalctl ksh less ln lua ltrace mawk mkdir mkfifo mknod mksh more mount mv nano nawk nc
ncat nice nohup node nsenter nvim passwd perl php pkexec podman python rbash rm rmdir rsync
ruby run0 scp screen script sed setpriv sh socat ssh strace su sudo systemctl systemd-run tar
tcsh tee timeout tmux touch toybox truncate umount unshare unzip useradd userdel usermod vi vigr vim
vipw visudo wget xargs zsh
""".split())

# `python3.12` → `python`, `perl5.36` → `perl`, `node18` → `node`.
DENY_VERSION_SUFFIX = re.compile(r"^(.+?)[0-9]+(?:\.[0-9]+)*$")

DENY_PATH_PREFIXES = (
    "/etc/sudoers", "/etc/polkit-1/", "/etc/shadow", "/etc/passwd", "/etc/group",
    "/etc/gshadow", "/etc/ssh/", "/root/.ssh", "/etc/apt/",
    # The helper's own files (its policy, its kill flag, its key, its ledger), the
    # installed program, the socket's directory, and the machinery that could
    # re-point any of them: units, cron, the loader and PAM, and root's home.
    "/etc/crow/admin", "/var/lib/crow-admin", "/usr/local/libexec/crow-admin",
    "/run/crow-admin", "/etc/systemd", "/lib/systemd", "/usr/lib/systemd", "/etc/cron",
    "/etc/ld.so.preload", "/etc/ld.so.conf", "/etc/pam.d", "/etc/security", "/root",
)
DENY_HOME_SSH = re.compile(r"^/home/[^/]+/\.ssh(/|$)")

# A program may never live where a user (or a bot) can write it.
BLOCKED_PROGRAM_AREAS = ("/home", "/tmp", "/var/tmp", "/run/user", "/dev/shm")

PATTERNS = {
    "unit": re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$"),
    "integer": re.compile(r"^[0-9]{1,10}$"),
    "ipv4": re.compile(
        r"^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}"
        r"(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$"
    ),
    "port": re.compile(r"^[0-9]{1,5}$"),
}

PKG_NAME = re.compile(r"^[a-z0-9][a-z0-9+.-]{0,62}(:(amd64|i386))?$")
BOT_ID = re.compile(r"^[A-Za-z0-9._@:-]{1,64}$")
REQUEST_ID = re.compile(r"^[0-9a-f]{32}$")
PEER_UID_ARG = re.compile(r"^[0-9]{1,10}$")
PLAN_HASH = re.compile(r"^[0-9a-f]{64}$")
TOTP_CODE = re.compile(r"^[0-9]{6}$")
B32_ALPHABET = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")

INST_LINE = re.compile(r"^Inst\s+(\S+)\s+(?:\[([^\]]+)\]\s+)?\(([^)]*)\)")
APT_NO_PACKAGE = re.compile(r"^E: Unable to locate package \S+$")
APT_NO_CANDIDATE = re.compile(r"^E: Package '[^']+' has no installation candidate$")
# A pinned `name=version` whose version has left the lists: apt exits 100 with
# `E: Version '1.0' for 'alpha' was not found` and installs nothing.
APT_NO_VERSION = re.compile(r"^E: Version '[^']+' for '\S+' was not found$")
REMV_LINE = re.compile(r"^Remv\s+(\S+)")
ARCH_TOKEN = re.compile(r"\[([^\]]+)\]")

RUN_VERBS = frozenset(("run-approved", "pkg-simulate", "pkg-install", "pkg-refresh"))
CHILD_FAILURE_CODES = frozenset((NOT_ROOT_OWNED, BAD_REQUEST, FAILED))

# A plan entry rendered as apt's own `name=version` pin: the name shape read_packages
# already enforces (an arch suffix included), then a Debian version.
PINNED_PACKAGE = re.compile(
    r"^[a-z0-9][a-z0-9+.-]{0,62}(?::[a-z0-9]+)?=[A-Za-z0-9][A-Za-z0-9.+~:-]{0,127}$"
)


class Refusal(Exception):
    """A fixed code; the caller turns it into one response line and one journal line.

    `detail` is the capped output an owner needs BESIDE a code (`failed` on an
    install that refused): the caller copies the four keys in DETAIL_KEYS into the
    response and never into the journal line, which stays its one fixed sentence.
    """

    def __init__(self, code, detail=None):
        Exception.__init__(self, code)
        self.code = code
        self.detail = detail or {}


# The only fields a refusal may carry into its response, and never over `ok`/`code`.
DETAIL_KEYS = ("exit", "stdout", "stderr", "truncated")


# --------------------------------------------------------------------------- paths
class Paths(object):
    """The four root-owned locations, re-based under `root` for the test mode."""

    def __init__(self, root=ROOT):
        self.root = root if root else ROOT
        self.policy = self.rebase(POLICY)
        self.kill = self.rebase(KILL)
        self.totp_key = self.rebase(TOTP_KEY)
        self.state = self.rebase(STATE)

    def rebase(self, path):
        if self.root == ROOT:
            return path
        return posixpath.join(self.root.rstrip("/"), path.lstrip("/"))

    def state_file(self, name):
        return posixpath.join(self.state, name)


def effective_euid():
    """The uid the helper believes it runs as.

    `CROW_ADMIN_FAKE_EUID` exists for exactly one purpose: to pin the
    --selftest-root refusal in a test running as a normal user. Nothing else reads
    it.
    """
    fake = os.environ.get("CROW_ADMIN_FAKE_EUID")
    if fake is not None:
        try:
            return int(fake)
        except ValueError:
            return -1
    return os.geteuid()


# The test-only clock. Only `main` ever sets it, and only in the pinned test mode for
# a non-root euid: a live helper can never be talked out of the real clock.
_CLOCK = None


def now_s():
    """The current time in whole seconds (the selftest mode may pin it)."""
    if _CLOCK is not None:
        return _CLOCK
    return int(time.time())


# ------------------------------------------------------------------------ journal
def journal(code):
    sys.stderr.write(JOURNAL.get(code, JOURNAL[FAILED]) + "\n")
    sys.stderr.flush()


def respond(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


# ------------------------------------------------------------------- root-owned IO
def read_root_file(path, uid=None):
    """The text of a root-owned, group/other-unwritable regular file, or None."""
    uid = os.geteuid() if uid is None else uid
    try:
        before = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(before.st_mode) or before.st_uid != uid or before.st_mode & 0o022:
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        current = os.fstat(fd)
        if current.st_ino != before.st_ino or current.st_dev != before.st_dev:
            return None
        if current.st_uid != uid or current.st_mode & 0o022:
            return None
        data = os.read(fd, 1 << 20)
    finally:
        os.close(fd)
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _fsync_dir(path):
    """Make a name in this directory durable (the file itself is fsynced already)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise Refusal(FAILED)
    try:
        os.fsync(fd)
    except OSError:
        raise Refusal(FAILED)
    finally:
        os.close(fd)


def write_private_file(path, text):
    """Atomic, 0600, no symlink, durable: the ledger files are ours alone."""
    directory = posixpath.dirname(path)
    _ensure_state_dir(directory)
    try:
        temporary = path + ".tmp"
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        try:
            os.write(fd, text.encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, path)
    except OSError:
        raise Refusal(FAILED)
    _fsync_dir(directory)


def _ensure_state_dir(directory):
    """The ledger directory is a real directory of ours, never a link someone else aims."""
    try:
        info = os.lstat(directory)
    except OSError:
        try:
            os.makedirs(directory, 0o700)
            return
        except OSError:
            raise Refusal(FAILED)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise Refusal(FAILED)


class StateLock(object):
    """The one exclusive lock over STATE: the code check and the request claim.

    The lock file is opened O_NOFOLLOW and must be a regular file of ours, so a link
    (or a FIFO, or anyone else's file) planted in the state directory is a failure,
    never a lock. A lock that cannot be taken within the timeout is `failed`: the
    caller never proceeds unlocked.
    """

    def __init__(self, paths):
        self.path = paths.state_file(LOCK_FILE)
        self.fd = None

    def acquire(self):
        _ensure_state_dir(posixpath.dirname(self.path))
        try:
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        except OSError:
            raise Refusal(FAILED)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
                raise Refusal(FAILED)
            deadline = time.monotonic() + LOCK_TIMEOUT_S
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EAGAIN):
                        raise Refusal(FAILED)
                if time.monotonic() >= deadline:
                    raise Refusal(FAILED)
                time.sleep(LOCK_POLL_S)
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        self.fd = fd

    def release(self):
        fd, self.fd = self.fd, None
        if fd is None:
            return
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass


# ------------------------------------------------------------------------- policy
def load_policy(paths):
    """The root-owned policy, or an empty ceiling. Anything unreadable allows nothing."""
    text = read_root_file(paths.policy)
    if text is None:
        return {"bots": {}}
    try:
        policy = json.loads(text)
    except ValueError:
        return {"bots": {}}
    if not isinstance(policy, dict):
        return {"bots": {}}
    bots = policy.get("bots")
    if not isinstance(bots, dict):
        return {"bots": {}}
    return {"bots": bots}


def bot_policy(paths, bot_id):
    bot = load_policy(paths)["bots"].get(bot_id)
    return bot if isinstance(bot, dict) else None


def require_packages(paths, bot_id):
    """The owner's grant for software: the bot's own entry must say `packages: true`.

    It is checked right after the request parses (and its card limits hold), before
    the deny list and the program chain, so a bot without the grant never learns
    anything about this machine's apt-get.
    """
    bot = bot_policy(paths, bot_id)
    if bot is None or bot.get("packages") is not True:
        raise Refusal(PKG_NOT_GRANTED)


def shape_matches(shape, value):
    if not isinstance(shape, dict):
        return False
    kind = shape.get("k")
    if kind == "lit":
        want = shape.get("v")
        return isinstance(want, str) and value == want
    if kind == "enum":
        want = shape.get("v")
        return isinstance(want, list) and value in want
    if kind == "pattern":
        name = shape.get("v")
        if not isinstance(name, str) or name not in PATTERNS:
            return False
        if not value or value.startswith("-"):
            # A leading dash is only ever named by a lit or an enum.
            return False
        if PATTERNS[name].match(value) is None:
            return False
        if name == "port":
            return 1 <= int(value) <= 65535
        return True
    return False


def args_match(shapes, args):
    if not isinstance(shapes, list) or len(shapes) != len(args):
        return False
    return all(shape_matches(shape, value) for shape, value in zip(shapes, args))


def select_command(paths, bot_id, program, argv):
    """The policy entry for this program and these arguments, or not_allowed."""
    bot = bot_policy(paths, bot_id)
    if bot is None:
        raise Refusal(NOT_ALLOWED)
    commands = bot.get("commands")
    if not isinstance(commands, list):
        raise Refusal(NOT_ALLOWED)
    for entry in commands:
        if not isinstance(entry, dict):
            continue
        if entry.get("program") != program:
            continue
        if not args_match(entry.get("args"), argv[1:]):
            continue
        return entry
    raise Refusal(NOT_ALLOWED)


def entry_timeout(entry):
    value = entry.get("timeout_s")
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        return DEFAULT_TIMEOUT_S
    return min(value, MAX_TIMEOUT_S)


# ------------------------------------------------------------- limits and deny list
def check_limits(argv):
    if len(argv) > MAX_ARGS:
        raise Refusal(TOO_LONG)
    for element in argv:
        if not isinstance(element, str):
            raise Refusal(BAD_REQUEST)
        for char in element:
            # Printable ASCII only: no NUL, no newline, no non-ASCII.
            if char < " " or char > "~":
                raise Refusal(TOO_LONG)
        if len(element.encode("utf-8")) > MAX_ARG_BYTES:
            raise Refusal(TOO_LONG)
    if len(" ".join(argv)) > MAX_RENDERED:
        raise Refusal(TOO_LONG)


def denied_program_name(name):
    """A program name the ceiling refuses, with its version suffix removed first."""
    if not name:
        return False
    if name in DENY_PROGRAMS:
        return True
    stripped = DENY_VERSION_SUFFIX.sub(r"\1", name)
    return stripped in DENY_PROGRAMS


def path_is_denied(path):
    if DENY_HOME_SSH.match(path):
        return True
    for prefix in DENY_PATH_PREFIXES:
        if path == prefix.rstrip("/") or path.startswith(prefix):
            return True
    return False


def resolved_path(candidate):
    """One candidate as the absolute path the run would see.

    The command runs with the working directory `/`, so a relative name means
    `/name`; every form is normalised (`..`, `.`, `//`) before the prefix check.
    """
    if candidate.startswith("/"):
        return posixpath.normpath(candidate)
    return posixpath.normpath("/" + candidate)


def deny_candidates(element):
    """Every reading of one argv element that could name a denied path.

    (a) the element itself, (b) the part after the first `=`, (c) EVERY suffix that
    starts at a `/` inside it (so `-o/etc/shadow` names `/etc/shadow`), and (d) the
    element resolved against `/` when it is relative.
    """
    candidates = [element]
    if "=" in element:
        candidates.append(element.split("=", 1)[1])
    for index, char in enumerate(element):
        if char == "/":
            candidates.append(element[index:])
    return candidates


def check_denied(argv):
    """The deny list is checked on every element, before the policy can allow it."""
    for element in argv:
        if denied_program_name(os.path.basename(element)):
            raise Refusal(DENIED)
        for candidate in deny_candidates(element):
            if path_is_denied(resolved_path(candidate)):
                raise Refusal(DENIED)


def check_program_shape(program):
    """The program must already be in the one normal form the chain and policy use.

    `check_denied` and `open_chain` both read the program's path string; a form they
    read differently from the kernel (`/usr/bin/bash/`, `/usr//bin/bash`,
    `/usr/bin/../bin/bash`) is refused as bad_request before either runs.
    """
    if program.endswith("/") or "//" in program or "/./" in program or "/../" in program:
        raise Refusal(BAD_REQUEST)
    if program.startswith("/") and posixpath.normpath(program) != program:
        raise Refusal(BAD_REQUEST)


def in_blocked_area(logical):
    for area in BLOCKED_PROGRAM_AREAS:
        if logical == area or logical.startswith(area + "/"):
            return True
    return False


def normalise_program(program):
    if not isinstance(program, str) or not program.startswith("/"):
        raise Refusal(NOT_ALLOWED)
    normalised = posixpath.normpath(program)
    if normalised == "/" or normalised.endswith("/"):
        raise Refusal(NOT_ALLOWED)
    return normalised


# ----------------------------------------------------------------- program chain
def _require_owned(info, uids, directory):
    if info.st_uid not in uids or info.st_mode & 0o022:
        raise Refusal(NOT_ROOT_OWNED)
    if directory and not stat.S_ISDIR(info.st_mode):
        raise Refusal(NOT_ROOT_OWNED)


def open_chain(paths, logical, uid):
    """An O_PATH fd on a verified program. Every component is opened with
    O_PATH|O_NOFOLLOW from the root, so a symlink is refused rather than followed
    (a link into a writable directory would otherwise pass an ownership check made
    on the path string).

    `uid` is the one uid that counts as root, or a collection of them.
    """
    if isinstance(uid, int):
        uids = (uid,)
    else:
        uids = uid
    parts = [part for part in logical.split("/") if part]
    if not parts or len(parts) > MAX_DEPTH:
        raise Refusal(NOT_ROOT_OWNED)
    if in_blocked_area(logical):
        raise Refusal(NOT_ROOT_OWNED)
    fd = None
    try:
        fd = os.open(paths.root, os.O_PATH | os.O_NOFOLLOW | os.O_DIRECTORY)
        _require_owned(os.fstat(fd), uids, True)
        for index, part in enumerate(parts):
            last = index == len(parts) - 1
            try:
                opened = os.open(part, os.O_PATH | os.O_NOFOLLOW, dir_fd=fd)
            except OSError:
                raise Refusal(NOT_ROOT_OWNED)
            os.close(fd)
            fd = opened
            info = os.fstat(fd)
            if stat.S_ISLNK(info.st_mode):
                raise Refusal(NOT_ROOT_OWNED)
            _require_owned(info, uids, not last)
            if last and not stat.S_ISREG(info.st_mode):
                raise Refusal(NOT_ROOT_OWNED)
        verified = fd
        fd = None
        return verified
    except OSError:
        raise Refusal(NOT_ROOT_OWNED)
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


# ------------------------------------------------------- the shebang interpreter
SHEBANG = b"#!"
SHEBANG_MAX = 256
# The most symlinks one interpreter path may name, in total, before it is refused.
INTERPRETER_HOPS = 40


def read_head(fd, limit=SHEBANG_MAX):
    """The first bytes of an already-verified program, through /proc/self/fd.

    The fd is the O_PATH fd the chain check verified, so this reads the very inode
    that would be exec'd — and a head we cannot read is a program we cannot judge.
    """
    try:
        reader = os.open("/proc/self/fd/%d" % fd, os.O_RDONLY | os.O_NONBLOCK)
    except OSError:
        raise Refusal(NOT_ROOT_OWNED)
    try:
        return os.read(reader, limit)
    except OSError:
        raise Refusal(NOT_ROOT_OWNED)
    finally:
        os.close(reader)


def interpreter_of(fd):
    """The interpreter a `#!` program names, or None for a program that is not a script.

    Only the first word counts: the kernel passes the rest of the line as a single
    argument. A relative interpreter is bad_request, never a guess — the kernel
    itself only resolves an absolute one, so a relative name is not a path this
    helper could judge.
    """
    head = read_head(fd)
    if not head.startswith(SHEBANG):
        return None
    words = head[len(SHEBANG):].split(b"\n", 1)[0].split()
    word = words[0] if words else b""
    try:
        text = word.decode("utf-8")
    except UnicodeDecodeError:
        raise Refusal(NOT_ROOT_OWNED)
    if not text.startswith("/"):
        raise Refusal(BAD_REQUEST)
    return text


def root_like_uids(selftest):
    """The uids that count as root for the interpreter's REAL-path chain.

    A live helper accepts exactly uid 0. The pinned test mode cannot prove real root
    ownership (it is refused for a root euid, so it is never a live path), and the
    suite's scratch sandbox is often a user namespace where the host's root is not
    mapped at all: there stat reports the kernel's overflow uid instead of 0. So the
    test mode also accepts the caller's own uid and that overflow uid — nothing that
    could only be a piece of a live run changes.
    """
    uids = {0}
    if not selftest:
        return uids
    uids.add(os.geteuid())
    try:
        with open("/proc/sys/kernel/overflowuid", "r") as handle:
            overflow = handle.read().strip()
    except OSError:
        overflow = ""
    if overflow.isdigit():
        uids.add(int(overflow))
    return uids


def _close_quietly(fd):
    try:
        os.close(fd)
    except OSError:
        pass


def open_interpreter(interpreter, uids):
    """An O_PATH fd on a script's interpreter, walked LITERALLY from the root.

    `realpath` proves only the final path's components: a symlink on the way can sit
    in a directory someone else may write, and be re-pointed between this check and
    the kernel's own exec. So the walk starts at `/` and opens each component with
    O_PATH|O_NOFOLLOW relative to its parent: a directory, and the final file, must
    pass the same rule `open_chain` applies (a root-like owner, no group or other
    write bit), and a symlink is followed only when the link itself is root's — its
    parent has already passed, because the walk reached it from `/`. An absolute
    target restarts the walk from `/`, a relative one continues from the link's own
    directory, `..` never goes above `/`, and at most INTERPRETER_HOPS links in total
    are followed.
    """
    remaining = [part for part in interpreter.split("/") if part]
    if not remaining or len(remaining) > MAX_DEPTH:
        raise Refusal(NOT_ROOT_OWNED)
    fds = []          # the directory chain from / down to the current directory
    opened = None
    try:
        opened = os.open(Paths(ROOT).root, os.O_PATH | os.O_NOFOLLOW | os.O_DIRECTORY)
        _require_owned(os.fstat(opened), uids, True)
        fds.append(opened)
        opened = None
        hops = 0
        while remaining:
            if len(remaining) > MAX_DEPTH:
                raise Refusal(NOT_ROOT_OWNED)
            part = remaining.pop(0)
            if part == ".":
                continue
            if part == "..":
                if len(fds) > 1:
                    _close_quietly(fds.pop())
                continue
            opened = os.open(part, os.O_PATH | os.O_NOFOLLOW, dir_fd=fds[-1])
            info = os.fstat(opened)
            if stat.S_ISLNK(info.st_mode):
                # The link's directory already passed the rule, so its own owner is the
                # one fact left to prove: only root could have made this link.
                if info.st_uid not in uids:
                    raise Refusal(NOT_ROOT_OWNED)
                target = os.readlink(part, dir_fd=fds[-1])
                _close_quietly(opened)
                opened = None
                hops += 1
                if hops > INTERPRETER_HOPS:
                    raise Refusal(NOT_ROOT_OWNED)
                if target.startswith("/"):
                    while len(fds) > 1:
                        _close_quietly(fds.pop())
                remaining[0:0] = [piece for piece in target.split("/") if piece]
                continue
            _require_owned(info, uids, bool(remaining))
            if not remaining:
                if not stat.S_ISREG(info.st_mode):
                    raise Refusal(NOT_ROOT_OWNED)
                verified = opened
                opened = None
                return verified
            fds.append(opened)
            opened = None
    except OSError:
        raise Refusal(NOT_ROOT_OWNED)
    finally:
        while fds:
            _close_quietly(fds.pop())
        if opened is not None:
            _close_quietly(opened)
    raise Refusal(NOT_ROOT_OWNED)


def check_interpreter(fd, selftest):
    """A script's interpreter must be root-owned all the way down its LITERAL path.

    The kernel follows the shebang itself at exec (`/bin/sh` is a symlink to
    `/usr/bin/dash` on a merged-usr host), so this walks the interpreter's own path
    against the REAL filesystem — never re-based under the selftest root. Every
    directory and the final file must be root's with no group or other write bit, and
    a link is trusted only when the link itself is root's, so nobody but root can
    change what runs. An interpreter that is itself a `#!` script is refused: the
    kernel would run ITS interpreter, which this check never sees.
    """
    interpreter = interpreter_of(fd)
    if interpreter is None:
        return
    verified = open_interpreter(interpreter, root_like_uids(selftest))
    try:
        if read_head(verified, len(SHEBANG)).startswith(SHEBANG):
            raise Refusal(NOT_ROOT_OWNED)
    finally:
        os.close(verified)


def check_program(paths, argv0, uid, selftest=False):
    """The program-chain check on its own, in its place in the order."""
    logical = normalise_program(argv0)
    fd = open_chain(paths, logical, uid)
    try:
        check_interpreter(fd, selftest)
    finally:
        os.close(fd)
    return logical


# ------------------------------------------------------------------------ the run
def _write_all(fd, data):
    while data:
        try:
            written = os.write(fd, data)
        except OSError:
            return
        data = data[written:]


def _kill_tree(pid):
    try:
        if os.getpgid(pid) == pid:
            os.killpg(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except OSError:
        pass


def _exec_verified(paths, argv, env, uid, selftest=False):
    """Verify and exec in THIS process: no window between the check and the exec."""
    fd = open_chain(paths, normalise_program(argv[0]), uid)
    try:
        check_interpreter(fd, selftest)
        os.set_inheritable(fd, True)
        try:
            os.execve(fd, argv, env)
        except OSError:
            # A kernel that refuses to exec an O_PATH fd: the /proc entry names the
            # very inode that was verified, so this fallback judges nothing new.
            os.execve("/proc/self/fd/%d" % fd, argv, env)
    finally:
        os.close(fd)


def _drain(pid, readers, timeout_s):
    """Collect each fd up to its cap; kill the process group at the deadline."""
    caps = dict((fd, cap) for fd, (_name, cap) in readers.items())
    names = dict((fd, name) for fd, (name, _cap) in readers.items())
    buffers = dict((name, bytearray()) for name, _cap in readers.values())
    truncated = False
    timed_out = False
    open_fds = set(readers)
    deadline = time.monotonic() + timeout_s
    grace = False
    while open_fds:
        now = time.monotonic()
        if now >= deadline:
            if not grace:
                _kill_tree(pid)
                grace = True
                timed_out = True
                deadline = now + 2.0
                continue
            break
        try:
            ready, _w, _x = select.select(list(open_fds), [], [], max(0.0, min(deadline - now, 0.5)))
        except OSError:
            break
        for fd in ready:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                open_fds.discard(fd)
                try:
                    os.close(fd)
                except OSError:
                    pass
                continue
            buffer = buffers[names[fd]]
            room = caps[fd] - len(buffer)
            if len(chunk) > room:
                truncated = True
                if room > 0:
                    buffer.extend(chunk[:room])
            else:
                buffer.extend(chunk)
    for fd in open_fds:
        try:
            os.close(fd)
        except OSError:
            pass
    return buffers, truncated, timed_out


def _run_direct(paths, argv, env, uid, timeout_s, cap, selftest=False):
    started = time.monotonic()
    out_r, out_w = os.pipe()
    err_r, err_w = os.pipe()
    status_r, status_w = os.pipe()
    pid = os.fork()
    if pid == 0:  # child: verify again, then exec. Nothing here returns.
        try:
            os.close(out_r)
            os.close(err_r)
            os.close(status_r)
            os.setsid()
            os.dup2(out_w, 1)
            os.dup2(err_w, 2)
            os.close(out_w)
            os.close(err_w)
            devnull = os.open(os.devnull, os.O_RDONLY)
            os.dup2(devnull, 0)
            if devnull > 2:
                os.close(devnull)
            try:
                _exec_verified(paths, argv, env, uid, selftest)
            except Refusal as refusal:
                _write_all(status_w, refusal.code.encode("utf-8") + b"\n")
            except OSError:
                _write_all(status_w, FAILED.encode("utf-8") + b"\n")
        finally:
            os._exit(126)
    os.close(out_w)
    os.close(err_w)
    os.close(status_w)
    readers = {out_r: ("stdout", cap), err_r: ("stderr", cap), status_r: ("status", 4096)}
    buffers, truncated, timed_out = _drain(pid, readers, timeout_s)
    try:
        _pid, status = os.waitpid(pid, 0)
    except OSError:
        status = 0
    if timed_out:
        raise Refusal(TIMEOUT)
    failure = buffers["status"].decode("utf-8", "replace").strip()
    if failure:
        raise Refusal(failure if failure in CHILD_FAILURE_CODES else FAILED)
    return {
        "ok": True,
        "exit": os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else 0,
        "stdout": buffers["stdout"].decode("utf-8", "replace"),
        "stderr": buffers["stderr"].decode("utf-8", "replace"),
        "truncated": truncated,
        "ms": int((time.monotonic() - started) * 1000),
    }


def build_systemd_run_argv(argv, timeout_s, request_id, extra_env=None):
    """The exact `systemd-run` argv for one command.

    Pure (apart from the random unit suffix a simulate with no request id gets), so a
    test can pin the built command line instead of reading it out of a log. The
    child is always `python3 -I -S <helper> --exec-fd-child`, never the helper's own
    shebang, and an apt run's fixed environment travels as `-E NAME=VALUE` — the
    unit does not inherit this process's environment, so it has to be passed.
    """
    suffix = request_id if request_id else os.urandom(8).hex()
    command = [
        SYSTEMD_RUN,
        "--unit=crow-admin-run-%s" % suffix,
        "--wait",
        "--collect",
        "--pipe",
        "-p", "RuntimeMaxSec=%d" % timeout_s,
        "-p", "StandardInput=null",
        "-p", "KillMode=control-group",
    ]
    for name in sorted(extra_env or {}):
        command += ["-E", "%s=%s" % (name, (extra_env or {})[name])]
    command += ["--", PYTHON, "-I", "-S", EXEC_CHILD, "--exec-fd-child"]
    return command + list(argv)


def _run_through_systemd(paths, argv, env, timeout_s, cap, request_id, extra_env=None):
    """The installed path: the unit, not this process, runs the command.

    The unit's ExecStart is the same helper in --exec-fd-child mode, which re-opens
    and re-checks the program itself and then execs it, so the check and the exec
    still happen in one process.
    """
    started = time.monotonic()
    command = build_systemd_run_argv(argv, timeout_s, request_id, extra_env)
    try:
        finished = subprocess.run(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=dict(env), timeout=timeout_s + 60, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        raise Refusal(FAILED)
    elapsed = time.monotonic() - started
    if finished.returncode == 126:
        raise Refusal(FAILED)
    if finished.returncode != 0 and elapsed >= timeout_s - 1:
        raise Refusal(TIMEOUT)
    out = finished.stdout
    err = finished.stderr
    truncated = len(out) > cap or len(err) > cap
    return {
        "ok": True,
        "exit": finished.returncode if finished.returncode >= 0 else 128 - finished.returncode,
        "stdout": out[:cap].decode("utf-8", "replace"),
        "stderr": err[:cap].decode("utf-8", "replace"),
        "truncated": truncated,
        "ms": int(elapsed * 1000),
    }


def run_program(paths, argv, uid, selftest, request_id, timeout_s, extra_env=None, cap=OUTPUT_CAP):
    check_program(paths, argv[0], uid, selftest)
    env = dict(BASE_ENV)
    if extra_env:
        env.update(extra_env)
    if selftest:
        return _run_direct(paths, argv, env, uid, timeout_s, cap, selftest)
    return _run_through_systemd(paths, argv, env, timeout_s, cap, request_id, extra_env)


# ----------------------------------------------------------------------- the TOTP
def read_secret(paths):
    text = read_root_file(paths.totp_key)
    if text is None:
        raise Refusal(BAD_CODE)
    compact = re.sub(r"\s+", "", text).upper().rstrip("=")
    if not compact or any(char not in B32_ALPHABET for char in compact):
        raise Refusal(BAD_CODE)
    try:
        return base64.b32decode(compact + "=" * ((8 - len(compact) % 8) % 8))
    except Exception:  # noqa: BLE001 - any decoding problem is a non-verifying key
        raise Refusal(BAD_CODE)


def hotp(key, step, digits=6):
    mac = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = mac[-1] & 0x0F
    binary = struct.unpack(">I", mac[offset:offset + 4])[0] & 0x7FFFFFFF
    return "%0*d" % (digits, binary % (10 ** digits))


def read_used_steps(paths):
    """The steps already spent, and the highest step ever accepted.

    The high-water mark is the whole point of the second value: a clock that jumps
    backwards must not make an old step acceptable again, so a step lower than the
    mark (minus the one-step window) is refused even when it is not in the set.
    """
    path = paths.state_file(TOTP_STATE)
    try:
        if not os.path.lexists(path):
            return set(), 0
        text = read_root_file(path)
    except OSError:
        raise Refusal(FAILED)
    if text is None:
        raise Refusal(FAILED)
    try:
        stored = json.loads(text)
    except ValueError:
        raise Refusal(FAILED)
    if not isinstance(stored, dict):
        raise Refusal(FAILED)
    steps = stored.get("steps")
    if not isinstance(steps, list):
        raise Refusal(FAILED)
    high = stored.get("last_step")
    if not isinstance(high, int) or isinstance(high, bool):
        raise Refusal(FAILED)
    return set(step for step in steps if isinstance(step, int) and not isinstance(step, bool)), high


def write_used_steps(paths, current, steps, high):
    kept = sorted(step for step in steps if step >= current - 2)
    write_private_file(
        paths.state_file(TOTP_STATE),
        json.dumps({"last_step": max([high] + kept), "steps": kept}) + "\n",
    )


# ------------------------------------------------- the bad-code ledger and lockout
def read_bad_codes(paths):
    """The recent failures and the lockout, or a failure: a ledger we cannot read
    cannot prove there is no lockout, so it refuses rather than forgives."""
    path = paths.state_file(BAD_CODES)
    try:
        if not os.path.lexists(path):
            return {"failures": [], "locked_until": 0}
        text = read_root_file(path)
    except OSError:
        raise Refusal(FAILED)
    if text is None:
        raise Refusal(FAILED)
    try:
        stored = json.loads(text)
    except ValueError:
        raise Refusal(FAILED)
    if not isinstance(stored, dict):
        raise Refusal(FAILED)
    failures = stored.get("failures")
    locked_until = stored.get("locked_until")
    if not isinstance(failures, list) or not isinstance(locked_until, int) or isinstance(locked_until, bool):
        raise Refusal(FAILED)
    if any(not isinstance(entry, int) or isinstance(entry, bool) for entry in failures):
        raise Refusal(FAILED)
    return {"failures": failures, "locked_until": locked_until}


def write_bad_codes(paths, failures, locked_until):
    write_private_file(
        paths.state_file(BAD_CODES),
        json.dumps({"failures": sorted(failures), "locked_until": locked_until}) + "\n",
    )


def lockout_active(paths):
    return read_bad_codes(paths)["locked_until"] > now_s()


def reset_lockout(paths):
    """The root repair mode: clear the bad-code ledger and the lockout, and nothing else.

    It does NOT touch the used-step ledger (nor its high-water mark), so a code spent
    a moment before the lockout is still refused as code_reused afterwards, and it
    does not touch the kill flag: the owner turns that off with a code. Under the one
    STATE lock every code check takes, so a reset and a failing helper cannot
    interleave into a half-cleared ledger.
    """
    lock = StateLock(paths)
    try:
        lock.acquire()
        try:
            # A ledger we cannot read is a failure, never a reset that quietly forgets it.
            read_bad_codes(paths)
            write_bad_codes(paths, [], 0)
        finally:
            lock.release()
    except Refusal as refusal:
        journal(refusal.code)
        return 1
    sys.stderr.write(LOCKOUT_RESET + "\n")
    sys.stderr.flush()
    return 0


def set_kill_on(paths):
    """Turn the kill switch on: the presence of the flag IS the switch."""
    try:
        directory = posixpath.dirname(paths.kill)
        if not os.path.isdir(directory):
            os.makedirs(directory, 0o755)
        fd = os.open(paths.kill, os.O_WRONLY | os.O_CREAT, 0o600)
        os.close(fd)
    except OSError:
        raise Refusal(FAILED)


def record_bad_code(paths, ledger, now):
    """One failed code check: count it, and trip the lockout at the fifth.

    The caller holds STATE/lock, so sixteen helpers failing at once still record
    their failures one after another and the ledger never grows past the limit.
    The window is the whole memory: a success clears nothing.
    """
    failures = [stamp for stamp in ledger["failures"] if stamp > now - BAD_CODE_WINDOW_S]
    before = ledger["locked_until"]
    locked_until = before
    if len(failures) < BAD_CODE_LIMIT:
        failures.append(now)
        if len(failures) >= BAD_CODE_LIMIT:
            locked_until = max(locked_until, now + LOCKOUT_S)
            set_kill_on(paths)
    elif locked_until <= now:
        # The window still holds the limit (a clock that jumped back): lock again.
        locked_until = now + LOCKOUT_S
        set_kill_on(paths)
    write_bad_codes(paths, failures, locked_until)
    # One start line per lockout, written where the lockout begins — the caller holds
    # STATE/lock, so sixteen helpers failing at once still write it exactly once.
    if before <= now < locked_until:
        sys.stderr.write(LOCKOUT_STARTED + "\n")
        sys.stderr.flush()


def match_code(paths, code, current):
    """The previous, current and next step, compared (no ledger write)."""
    if not isinstance(code, str) or TOTP_CODE.match(code) is None:
        raise Refusal(BAD_CODE)
    key = read_secret(paths)
    for candidate in (current - 1, current, current + 1):
        if hmac.compare_digest(hotp(key, candidate), code):
            return candidate
    raise Refusal(BAD_CODE)


def verify_code(paths, code):
    """The admin code: the previous, current and next step, each accepted once.

    Runs under STATE/lock. The lockout is judged here (and again, cheaply, by the
    dispatcher) and every failed comparison is recorded; a step at or below the
    high-water mark is code_reused however the clock moved.
    """
    ledger = read_bad_codes(paths)
    now = now_s()
    if ledger["locked_until"] > now:
        raise Refusal(LOCKED)
    current = now // STEP_S
    try:
        matched = match_code(paths, code, current)
    except Refusal as refusal:
        if refusal.code == BAD_CODE:
            record_bad_code(paths, ledger, now)
        raise
    used, high = read_used_steps(paths)
    if matched < high - 1 or matched in used:
        raise Refusal(CODE_REUSED)
    used.add(matched)
    write_used_steps(paths, current, used, max(high, matched))


# ------------------------------------------------------- single use and the window
def read_used_ids(paths):
    path = paths.state_file(USED_IDS)
    try:
        size = os.lstat(path).st_size
    except OSError:
        return set()
    if size > MAX_LEDGER:
        # A ledger we cannot read in full cannot prove a request is unused.
        raise Refusal(FAILED)
    text = read_root_file(path)
    if text is None:
        raise Refusal(FAILED)
    return set(line.strip() for line in text.split("\n") if line.strip())


def append_used_id(paths, request_id):
    directory = posixpath.dirname(paths.state_file(USED_IDS))
    path = paths.state_file(USED_IDS)
    _ensure_state_dir(directory)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        try:
            os.write(fd, (request_id + "\n").encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        raise Refusal(FAILED)
    _fsync_dir(directory)


def claim_id(paths, request_id):
    """One atomic create per request id: an existing claim is `used`.

    The id is validated again here, right before its name becomes a path, so this
    can only ever create a file directly inside STATE/req. O_EXCL makes the create
    the claim itself: two helpers cannot both win one request id.
    """
    if not isinstance(request_id, str) or REQUEST_ID.match(request_id) is None:
        raise Refusal(BAD_REQUEST)
    directory = paths.state_file(REQ_DIR)
    _ensure_state_dir(directory)
    path = posixpath.join(directory, request_id)
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    except OSError as error:
        if error.errno == errno.EEXIST:
            raise Refusal(USED)
        raise Refusal(FAILED)
    try:
        os.fsync(fd)
    except OSError:
        raise Refusal(FAILED)
    finally:
        os.close(fd)
    _fsync_dir(directory)


def claim_request(paths, request_id, expires_at):
    """Recorded BEFORE the run, so a crash can never run one approval twice.

    The caller holds STATE/lock, and the claim is on top of that its own atomic
    create, so the ledger can never be the only thing that remembers a request.
    """
    now = now_s()
    if expires_at <= now:
        raise Refusal(EXPIRED)
    if expires_at > now + APPROVAL_WINDOW_S:
        raise Refusal(EXPIRED)
    if request_id in read_used_ids(paths):
        raise Refusal(USED)
    claim_id(paths, request_id)
    append_used_id(paths, request_id)


def authorised(paths, body, request_id=None, expires_at=None):
    """The read-modify-write half of a verb, under STATE/lock and no longer.

    The lock is released before the caller runs anything: a long install must never
    hold the door shut for a kill-switch call or another request.
    """
    lock = StateLock(paths)
    lock.acquire()
    try:
        verify_code(paths, body.get("totp"))
        if request_id is not None:
            claim_request(paths, request_id, expires_at)
    finally:
        lock.release()


# ------------------------------------------------------------------ request fields
def read_request_id(body):
    value = body.get("request_id")
    if not isinstance(value, str) or REQUEST_ID.match(value) is None:
        raise Refusal(BAD_REQUEST)
    return value


def read_bot_id(body):
    value = body.get("bot_id")
    if not isinstance(value, str) or BOT_ID.match(value) is None:
        raise Refusal(BAD_REQUEST)
    return value


def read_expires_at(body):
    value = body.get("expires_at")
    if not isinstance(value, int) or isinstance(value, bool):
        raise Refusal(BAD_REQUEST)
    return value


def read_packages(body):
    value = body.get("packages")
    if not isinstance(value, list) or not value:
        raise Refusal(BAD_REQUEST)
    for name in value:
        if not isinstance(name, str) or PKG_NAME.match(name) is None:
            raise Refusal(BAD_REQUEST)
    if len(value) > MAX_PACKAGES:
        raise Refusal(TOO_LONG)
    return list(value)


# ------------------------------------------------------------------------ packages
def _deb_split(version):
    """A Debian version as (epoch, upstream, revision)."""
    epoch, upstream, revision = 0, version, ""
    if ":" in version:
        head, _sep, rest = version.partition(":")
        if head.isdigit():
            epoch, upstream = int(head), rest
    if "-" in upstream:
        upstream, _sep, revision = upstream.rpartition("-")
    return epoch, upstream, revision


def _order(char):
    """dpkg's ordering weight of one non-digit character.

    A tilde sorts before everything, the end of the string included; letters sort
    before every other non-letter; and end of string is 0.
    """
    if char == "~":
        return -1
    if ("a" <= char <= "z") or ("A" <= char <= "Z"):
        return ord(char)
    return ord(char) + 256


def _compare_nondigits(left, right):
    for index in range(max(len(left), len(right))):
        a = _order(left[index]) if index < len(left) else 0
        b = _order(right[index]) if index < len(right) else 0
        if a != b:
            return -1 if a < b else 1
    return 0


def _compare_digits(left, right):
    left = left.lstrip("0")
    right = right.lstrip("0")
    if len(left) != len(right):
        return -1 if len(left) < len(right) else 1
    if left == right:
        return 0
    return -1 if left < right else 1


def _compare_fragment(left, right):
    """dpkg's comparison of one upstream or revision string: non-digit run, then
    digit run, repeated until both are exhausted (one of either may be empty)."""
    i = j = 0
    while i < len(left) or j < len(right):
        a_end, b_end = i, j
        while a_end < len(left) and not left[a_end].isdigit():
            a_end += 1
        while b_end < len(right) and not right[b_end].isdigit():
            b_end += 1
        result = _compare_nondigits(left[i:a_end], right[j:b_end])
        if result:
            return result
        a_digits, b_digits = a_end, b_end
        while a_digits < len(left) and left[a_digits].isdigit():
            a_digits += 1
        while b_digits < len(right) and right[b_digits].isdigit():
            b_digits += 1
        result = _compare_digits(left[a_end:a_digits], right[b_end:b_digits])
        if result:
            return result
        i, j = a_digits, b_digits
    return 0


def compare_versions(left, right):
    """-1, 0 or 1 for two Debian version strings, the way dpkg orders them."""
    left_epoch, left_upstream, left_revision = _deb_split(left)
    right_epoch, right_upstream, right_revision = _deb_split(right)
    if left_epoch != right_epoch:
        return -1 if left_epoch < right_epoch else 1
    result = _compare_fragment(left_upstream, right_upstream)
    if result:
        return result
    return _compare_fragment(left_revision, right_revision)


def plan_from_simulate(text):
    """Parse `apt-get -s install` output into install / upgrade / remove / downgrade."""
    plan = {"install": [], "upgrade": [], "remove": [], "downgrade": []}
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        removal = REMV_LINE.match(line)
        if removal:
            plan["remove"].append({"name": removal.group(1)})
            continue
        install = INST_LINE.match(line)
        if not install:
            continue  # Conf, "The following NEW packages…", bullet lines: no action
        name, previous, rest = install.group(1), install.group(2), install.group(3)
        tokens = rest.split()
        if not tokens:
            raise Refusal(FAILED)
        arch_token = ARCH_TOKEN.search(rest)
        entry = {
            "name": name,
            "version": tokens[0],
            "arch": arch_token.group(1) if arch_token else "unknown",
        }
        if previous is None:
            plan["install"].append(entry)
        elif compare_versions(entry["version"], previous) > 0:
            plan["upgrade"].append(entry)
        else:
            plan["downgrade"].append(entry)
    for action in ("install", "upgrade", "remove", "downgrade"):
        plan[action].sort(key=lambda item: item["name"])
    return plan


def pinned_arguments(plan):
    """The plan's own names and versions, as apt's `name=version` pins.

    Every install and every upgrade the card showed is pinned — dependencies the
    owner never named included — so the version that runs is the version that was
    approved, not whatever the mirror offers a moment later.
    """
    arguments = []
    for action in ("install", "upgrade"):
        for entry in plan[action]:
            pinned = "%s=%s" % (entry.get("name", ""), entry.get("version", ""))
            if PINNED_PACKAGE.match(pinned) is None:
                # A plan entry we cannot pin exactly is a plan we cannot run.
                raise Refusal(PLAN_CHANGED)
            arguments.append(pinned)
    return arguments


def plan_hash(plan):
    """sha256 over the sorted (action, name, version, arch) tuples."""
    tuples = []
    for action in ("install", "upgrade", "remove", "downgrade"):
        for entry in plan[action]:
            tuples.append((action, entry["name"], entry.get("version", ""), entry.get("arch", "")))
    blob = "\n".join("\t".join(item) for item in sorted(tuples))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def simulate_reports_missing_package(result):
    """`apt-get -s install` said a requested name is not in this machine's sources.

    Only apt's two fixed shapes count (on either stream): anything else is a plain
    failure, and a missing name carries no request content, so nothing is echoed.
    """
    for stream in ("stderr", "stdout"):
        for raw in result[stream].splitlines():
            line = raw.strip()
            if APT_NO_PACKAGE.match(line) or APT_NO_CANDIDATE.match(line):
                return True
    return False


def install_refused_as_plan_change(result):
    """The real install said the approved plan is no longer what this host offers.

    A pinned `name=version` whose version has left the package lists makes apt print
    `E: Version '1.0' for 'alpha' was not found` and exit 100 with nothing installed;
    a name gone altogether prints the simulate's own two shapes. Either way the
    answer is `plan_changed`, the same code a moved plan already gets: the owner asks
    again and sees the plan the machine would really run.
    """
    for stream in ("stderr", "stdout"):
        for raw in result[stream].splitlines():
            if APT_NO_VERSION.match(raw.strip()):
                return True
    return simulate_reports_missing_package(result)


def apt_simulate(paths, uid, selftest, packages):
    argv = [APT, "-s", "install", "--no-remove"] + packages
    result = run_program(
        paths, argv, uid, selftest, None, PKG_SIMULATE_TIMEOUT_S,
        extra_env=NONINTERACTIVE, cap=SIMULATE_CAP,
    )
    if result["truncated"]:
        # A plan we cannot read in full cannot be shown on a card, so it is refused.
        raise Refusal(FAILED)
    if result["exit"] != 0:
        # A name apt cannot find is the owner's answer, not a broken helper: an
        # install re-simulates, so a name that disappears before the install
        # answers the same way.
        if simulate_reports_missing_package(result):
            raise Refusal(PKG_UNAVAILABLE)
        raise Refusal(FAILED)
    return plan_from_simulate(result["stdout"])


def read_simulate_calls(paths):
    """The recent `pkg-simulate` stamps, or a failure: a rate we cannot read cannot
    be shown to be under the limit."""
    path = paths.state_file(SIMULATE_CALLS)
    try:
        if not os.path.lexists(path):
            return []
        text = read_root_file(path)
    except OSError:
        raise Refusal(FAILED)
    if text is None:
        raise Refusal(FAILED)
    try:
        stored = json.loads(text)
    except ValueError:
        raise Refusal(FAILED)
    calls = stored.get("calls") if isinstance(stored, dict) else None
    if not isinstance(calls, list):
        raise Refusal(FAILED)
    if any(not isinstance(entry, int) or isinstance(entry, bool) for entry in calls):
        raise Refusal(FAILED)
    return calls


def check_simulate_rate(paths):
    """At most SIMULATE_LIMIT simulate runs a minute for this whole host.

    Recorded in STATE under the same lock every other ledger uses, so concurrent
    helpers share one budget. A refused call is not recorded: it must not be able to
    hold the window full for ever.
    """
    now = now_s()
    lock = StateLock(paths)
    lock.acquire()
    try:
        recent = [stamp for stamp in read_simulate_calls(paths) if stamp > now - SIMULATE_WINDOW_S]
        if len(recent) >= SIMULATE_LIMIT:
            raise Refusal(BUSY)
        recent.append(now)
        write_private_file(
            paths.state_file(SIMULATE_CALLS),
            json.dumps({"calls": sorted(recent)}) + "\n",
        )
    finally:
        lock.release()


# --------------------------------------------------------------------------- verbs
def do_kill(paths, body):
    on = body.get("on")
    if not isinstance(on, bool):
        raise Refusal(BAD_REQUEST)
    if on:
        # Turning the switch ON never needs a code: stopping must always be possible.
        set_kill_on(paths)
        return {"ok": True, "killed": True}
    authorised(paths, body)
    try:
        os.unlink(paths.kill)
    except OSError as error:
        if error.errno != errno.ENOENT:
            raise Refusal(FAILED)
    return {"ok": True, "killed": False}


def do_run_approved(paths, uid, selftest, body):
    request_id = read_request_id(body)
    bot_id = read_bot_id(body)
    canonical = body.get("argv")
    if not isinstance(canonical, list) or not canonical:
        raise Refusal(BAD_REQUEST)
    read_expires_at(body)

    check_limits(canonical)
    check_program_shape(canonical[0])
    check_denied(canonical)
    program = check_program(paths, canonical[0], uid, selftest)
    entry = select_command(paths, bot_id, program, canonical)

    authorised(paths, body, request_id, body["expires_at"])

    return run_program(
        paths, list(canonical), uid, selftest, request_id, entry_timeout(entry),
    )


def do_pkg_simulate(paths, uid, selftest, body):
    bot_id = read_bot_id(body)
    packages = read_packages(body)
    require_packages(paths, bot_id)
    check_program(paths, APT, uid, selftest)
    check_simulate_rate(paths)
    plan = apt_simulate(paths, uid, selftest, packages)
    if plan["remove"] or plan["downgrade"]:
        # Removals and downgrades are never allowed, whatever the policy says.
        raise Refusal(DENIED)
    return {"ok": True, "plan": plan, "plan_hash": plan_hash(plan)}


def do_pkg_install(paths, uid, selftest, body):
    request_id = read_request_id(body)
    bot_id = read_bot_id(body)
    packages = read_packages(body)
    expected = body.get("plan_hash")
    if not isinstance(expected, str) or PLAN_HASH.match(expected) is None:
        raise Refusal(BAD_REQUEST)
    read_expires_at(body)

    require_packages(paths, bot_id)
    check_program(paths, APT, uid, selftest)
    authorised(paths, body, request_id, body["expires_at"])

    # The list can move between the card and the run (a mirror sync, or the bot's own
    # earlier pkg-refresh), so the plan is re-derived and must hash to what was shown.
    plan = apt_simulate(paths, uid, selftest, packages)
    if plan["remove"] or plan["downgrade"]:
        raise Refusal(DENIED)
    if plan_hash(plan) != expected:
        raise Refusal(PLAN_CHANGED)

    pinned = pinned_arguments(plan)
    argv = [APT, "install", "-y", "--no-remove", "-o", "Dpkg::Options::=--force-confold"] + pinned
    result = run_program(
        paths, argv, uid, selftest, request_id, PKG_INSTALL_TIMEOUT_S, extra_env=NONINTERACTIVE,
    )
    # A plain command answers with its own exit code, which is the owner's to read. An
    # INSTALL is the one run whose non-zero exit is never `ok`: apt refused the very
    # plan the card showed, so the owner is told which (`plan_changed`) or, for
    # anything else, `failed` beside the capped output that says why.
    if result["exit"] != 0:
        if install_refused_as_plan_change(result):
            raise Refusal(PLAN_CHANGED)
        raise Refusal(FAILED, {
            "exit": result["exit"],
            "stdout": result["stdout"],
            "stderr": result["stderr"],
            "truncated": result["truncated"],
        })
    return result


def do_pkg_refresh(paths, uid, selftest, body):
    request_id = read_request_id(body)
    bot_id = read_bot_id(body)
    read_expires_at(body)

    require_packages(paths, bot_id)
    check_program(paths, APT, uid, selftest)
    authorised(paths, body, request_id, body["expires_at"])

    return run_program(
        paths, [APT, "update"], uid, selftest, request_id, PKG_REFRESH_TIMEOUT_S,
        extra_env=NONINTERACTIVE,
    )


# ---------------------------------------------------------------------- dispatcher
def checks_code(verb, body):
    """Whether this request will compare an admin code (kill off included)."""
    if verb in RUN_VERBS:
        return True
    return verb == "kill" and body.get("on") is False


def dispatch(paths, uid, selftest, raw):
    """The whole check order, in one place. Raises Refusal for anything refused."""
    if not isinstance(raw, (bytes, bytearray)):
        raise Refusal(BAD_REQUEST)
    if len(raw) > MAX_REQUEST:
        # Nothing this helper accepts is anywhere near 64 KiB, so a longer line is
        # refused before a parser ever looks at it.
        raise Refusal(TOO_LONG)
    try:
        request = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        # A document nested deeply enough to exhaust the parser is not a request.
        raise Refusal(BAD_REQUEST)
    if not isinstance(request, dict):
        raise Refusal(BAD_REQUEST)
    version = request.get("v")
    if isinstance(version, bool) or version != 1:
        raise Refusal(BAD_REQUEST)
    verb = request.get("verb")
    if not isinstance(verb, str):
        raise Refusal(BAD_REQUEST)
    body = request.get("req", {})
    if not isinstance(body, dict):
        raise Refusal(BAD_REQUEST)

    # The lockout is judged before the kill switch a run verb would otherwise hit
    # first: while it is in force every check that compares a code answers `locked`,
    # whether or not the kill flag those failures set is also there. Turning the kill
    # switch ON asks for no code, so it still works during a lockout.
    if checks_code(verb, body) and lockout_active(paths):
        raise Refusal(LOCKED)

    # Kill switch next: it outranks every other check a run verb would make.
    killed = os.path.lexists(paths.kill)
    if verb in RUN_VERBS and killed:
        raise Refusal(KILLED)

    if verb == "status":
        return {"ok": True, "killed": killed}
    if verb == "policy-get":
        return {"ok": True, "policy": load_policy(paths)}
    if verb == "kill":
        return do_kill(paths, body)
    if verb == "run-approved":
        return do_run_approved(paths, uid, selftest, body)
    if verb == "pkg-simulate":
        return do_pkg_simulate(paths, uid, selftest, body)
    if verb == "pkg-install":
        return do_pkg_install(paths, uid, selftest, body)
    if verb == "pkg-refresh":
        return do_pkg_refresh(paths, uid, selftest, body)
    raise Refusal(BAD_REQUEST)


# --------------------------------------------------------- the accepted connection
def peer_credential_uid(fd):
    """The uid of the process at the other end of an accepted unix connection.

    The kernel answers ``SO_PEERCRED`` for the connected socket, so a caller can
    never name its own uid. A file descriptor that is not a connected unix socket
    (a regular file, a closed fd, a terminal) has no peer credential at all, and
    ``None`` means refused.
    """
    try:
        connection = socket.socket(fileno=fd)
    except OSError:
        return None
    try:
        raw = connection.getsockopt(socket.SOL_SOCKET, SO_PEERCRED, PEER_CRED_SIZE)
    except OSError:
        return None
    finally:
        connection.detach()
    if len(raw) < PEER_CRED_SIZE:
        return None
    try:
        _pid, uid, _gid = struct.unpack("iII", raw[:PEER_CRED_SIZE])
    except struct.error:
        return None
    if uid > 0xFFFFFFFE:
        return None
    return uid


def read_connection_line(fd, timeout_s=REQUEST_READ_TIMEOUT_S):
    """One request line from the accepted connection.

    A peer that never sends, sends half a line or stalls is not something to
    explain over the connection: it yields an empty line, which the dispatcher
    refuses as bad_request exactly like an unparseable one.
    """
    data = bytearray()
    deadline = time.monotonic() + timeout_s
    while len(data) < MAX_LINE:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            ready, _w, _x = select.select([fd], [], [], remaining)
        except (OSError, ValueError):
            break
        if not ready:
            break
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        data.extend(chunk)
        if b"\n" in chunk:
            break
    return bytes(data).split(b"\n", 1)[0]


# -------------------------------------------------------------------------- plumbing
def parse_args(argv):
    selftest_root = None
    stdio = False
    accept = False
    reset_lockout_mode = False
    peer_uid = None
    index = 0
    while index < len(argv):
        argument = argv[index]
        if argument == "--stdio":
            stdio = True
        elif argument == "--accept":
            accept = True
        elif argument == "--reset-lockout":
            reset_lockout_mode = True
        elif argument == "--peer-uid":
            index += 1
            if index >= len(argv) or PEER_UID_ARG.match(argv[index]) is None:
                return None
            peer_uid = int(argv[index])
        elif argument == "--selftest-root":
            index += 1
            if index >= len(argv):
                return None
            selftest_root = argv[index]
        else:
            return None
        index += 1
    return {
        "selftest_root": selftest_root,
        "stdio": stdio,
        "accept": accept,
        "reset_lockout": reset_lockout_mode,
        "peer_uid": peer_uid,
    }


def exec_fd_child(argv):
    """--exec-fd-child: the systemd unit's ExecStart. Re-check, then exec."""
    if not argv or os.geteuid() != 0:
        return 2
    env = dict(BASE_ENV)
    if os.environ.get("DEBIAN_FRONTEND") == "noninteractive":
        env["DEBIAN_FRONTEND"] = "noninteractive"
    try:
        _exec_verified(Paths(ROOT), list(argv), env, 0)
    except Refusal as refusal:
        journal(refusal.code)
    except OSError:
        journal(FAILED)
    return 126


def answer(paths, uid, selftest, raw):
    """One request in, one response line out: the only output shape there is."""
    try:
        result = dispatch(paths, uid, selftest, raw)
    except Refusal as refusal:
        journal(refusal.code)
        response = {"ok": False, "code": refusal.code}
        # A refusal's detail is only ever the capped output of the run that refused:
        # these four keys, never a word of the refusal itself.
        for key in DETAIL_KEYS:
            if key in refusal.detail:
                response[key] = refusal.detail[key]
        respond(response)
        return 0
    respond(result)
    return 0


def main(argv):
    global _CLOCK

    try:
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    except (AttributeError, ValueError):
        pass

    if argv[:1] == ["--exec-fd-child"]:
        return exec_fd_child(argv[1:])

    parsed = parse_args(argv)
    if parsed is None:
        return 2
    accept = parsed["accept"]
    reset = parsed["reset_lockout"]
    # The repair mode is DIRECT only: never a socket verb, never the test pipe, and
    # never alongside a peer credential.
    if reset and (accept or parsed["stdio"] or parsed["peer_uid"] is not None):
        return 2
    # Exactly one mode, and --peer-uid only ever travels with --accept. (The repair
    # mode is none of these: it was already refused above if it came with either.)
    if accept == parsed["stdio"] and not reset:
        return 2
    if accept and parsed["peer_uid"] is None:
        return 2
    if parsed["peer_uid"] is not None and not accept:
        return 2

    selftest_root = parsed["selftest_root"]
    if selftest_root is not None:
        # The test mode must never exist in a root run.
        if effective_euid() == 0:
            return 2
        if not selftest_root or not os.path.isdir(selftest_root) or os.path.islink(selftest_root):
            return 2
        # The pinned clock travels with the pinned test mode and nothing else, and it
        # is refused for a root euid for the same reason the test mode is.
        clock = os.environ.get("CROW_ADMIN_TEST_NOW")
        if clock is not None:
            if effective_euid() == 0 or not clock.isdigit():
                return 2
            _CLOCK = int(clock)
        paths = Paths(os.path.realpath(selftest_root))
        uid = os.geteuid()
        selftest = True
    else:
        if os.environ.get("CROW_ADMIN_TEST_NOW") is not None:
            # A live helper always reads the real clock.
            return 2
        paths = Paths(ROOT)
        # The program chain trusts only files owned by the uid this helper runs as:
        # root for an installed helper (the unit's User=root), the caller's own uid
        # for a hand-started one, which then allows nothing — the root-owned policy
        # is not "ours" to read.
        uid = os.geteuid()
        selftest = False

    if reset:
        # A live reset is a root repair; the pinned test mode skips that check exactly
        # as it skips it for every other selftest run, and is itself refused for root.
        if selftest_root is None and effective_euid() != 0:
            return 2
        return reset_lockout(paths)

    if accept:
        # The door, before a single byte of the request is read.
        if peer_credential_uid(CONNECTION_FD) != parsed["peer_uid"]:
            journal(PEER_REFUSED)
            return PEER_REFUSED_EXIT
        return answer(paths, uid, selftest, read_connection_line(CONNECTION_FD))

    return answer(paths, uid, selftest, sys.stdin.buffer.readline(MAX_LINE))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))