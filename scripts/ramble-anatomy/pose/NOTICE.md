# SPDX-License-Identifier: GPL-3.0-or-later

This folder is GPL-3.0-or-later as a unit. Its main script is `bpy_pose.py`, and
it runs inside Blender (`bpy`), which makes that script GPL; the helper modules
are GPL as well so the main script may import them. Not every file here drives
bpy — the licence of the folder follows the one script that does.

Every GPL file in this folder, each starting with
`# SPDX-License-Identifier: GPL-3.0-or-later`:

- `bpy_pose.py` — the main script, run inside Blender.
- `bp3d.py`, `landmarks.py`, `attach.py`, `spine.py` — helper modules it imports
  (`bpy_pose.py` imports all four; `landmarks.py` imports `bp3d.py`).
- `tests/drive_attach.py`, `tests/drive_binding.py`, `tests/drive_spinebind.py`,
  `tests/drive_attachbind.py`, `tests/drive_spine.py`, `tests/drive_bones.py` —
  the drivers the Node tests spawn.

Code outside this folder never imports or copies anything from it. It runs these
scripts only as a separate process, passing data by files or argv: the Node half
spawns `python3` or Blender with the script path and its arguments, and reads the
JSON or OBJ files that process writes.

Everything else under `scripts/ramble-anatomy` (the Node half of the pipeline) is
MIT, and no other file there carries a GPL SPDX line.

The BodyParts3D source models are not in this repository: every entry point takes
a cache directory on the command line. Attribution wording for those models is
decided elsewhere, outside this directory.