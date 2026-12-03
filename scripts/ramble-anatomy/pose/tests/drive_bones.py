# SPDX-License-Identifier: GPL-3.0-or-later
"""Drive bpy_pose.py's bone matrices from the JS tests: one JSON report out.

Run as ``python3 -I drive_bones.py``; it takes no arguments. The modules beside
this folder are on the path, so nothing outside pose/ has to import them: a test
only spawns this file and reads the JSON it prints.

One synthetic arm, two bones. Each target joint is 10 percent further from the
joint below it than the rest landmark is, so the scaling pose has to stretch both
bones by 1.1 and the rigid pose has to leave them alone while its tail falls
short by exactly that difference. The first bone is also turned 30 degrees, so
the hinge angle is not zero.
"""

import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bpy_pose  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)

landmarks = {
    "points": {
        "shoulder": [0.0, 0.0, 1000.0],
        "elbow": [0.0, 0.0, 800.0],
        "wrist": [0.0, 0.0, 650.0],
    },
}
rig = {
    "bones": [
        {"name": "upperArm.R", "side": "R", "figFrom": "shoulder", "figTo": "elbow",
         "lmFrom": "shoulder", "lmTo": "elbow", "radiusMm": 40.0},
        {"name": "forearm.R", "side": "R", "figFrom": "elbow", "figTo": "wrist",
         "lmFrom": "elbow", "lmTo": "wrist", "radiusMm": 35.0},
    ],
}
# The far joint sits 220 mm along a direction 30 degrees off the rest one; the
# wrist sits 165 mm straight below the elbow.
pose = {
    "joints": {
        "shoulder": {"x": 0.0, "z": 1000.0},
        "elbow": {"x": 220.0 * math.sin(math.radians(30.0)),
                  "z": 1000.0 - 220.0 * math.cos(math.radians(30.0))},
        "wrist": {"x": 220.0 * math.sin(math.radians(30.0)),
                  "z": 1000.0 - 220.0 * math.cos(math.radians(30.0)) - 165.0},
    },
}


def span(start, end):
    return math.hypot(end[0] - start[0], end[2] - start[2])


report = {}
for label, rigid_lengths in (("default", False), ("rigid", True)):
    bones, _matrices = bpy_pose.bone_matrices(rig, landmarks, pose, rigid_lengths=rigid_lengths)
    rows = []
    for spec, bone in zip(rig["bones"], bones):
        head = landmarks["points"][spec["lmFrom"]]
        tail = landmarks["points"][spec["lmTo"]]
        from_joint = pose["joints"][spec["figFrom"]]
        to_joint = pose["joints"][spec["figTo"]]
        target_head = [from_joint["x"], head[1], from_joint["z"]]
        target_tail = [to_joint["x"], tail[1], to_joint["z"]]
        rows.append({
            "name": bone["name"],
            "scale": bone["scale"],
            "scaleClamped": bone["scaleClamped"],
            "thetaDeg": bone["thetaDeg"],
            "tailErrorMm": bone["tailErrorMm"],
            "lengthDifferenceMm": span(target_head, target_tail) - span(head, tail),
        })
    report[label] = rows

print(json.dumps(report))