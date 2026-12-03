# The jailed runner

One fixed interpreter, one fixed operation, one bubblewrap jail. A caller names a
**profile** and an **operation** and passes the script as content; it never passes a
command line, an interpreter, an extra bind or an environment variable.

| Profile | Interpreter | Operations |
|---|---|---|
| `blender` | Blender (`-b --factory-startup`, Python auto-run off) | `build`, `check`, `still`, `scene_info` |
| `cad-python` | a uv venv's python (build123d) | `schema`, `build` |

What the jail gives a run: read-only `/usr`, the interpreter's own folders, the
run dir's `script.py` and a COPY of any input `.blend`; exactly one writable host
path, `<runDir>/out/`; a sized tmpfs `/tmp` and an empty tmpfs `$HOME`; a fresh
`/dev` with **no `/dev/dri`**; no network; no capabilities; its own namespaces; a
seccomp filter that denies keyrings, io_uring, ptrace, bpf, perf_event_open,
userfaultfd, kexec, the mount API, unshare, setns and pivot_root; and an
environment holding only `HOME`, `TMPDIR`, `LANG` and `PATH`. Once every bind and
tmpfs is in place the jail's root is remounted **read-only**, so those three are
the only writable places inside it. The whole command runs inside a
`systemd-run --user --scope` (memory, task, CPU set, CPU quota, stop timeout and
wall caps) behind `nice -n 15` and `ionice -c3`, and, where the host has
`prlimit`, under `RLIMIT_FSIZE`; the wall cap takes the whole process tree with
it. The scope is the runner's own to clean up: it is not `--collect`ed, so the
runner can read the scope's `memory.events` once more after the process ends
(that is where a kernel OOM kill is recorded) before it stops the unit. The
cgroup folder can vanish with the scope's last process even so, so the runner
also asks systemd for the unit's own `Result` at that moment (before
`reset-failed`): either source saying OOM makes the run an `oom`. A bare SIGKILL
is **not** an OOM: the jail's own `kill -9` looks exactly the same.

GPU rendering is **not** enabled: `device: "gpu"` (or any device but `cpu`) is
refused, and no code path binds `/dev/dri` or mentions a GPU flag.

## The operator config

The interpreter and every bind path that does not come from the caller live in one
file, read **without a TOCTOU**: opened `O_NOFOLLOW|O_NONBLOCK` (so a FIFO where
the config should be is refused instead of blocking the runner), every check made
on that fd with `fstat` (a regular file, this user's, owner-only `0600`,
size-capped), and the text read from the same fd. A link where the config should
be is refused outright, never followed.

    $CROW_JAILED_RUNNER_CONFIG      (if set)
    ~/.config/crow/jailed-runner.json

```json
{
  "runBase": "/home/operator/.local/state/crow-jailed-runner/runs",
  "blender": {
    "binary": "/opt/blender/blender",
    "installDir": "/opt/blender",
    "cpuset": [8, 9, 10, 11]
  },
  "cad": {
    "root": "/srv/cad",
    "venvDir": "/srv/cad/.venv",
    "python": "/srv/cad/.venv/bin/python",
    "readOnlyPaths": ["/srv/cad/helpers", "/srv/cad/measurements.json"],
    "helperModule": "crow_cad",
    "cpuset": [8, 9, 10, 11]
  }
}
```

- `runBase` is where runs are made: an absolute path that must already exist, be a
  real folder (never a link), **resolve to the path it spells** (`realpath(base)`
  equal to `base`), belong to this user and have mode `0700`. An existing folder
  is never chmodded: a base whose mode is not `0700` is a refusal, so the
  operator (not the runner) decides who may enter the run base.
- With no `runBase` the default is
  `<home>/.local/state/crow-jailed-runner/runs`, where `<home>` is the operating
  system's home for this user (`os.userInfo().homedir`). It is **never** `$HOME`
  and **never** `$XDG_STATE_HOME`: a caller, a shell or a service manager can set
  either one, and where a run's output lands is not the caller's to move. The
  default is created one level at a time (a non-recursive `mkdir` per missing
  component, each new folder finished at `0700`), every existing component must
  be a real folder, and a link anywhere in that path is refused rather than
  followed, so nothing is ever created through one.
- Either way it may not be the home directory, inside a system folder, or under
  `/tmp` or the jail's own `$HOME` (the jail mounts a writable tmpfs over both).
- `blender.binary` defaults to `/opt/blender/blender` (the one default path in
  code) and `blender.installDir` to that binary's folder. Without a config,
  Blender runs from the default path **only if that binary exists**. The install
  folder must **resolve under `/opt` or `/usr/local`**: a config cannot point the
  jail at a folder in the home, in a project or anywhere else.
- `blender.cpuset` / `cad.cpuset` is the **default CPU set** for that profile
  (see Limits below). Without it, Blender's default stays CPUs 0-7 and
  `cad-python` has none. A `cad-python` section is read too, for the cpuset only,
  in case the operator spells the section the profile's way; the interpreter
  paths themselves stay under `cad`.
- `cad` has **no** defaults: without the section, `cad-python` is refused as "not
  configured on this machine". `cad.root` is required: it must be a real folder,
  not the home directory, and with no hidden path component (`.ssh`, `.config`,
  `.cache`). The venv, the python and every `readOnlyPaths` entry must **resolve
  under it**, so a config can never bind a home folder into a jail.
  `readOnlyPaths` go on the driver's `sys.path` (the project's helper package,
  `measurements.json`), and `helperModule` is the module whose
  `export_part(module, out_dir)` a build calls.
- Every path in this file is mounted read-only, at the path it already has, and is
  refused when it is relative, contains `..`, is the filesystem root, is inside a
  system folder (`/etc`, `/root`, `/proc`, `/sys`, `/dev`, `/boot`, `/run`,
  `/var/lib`), is the home directory, or is a hidden folder of the home. A link is
  resolved first and the resolved path is what gets checked and mounted.
- The interpreter itself is resolved too, and it must resolve **inside** the
  folder the jail mounts (`blender.installDir`, or the CAD venv and its
  read-only inputs). The resolved path is what is mounted and run, so the usual
  install shape, a stable name over a versioned folder
  (`/opt/blender -> /opt/blender-4.2.0`), works; an interpreter that resolves
  outside those folders is refused, because it would not exist inside the jail.

## The CLI

    node scripts/jailed-runner/cli.mjs <profile> <op> --run-id ID --script-file F \
      [--input-blend B] [--args JSON] [--limits JSON] [--device cpu|gpu] [--caller NAME]

```sh
node scripts/jailed-runner/cli.mjs blender still --run-id my-still --script-file ./scene.py \
  --args '{"width": 320, "height": 240, "engine": "BLENDER_WORKBENCH", "samples": 8}'
```

It prints `result.json` and exits `0` for `ok`, `2` for `refused`, `1` otherwise
(`failed`, `timeout`, `oom`, or a usage error). Before each run it clears the
runner's own leftovers: `sweepStaleUnits()` runs `systemctl --user reset-failed
'crow-jailed-*'` and nothing else, so a failed unit's record is cleared and every
unit that is `active`, `activating`, `reloading` or `deactivating` (a run in
flight) is left alone. The sweep never stops a unit: on systemd 255 an active
`--scope` reports an empty `MainPID`, and a sweep that stopped whatever had no
living pid stopped every other run in flight.

The same core is a plain Node API: `runJailed({ profile, op, runId, scriptText,
inputBlend, args, limits, device, caller })` resolves to the result object and
throws only on a programming error. Every refusal is a result.

## The run directory

The CORE makes it, under one fixed run base:

    <runBase>/<runId>/script.py      the caller's script (plus the fixed prelude/epilogue)
    <runBase>/<runId>/driver.py      the fixed CAD driver (cad-python only)
    <runBase>/<runId>/input.blend    the COPY of an earlier run's .blend (if any)
    <runBase>/<runId>/log.txt        capped, control characters stripped
    <runBase>/<runId>/result.json    status, exitCode, wallMs, files, notes, logTail, findings, runId, runBase, runDir
    <runBase>/<runId>/out/           the ONLY writable path inside the jail
    <runBase>/<runId>/.live          while the run is going: its pid (removed when it ends)

A caller names a **run id** (`a-z`, `0-9` and `-`, up to 64 characters) or lets
the core generate one; the core does a non-recursive `mkdir` of that new direct
child, resolves it, `lstat`s it as a real folder, makes `out/` the same way, and
reports the resolved path back as `runDir`. An existing path is **never** reused
(`runIdExists`), and a free run-directory path is not accepted at all
(`runDirNotAccepted`): that is what keeps an earlier run's code from planting
`out/out -> ~/.ssh` or `out/log.txt -> ~/.ssh/authorized_keys` where the next
run's folder or output will be. Every file the host writes (`script.py`,
`driver.py`, `input.blend`, `log.txt`, `result.json`, `.live`) is created
`O_CREAT|O_EXCL|O_NOFOLLOW` at `0600`, so a link at any of those names is an
error, never a write through it.

An input `.blend` must be a path **under the run base**: spell it as
`<earlier-run-id>/out/<name>.blend` (or absolutely, under the base). The runner
then **descends by directory fds**: the run base is opened
`O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, each next component is opened as
`/proc/self/fd/<dirfd>/<name>` with `O_NOFOLLOW`, each parent fd is closed on the
way down, and the final file is opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`,
`fstat`ed as a regular file under `INPUT_BLEND_MAX_BYTES` (2 GiB) and copied from
that fd. No path is re-resolved, a link in any component is refused, a FIFO at
the input path is refused instead of hanging the open, and its **bytes are
copied** into the new run dir as `input.blend`; only the copy is bound and
opened.

A run is LIVE while it runs: the core writes `<runDir>/.live` (holding its pid,
created `wx`, removed when the run ends). An input that belongs to a run whose
`.live` names a living process is refused, so a later run never copies a file out
from under a run that is still writing it.

`status` is one of `ok`, `failed`, `refused`, `timeout`, `oom`. `out/` is capped
(200 files, 512 MB, 20 levels deep) and may hold **regular files and folders
only**: a symlink, a FIFO, a socket or a device is deleted and named in
`findings` (rules `out-symlink`, `out-special`, `out-depth`), the deep entries
are removed, and `cap` names the cap that was hit (`files`, `bytes`, `depth`,
`perFile`, `symlink`, `special`). A file whose size is exactly the per-file
`RLIMIT_FSIZE` cap fails the run as `perFile` ("a file reached the per-file size
cap"): a file cut off at the cap and a file that ended there cannot be told
apart, so the output is never reported as complete. Files in `out/` are only
ever read through an fd opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` and `fstat`ed as
regular, so a planted FIFO cannot hang the runner. On `refused`, `findings` holds
one entry per flagged rule (`{rule, line, excerpt}`).

`notes` is a list of plain sentences about the run's own caps (today: the host
has no `prlimit`, so no per-file `RLIMIT_FSIZE` was set). `cpuMax` is the scope's
own `cpu.max` reading and `cpuQuotaPerSecUSec` the quota systemd reported; both
are `null` when nothing could be read.

The total bytes and the file count of `out/` are counted **after** the run only:
see "Disk total" under Limits for what that means while a run is writing.

## The scanner

Before anything starts, the script is scanned: process and FFI escapes, network,
code loading, Blender's own escapes (user preferences, add-on registration, app
handlers) and paths outside the run. A flagged script does not run: the result is
`refused` with the findings, `result.json` carries them, and one line is appended
to

    $XDG_STATE_HOME/jailed-runner/refusals.jsonl     (default ~/.local/state/)

(0700 folder, 0600 file: time, caller, profile, op, findings, the script's
sha256, never the script). The scanner is **not** the boundary; the jail is. A
script that hides a call from the scanner still runs inside the same jail.

## Limits

A caller may lower a limit, never raise it past the ceiling.

| | Default | Ceiling |
|---|---|---|
| `memoryMaxMb` | 16384 | 16384 |
| `wallMs` | `still` 300000, `build`/`check` 600000, `scene_info` 60000 | 600000 |
| `cpuset` | the operator config's `cpuset` (Blender: CPUs 0-7 when it names none) | a **subset** of that default, at most 8 CPUs, each 0-31 |

The default CPU set comes from the operator config, because the box's other work
ows those CPUs: set `"blender": { "cpuset": [8, 9, 10, 11] }` (and/or
`"cad": { "cpuset": [...] }`) and that is what a run gets when it asks for no
cpuset. A caller may then narrow it (`[9, 10]`), and a CPU outside the configured
set is refused: a run never picks a CPU the operator did not offer. The
configured value is held to the same ceilings (at most 8 distinct CPUs, each
0-31), and an unusable one is a refusal rather than a silent fallback.

The scope asks for the pin (`AllowedCPUs`) **and** carries a quota,
`CPUQuota=<100% x the number of CPUs in the set>`. That matters because
`AllowedCPUs` is a no-op on a host whose user manager has no cpuset controller:
the pinning needs `Delegate=cpuset` on the user manager, which is an operator
choice, while the quota always applies. `cpu.max` in the scope's own cgroup (read
from the host side; `/sys` is not mounted in the jail) is reported as `cpuMax`,
with the unit's `CPUQuotaPerSecUSec` as the fallback.

`still` also takes `frame`, `width` (default 1280), `height` (720), `samples` (32),
`camera` and `engine` (`CYCLES` or `BLENDER_WORKBENCH`): one frame, at most
1920x1080, at most 512 samples. A frame range, an animation setting or a video
output is refused.

`cad-python` has no measured defaults yet, so a caller must pass all three
limits; when the operator config sets `cad.cpuset`, the cpuset it passes must be
a subset of that.

Admission follows the box's own rule: at most 5 jailed runs, one start at a time,
and at least 30 GB of free memory (`MemAvailable`). Over the line the result is
`refused` with a "busy, try again later" message, never a run.

**Disk total: a documented limit, not a cap.** The total bytes and the file count
of `out/` are only checked **after** the run has ended. During the run the only
bounds are the wall cap (`wallMs`) and the per-file `RLIMIT_FSIZE` (512 MB), so a
run that writes many files can **fill the disk**, or **exhaust its inodes** with
many small files, before anything counts them: 512 MB per file times as many
files as the wall cap allows. Writes into the jail's own sized `/tmp` and `$HOME`
are tmpfs, so they count against the run's **memory** cap, not the disk. Treat this runner as
one that only the owner's own claymation pipeline drives. The planned fix, which
must land **before any caller other than the owner's own claymation pipeline uses
the runner**, is a sized tmpfs mounted over `out/` and copied back under the caps
after the run, so the disk bound is enforced while the run writes rather than
after it ends.

**The config path comes from the caller's environment.** `CROW_JAILED_RUNNER_CONFIG`,
when set, chooses which config file is read, and so which `runBase` is used. The file
itself must still be an owner-only, non-link `0600` regular file, so this is an
operator-level choice. A caller that wires the runner in should pin the config path
rather than pass its own environment through.

## Seccomp

There is **one** tier and it has the filter. The runner reuses the contain tier's
program (`scripts/pi-bots/pi_seccomp.mjs`) and hands it to bubblewrap as
`--seccomp <fd>` from an extra stdio fd, exactly as the contain tier does. Inside
the jail, `keyctl`, `add_key`, `request_key`, `io_uring_*`, `bpf`,
`perf_event_open`, `ptrace`, `userfaultfd`, `kexec_*`, the mount API, `unshare`,
`setns` and `pivot_root` all answer `EPERM`. An architecture with no filter table
is a refusal: there is no unfiltered tier to fall back to.

## The live containment suite

The containment tests really start bubblewrap and Blender, so they are skipped by
default. Run them outside any jail of their own:

    CROW_JAILED_RUNNER_LIVE=1 \
    CROW_JAILED_RUNNER_LIVE_SECRET=/path/to/a/file/outside \
    node --test tests/jailed-runner-live.test.js

They skip when `bwrap` or the Blender binary is missing (set
`CROW_JAILED_RUNNER_BLENDER` for an install somewhere else), and the 30 GB
free-memory floor above applies to them too. Besides the containment cases, the
suite proves the seccomp filter's answers (`keyctl`, `io_uring_setup` and `ptrace`
come back `EPERM`), that the scope's CPU quota really reached the run, and that
an earlier run's `.blend` is copied into the next run and opened from the copy.
The suite needs a logged-in user
session for `systemd-run --user`, so it passes the real `XDG_RUNTIME_DIR` and
`DBUS_SESSION_BUS_ADDRESS` through. `CROW_JAILED_RUNNER_LIVE_CPUS` (for example
`28,29`, default `0,1`) is the CPU set the suite's config offers and its cases
narrow to; it must be inside the ceilings above.

The suite's scratch trees go in `$HOME/.cache/jailed-runner-live` (each case is a
`mkdtemp` under it, removed afterwards), or wherever
`CROW_JAILED_RUNNER_LIVE_ROOT` points. It is never `os.tmpdir()`: the jail mounts
its own tmpfs over `/tmp`, so the core refuses a run dir there.