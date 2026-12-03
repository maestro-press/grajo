# SPDX-License-Identifier: GPL-3.0-or-later
"""Drive the bending spine from the JS tests: one scenario, one JSON report.

Run as ``python3 -I drive_spinebind.py <rig.json> <binding.json> <scenario>``;
the scenario names are the branches below. The modules beside this folder are on
the path, so nothing outside pose/ has to import them: a test only spawns this
file and reads the JSON it prints.
"""

import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)
import bpy_pose  # noqa: E402
import spine  # noqa: E402

rig_path, binding_path, scenario = sys.argv[1:4]

VERTEBRAE = list(spine.VERTEBRAE_UP)


def box(x0, x1, y0, y1, z0, z1):
    corners = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
               [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]
    faces = [[0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6],
             [0, 4, 5], [0, 5, 1], [1, 5, 6], [1, 6, 2],
             [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0]]
    return np.asarray(corners, dtype=float), np.asarray(faces, dtype=np.int64)


def turned(vector, degrees):
    """A side-view (forward, up) vector turned by the pose's own sign convention."""
    angle = math.radians(degrees)
    cos, sin = math.cos(angle), math.sin(angle)
    return (vector[0] * cos - vector[1] * sin, vector[0] * sin + vector[1] * cos)


def add(point, vector):
    return (point[0] + vector[0], point[1] + vector[1])


POINTS = {
    "hipMid": [0.0, 0.0, 800.0], "waistMid": [0.0, 0.0, 950.0], "shoulderMid": [0.0, 0.0, 1250.0],
    "headCentre": [20.0, 0.0, 1520.0], "crown": [30.0, 0.0, 1650.0], "chin": [60.0, 0.0, 1450.0],
    "shoulderR": [0.0, -10.0, 1250.0], "elbowR": [10.0, -10.0, 1000.0],
    "wristR": [20.0, -10.0, 780.0], "handR": [25.0, -10.0, 700.0],
    "shoulderL": [0.0, 60.0, 1250.0], "elbowL": [10.0, 60.0, 1000.0],
    "wristL": [20.0, 60.0, 780.0], "handL": [25.0, 60.0, 700.0],
    "hipR": [0.0, 60.0, 800.0], "kneeR": [0.0, 60.0, 450.0], "ankleR": [0.0, 60.0, 100.0],
    "toeR": [100.0, 60.0, 40.0],
    "hipL": [0.0, -70.0, 800.0], "kneeL": [0.0, -70.0, 450.0], "ankleL": [0.0, -70.0, 100.0],
    "toeL": [100.0, -70.0, 40.0],
}

SPECS = [
    ("pelvis", "C", "hipMid", "waistMid", "hip", "mid", 150),
    ("torso", "C", "waistMid", "shoulderMid", "mid", "shoulder", 150),
    ("neck", "C", "shoulderMid", "chin", "shoulder", "chin", 55),
    ("head", "C", "headCentre", "crown", "head", "crown", 95),
    ("upperArm.R", "R", "shoulderR", "elbowR", "shoulder", "elbowL", 45),
    ("forearm.R", "R", "elbowR", "wristR", "elbowL", "wristL", 35),
    ("hand.R", "R", "wristR", "handR", "wristL", "handL", 30),
    ("thigh.R", "R", "hipR", "kneeR", "hip", "kneeL", 85),
    ("shank.R", "R", "kneeR", "ankleR", "kneeL", "ankleL", 55),
    ("foot.R", "R", "ankleR", "toeR", "ankleL", "toeL", 60),
    ("upperArm.L", "L", "shoulderL", "elbowL", "shoulder", "elbowR", 45),
    ("forearm.L", "L", "elbowL", "wristL", "elbowR", "wristR", 35),
    ("hand.L", "L", "wristL", "handL", "wristR", "handR", 30),
    ("thigh.L", "L", "hipL", "kneeL", "hip", "kneeR", 85),
    ("shank.L", "L", "kneeL", "ankleL", "kneeR", "ankleR", 55),
    ("foot.L", "L", "ankleL", "toeL", "ankleR", "toeR", 60),
]


def scene(trunk_deg, head_deg, pelvis_deg=0.0):
    """A figure with a trunk, a head and two arms, its joints turned as asked."""
    hip = (0.0, 800.0)
    mid = add(hip, turned((0.0, 150.0), pelvis_deg))
    shoulder = add(mid, turned((0.0, 300.0), trunk_deg))
    head = add(shoulder, turned((20.0, 270.0), trunk_deg))
    crown = add(head, turned((10.0, 130.0), head_deg))
    chin = add(head, turned((40.0, -70.0), head_deg))
    elbow = add(shoulder, (10.0, -250.0))
    wrist = add(elbow, (10.0, -220.0))
    hand = add(wrist, (5.0, -80.0))
    knee = add(hip, (0.0, -350.0))
    ankle = add(knee, (0.0, -350.0))
    toe = add(ankle, (100.0, -60.0))

    def joint(point):
        return {"x": float(point[0]), "z": float(point[1])}

    joints = {
        "hip": joint(hip), "mid": joint(mid), "shoulder": joint(shoulder),
        "head": joint(head), "crown": joint(crown), "chin": joint(chin),
        "elbowL": joint(elbow), "wristL": joint(wrist), "handL": joint(hand),
        "elbowR": joint(elbow), "wristR": joint(wrist), "handR": joint(hand),
        "kneeL": joint(knee), "ankleL": joint(ankle), "toeL": joint(toe),
        "kneeR": joint(knee), "ankleR": joint(ankle), "toeR": joint(toe),
    }
    rig = {"bones": [
        {"name": name, "side": side, "lmFrom": lm_from, "lmTo": lm_to,
         "figFrom": fig_from, "figTo": fig_to, "radiusMm": radius}
        for name, side, lm_from, lm_to, fig_from, fig_to, radius in SPECS
    ]}
    with open(rig_path, encoding="utf-8") as handle:
        rig["spine"] = json.load(handle)["spine"]
    return rig, {"points": POINTS}, {"joints": joints}


def spine_meshes():
    """A straight column of 24 boxes, a sacrum slab and an occipital plate 1 mm up."""
    table = {}
    for index, name in enumerate(VERTEBRAE):
        table["vertebra-" + name.lower()] = box(-15, 15, -15, 15, 790 + 30 * index, 810 + 30 * index)[0]
    table["sacrum"] = box(-15, 15, -15, 15, 755, 785)[0]
    # The condyle patch is measured to the atlas' own vertices, so the plate's
    # corners sit over the atlas' top face and 1 mm above it.
    table["occipital-bone"] = box(-15, 15, -15, 15, 1501, 1505)[0]
    return table


def pipeline(trunk_deg, head_deg, pelvis_deg=0.0):
    rig_document, landmarks, pose = scene(trunk_deg, head_deg, pelvis_deg)
    bones, matrices = bpy_pose.bone_matrices(rig_document, landmarks, pose)
    return bpy_pose.pose_spine_bones(rig_document, bones, matrices, landmarks, pose, spine_meshes())


def carried(matrix, points):
    points = np.asarray(points, dtype=float).reshape(-1, 3)
    return points @ np.asarray(matrix, dtype=float)[:3, :3].T + np.asarray(matrix, dtype=float)[:3, 3]


def report_of(bones, matrices):
    names = [bone["name"] for bone in bones]
    orientations = spine.chain_orientation(np.asarray(matrices))
    return names, orientations


scenario_report = {}

if scenario == "distribution":
    bones, matrices, spine_report = pipeline(-40.0, -30.0)
    names, orientations = report_of(bones, matrices)
    lookup = {name: index for index, name in enumerate(names)}
    per_vertebra = [math.degrees(float(orientations[lookup["vert-" + name]])) for name in VERTEBRAE]
    scenario_report = {
        "count": len(bones),
        "names": names,
        "spineNames": [name for name in names if name.startswith("vert-")],
        "perVertebraDeg": per_vertebra,
        "pelvisDeg": math.degrees(float(orientations[lookup["pelvis"]])),
        "t1Deg": math.degrees(float(orientations[lookup["vert-T1"]])),
        "torsoDeg": math.degrees(float(orientations[lookup["torso"]])),
        "neckDeg": math.degrees(float(orientations[lookup["neck"]])),
        "headDeg": math.degrees(float(orientations[lookup["head"]])),
        "trunkTotalDeg": spine_report["trunkTotalDeg"],
        "neckTotalDeg": spine_report["neckTotalDeg"],
        "fitResidualDeg": spine_report["fitResidualDeg"],
        "shoulderErrorMm": spine_report["shoulderErrorMm"],
        "jointDeg": spine_report["jointDeg"],
        "jointKeys": list(spine_report["jointDeg"]),
    }

elif scenario == "condyle":
    rest = spine_meshes()
    atlas_id = "vertebra-c1"
    rest_gap = float(np.linalg.norm(
        rest[atlas_id][:, None, :] - rest["occipital-bone"][None, :, :], axis=2).min())
    rows = []
    for trunk_deg, head_deg in [(0.0, 0.0), (-40.0, -30.0), (-70.0, -50.0), (25.0, 40.0), (-20.0, 0.0)]:
        bones, matrices, spine_report = pipeline(trunk_deg, head_deg)
        names, orientations = report_of(bones, matrices)
        lookup = {name: index for index, name in enumerate(names)}
        atlas = carried(matrices[lookup["vert-C1"]], rest[atlas_id])
        occipital = carried(matrices[lookup["head"]], rest["occipital-bone"])
        posed_gap = float(np.linalg.norm(atlas[:, None, :] - occipital[None, :, :], axis=2).min())
        gap_report = bpy_pose.spine_gap_report(
            rest, {atlas_id: atlas, "occipital-bone": occipital})
        rows.append({
            "trunkDeg": trunk_deg,
            "headDeg": head_deg,
            "trunkTotalDeg": spine_report["trunkTotalDeg"],
            "neckTotalDeg": spine_report["neckTotalDeg"],
            "headOrientationDeg": math.degrees(float(orientations[lookup["head"]])),
            "posedGapMm": posed_gap,
            "gapReport": gap_report,
        })
    missing = bpy_pose.spine_gap_report(rest, {"occipital-bone": rest["occipital-bone"]})
    scenario_report = {"restGapMm": rest_gap, "rows": rows, "unposed": missing}

elif scenario == "arms":
    bones, matrices, spine_report = pipeline(-40.0, -30.0)
    names, _orientations = report_of(bones, matrices)
    lookup = {name: index for index, name in enumerate(names)}
    rows = []
    for side in ("R", "L"):
        upper = "upperArm." + side
        bone = bones[lookup[upper]]
        posed_head = bpy_pose.carry(matrices[lookup[upper]], bone["head"])
        girdle = bpy_pose.carry(matrices[lookup["vert-T4"]], POINTS["shoulder" + side])
        lengths = []
        for base in ("upperArm", "forearm", "hand"):
            entry = bones[lookup[base + "." + side]]
            rest_length = float(np.linalg.norm(np.asarray(entry["tail"]) - np.asarray(entry["head"])))
            matrix = matrices[lookup[base + "." + side]]
            posed_length = float(np.linalg.norm(
                bpy_pose.carry(matrix, entry["tail"]) - bpy_pose.carry(matrix, entry["head"])))
            lengths.append(posed_length / rest_length)
        rows.append({
            "side": side,
            "posedHead": [float(value) for value in posed_head],
            "girdle": [float(value) for value in girdle],
            "offsetMm": spine_report["armOffsetMm"][side],
            "lengthRatios": lengths,
        })
    scenario_report = {"rows": rows, "armOffsetMm": spine_report["armOffsetMm"],
                       "headCentreErrorMm": spine_report["headCentreErrorMm"]}

elif scenario == "skin":
    bones, matrices, _spine_report = pipeline(-40.0, -30.0)
    names = [bone["name"] for bone in bones]
    lookup = {name: index for index, name in enumerate(names)}
    vertices = np.asarray([
        [0.0, 60.0, 600.0],      # beside the thigh
        [10.0, 0.0, 1110.0],     # the T6 vertebra's own skin
        [10.0, -10.0, 1180.0],   # beside the upper arm
        [0.0, 0.0, 800.0],       # on the pelvis
    ])
    labels = np.asarray([lookup["thigh.R"], lookup["vert-T6"], lookup["upperArm.R"], lookup["pelvis"]],
                        dtype=np.int64)
    weights = bpy_pose.skin_weights(vertices, bones, labels=labels)

    def row(index):
        return {names[column]: float(weights[index, column]) for column in range(len(names))
                if weights[index, column] > 0.0}

    # A rib and a vertebra are rigid: one bone by identity, weight exactly 1.0.
    table = bpy_pose.load_binding(binding_path)
    rib = {"side": "right", "vertices": np.asarray([[0.0, -40.0, 1150.0], [5.0, -40.0, 1160.0]])}
    vertebra = {"side": "mid", "vertices": np.asarray([[0.0, 0.0, 1400.0]])}
    rib_weights, rib_mode = bpy_pose.mesh_weights([rib], bones, table, "rib-1")
    vertebra_weights, vertebra_mode = bpy_pose.mesh_weights([vertebra], bones, table, "vertebra-c4")

    def rigid_of(weights, mode, bone):
        column = lookup[bone]
        rest = np.delete(weights, column, axis=1)
        return {"bone": bone, "mode": mode,
                "boundMin": float(weights[:, column].min()),
                "boundMax": float(weights[:, column].max()),
                "otherMax": float(rest.max()) if rest.size else 0.0}

    scenario_report = {
        "bones": names,
        "retiredMax": {name: float(weights[:, lookup[name]].max()) for name in ("torso", "neck")},
        "rowSums": [float(value) for value in weights.sum(axis=1)],
        "rows": [row(index) for index in range(len(vertices))],
        "ribRigid": rigid_of(rib_weights, rib_mode, "vert-T1"),
        "vertebraRigid": rigid_of(vertebra_weights, vertebra_mode, "vert-C4"),
        "armCandidates": bpy_pose.limb_candidates("hand.R", set(names)),
        "legCandidates": bpy_pose.limb_candidates("thigh.R", set(names)),
        "spineBones": [name for name in names if name.startswith("vert-")],
    }

elif scenario == "restpivots":
    pivots = bpy_pose.rest_spine(spine_meshes())
    raised = {}
    for label, drop in (("atlas", "vertebra-c1"), ("sacrum", "sacrum"), ("occipital", "occipital-bone")):
        table = spine_meshes()
        del table[drop]
        try:
            bpy_pose.rest_spine(table)
            raised[label] = {"raised": False, "message": ""}
        except ValueError as error:
            raised[label] = {"raised": True, "message": str(error)}
    scenario_report = {
        "pivots": [[float(value) for value in row] for row in pivots],
        "count": int(len(pivots)),
        "raised": raised,
    }

else:
    raise SystemExit("unknown scenario " + scenario)

print(json.dumps(scenario_report))