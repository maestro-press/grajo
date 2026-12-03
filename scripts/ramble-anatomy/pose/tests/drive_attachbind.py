# SPDX-License-Identifier: GPL-3.0-or-later
"""Drive the muscle anchors of bpy_pose.py from the JS tests: one scenario, one JSON report.

Run as ``python3 -I drive_attachbind.py <rig.json> <binding.json>
<vocab-spine.json> <scenario>``; the scenario names are the branches below. The
modules beside this folder are on the path, so nothing outside pose/ has to
import them: a test only spawns this file and reads the JSON it prints.
"""

import contextlib
import io
import json
import math
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)
import attach  # noqa: E402
import bpy_pose  # noqa: E402

rig_path, binding_path, spine_vocab_path, scenario = sys.argv[1:5]

Y_Z = (-1.0, 0.0, 1.0)


def plate(x, ys=Y_Z, zs=Y_Z):
    return np.asarray([[x, y, z] for y in ys for z in zs], dtype=float)


def bar(start=0.0, stop=200.0, step=1.0):
    stations = np.arange(start, stop + 0.5 * step, step)
    points = np.asarray([[x, y, z] for x in stations for y in Y_Z for z in Y_Z], dtype=float)
    return points, stations


def cloud_of(plates):
    """A bone cloud: one plate per (plate, bone) pair, the bone index repeated."""
    chunks = [plate(x) for x, _bone in plates]
    labels = [np.full(len(chunk), bone, dtype=np.int64)
              for chunk, (_x, bone) in zip(chunks, plates)]
    return np.vstack(chunks), np.concatenate(labels)


def part(vertices, side="right", element_id="FJ9001", name="biceps muscle"):
    return {"vertices": np.asarray(vertices, dtype=float), "faces": np.zeros((0, 3), dtype=np.int64),
            "side": side, "elementId": element_id, "name": name}


def summary(weights):
    rows = weights.sum(axis=1)
    return {"rowSumMin": float(rows.min()), "rowSumMax": float(rows.max()),
            "weightMin": float(weights.min())}


def two_bone_scene():
    """The bar runs along X from 0 to 200; the plates sit half a millimetre off it."""
    rig = {"bones": [
        {"name": "upperArm.R", "side": "R", "lmFrom": "shoulderR", "lmTo": "elbowR",
         "figFrom": "shoulder", "figTo": "elbowL", "radiusMm": 45},
        {"name": "forearm.R", "side": "R", "lmFrom": "elbowR", "lmTo": "wristR",
         "figFrom": "elbowL", "figTo": "wristL", "radiusMm": 35},
        {"name": "thigh.R", "side": "R", "lmFrom": "hipR", "lmTo": "kneeR",
         "figFrom": "hip", "figTo": "kneeL", "radiusMm": 85},
    ]}
    landmarks = {"points": {"shoulderR": [0.0, -10.0, 900.0], "elbowR": [100.0, -10.0, 900.0],
                            "wristR": [200.0, -10.0, 900.0],
                            "hipR": [0.0, 200.0, 800.0], "kneeR": [0.0, 200.0, 400.0]}}
    pose = {"joints": {"shoulder": {"x": 0.0, "z": 900.0}, "elbowL": {"x": 100.0, "z": 900.0},
                       "wristL": {"x": 200.0, "z": 900.0},
                       "hip": {"x": 0.0, "z": 800.0}, "kneeL": {"x": 0.0, "z": 400.0}}}
    return rig, landmarks, pose


def leg_scene():
    """A pelvis, a thigh and a shank: one line along X for a rectus-femoris bar."""
    rig = {"bones": [
        {"name": "pelvis", "side": "C", "lmFrom": "hipMid", "lmTo": "waistMid",
         "figFrom": "hip", "figTo": "mid", "radiusMm": 150},
        {"name": "thigh.R", "side": "R", "lmFrom": "hipR", "lmTo": "kneeR",
         "figFrom": "hip", "figTo": "kneeL", "radiusMm": 85},
        {"name": "shank.R", "side": "R", "lmFrom": "kneeR", "lmTo": "ankleR",
         "figFrom": "kneeL", "figTo": "ankleL", "radiusMm": 55},
    ]}
    landmarks = {"points": {
        "hipMid": [0.0, 0.0, 100.0], "waistMid": [0.0, 0.0, 250.0],
        "hipR": [0.0, 0.0, 0.0], "kneeR": [100.0, 0.0, 0.0], "ankleR": [200.0, 0.0, 0.0],
    }}
    pose = {"joints": {
        "hip": {"x": 0.0, "z": 0.0}, "mid": {"x": 0.0, "z": 150.0},
        "kneeL": {"x": 100.0, "z": 0.0}, "ankleL": {"x": 200.0, "z": 0.0},
    }}
    return rig, landmarks, pose


def side_scene():
    """One hand per side; the bar's far end sits on the OTHER side's hand."""
    rig = {"bones": [
        {"name": "hand.R", "side": "R", "lmFrom": "wristR", "lmTo": "handR",
         "figFrom": "wristL", "figTo": "handL", "radiusMm": 30},
        {"name": "hand.L", "side": "L", "lmFrom": "wristL", "lmTo": "handL",
         "figFrom": "wristR", "figTo": "handR", "radiusMm": 30},
        {"name": "upperArm.R", "side": "R", "lmFrom": "shoulderR", "lmTo": "elbowR",
         "figFrom": "shoulder", "figTo": "elbowL", "radiusMm": 45},
        {"name": "upperArm.L", "side": "L", "lmFrom": "shoulderL", "lmTo": "elbowL",
         "figFrom": "shoulder", "figTo": "elbowR", "radiusMm": 45},
    ]}
    landmarks = {"points": {
        "wristR": [0.0, -10.0, 900.0], "handR": [60.0, -10.0, 900.0],
        "wristL": [0.0, 60.0, 900.0], "handL": [60.0, 60.0, 900.0],
        "shoulderR": [0.0, -10.0, 1200.0], "elbowR": [0.0, -10.0, 1000.0],
        "shoulderL": [0.0, 60.0, 1200.0], "elbowL": [0.0, 60.0, 1000.0],
    }}
    pose = {"joints": {
        "shoulder": {"x": 0.0, "z": 1200.0},
        "elbowL": {"x": 0.0, "z": 1000.0}, "wristL": {"x": 0.0, "z": 900.0},
        "handL": {"x": 60.0, "z": 900.0},
        "elbowR": {"x": 0.0, "z": 1000.0}, "wristR": {"x": 0.0, "z": 900.0},
        "handR": {"x": 60.0, "z": 900.0},
    }}
    return rig, landmarks, pose


# -- the whole-body rest layout the run scene is built around -------------

ARM_Y = (30.0, 36.0, 42.0, 48.0)


def scene(arm_degrees):
    """Landmarks and joints of a whole figure, its right arm turned as asked."""
    points = {
        "hipMid": [0.0, 0.0, 800.0], "waistMid": [0.0, 0.0, 950.0],
        "shoulderMid": [0.0, 0.0, 1300.0], "headCentre": [0.0, 0.0, 1520.0],
        "crown": [10.0, 0.0, 1650.0], "chin": [40.0, 0.0, 1450.0],
        "shoulderR": [100.0, -10.0, 1250.0], "elbowR": [110.0, -10.0, 1000.0],
        "wristR": [120.0, -10.0, 780.0], "handR": [125.0, -10.0, 700.0],
        "shoulderL": [100.0, 60.0, 1250.0], "elbowL": [110.0, 60.0, 1000.0],
        "wristL": [120.0, 60.0, 780.0], "handL": [125.0, 60.0, 700.0],
        "hipR": [0.0, 60.0, 800.0], "kneeR": [0.0, 60.0, 450.0],
        "ankleR": [0.0, 60.0, 100.0], "toeR": [100.0, 60.0, 40.0],
        "hipL": [0.0, -70.0, 800.0], "kneeL": [0.0, -70.0, 450.0],
        "ankleL": [0.0, -70.0, 100.0], "toeL": [100.0, -70.0, 40.0],
    }
    angle = math.radians(float(arm_degrees))
    cos, sin = math.cos(angle), math.sin(angle)

    def turned(vector):
        return (vector[0] * cos - vector[1] * sin, vector[0] * sin + vector[1] * cos)

    def add(origin, vector):
        return (origin[0] + vector[0], origin[1] + vector[1])

    shoulder = (0.0, 1300.0)
    elbow = add(shoulder, turned((10.0, -250.0)))
    wrist = add(elbow, turned((10.0, -220.0)))
    hand = add(wrist, turned((5.0, -80.0)))
    # The left arm keeps the rest direction, so only the right one is turned.
    left_elbow = add(shoulder, (10.0, -250.0))
    left_wrist = add(left_elbow, (10.0, -220.0))
    left_hand = add(left_wrist, (5.0, -80.0))

    def joint(point):
        return {"x": float(point[0]), "z": float(point[1])}

    joints = {
        "hip": joint((0.0, 800.0)), "mid": joint((0.0, 950.0)),
        "shoulder": joint(shoulder), "head": joint((0.0, 1520.0)),
        "crown": joint((10.0, 1650.0)), "chin": joint((40.0, 1450.0)),
        "elbowL": joint(elbow), "wristL": joint(wrist), "handL": joint(hand),
        "elbowR": joint(left_elbow), "wristR": joint(left_wrist), "handR": joint(left_hand),
        "kneeL": joint((0.0, 450.0)), "ankleL": joint((0.0, 100.0)), "toeL": joint((100.0, 40.0)),
        "kneeR": joint((0.0, 450.0)), "ankleR": joint((0.0, 100.0)), "toeR": joint((100.0, 40.0)),
    }
    with open(rig_path, encoding="utf-8") as handle:
        rig = json.load(handle)
    return rig, {"points": points}, {"joints": joints}


def raw(point):
    """A side-view point written back into the raw BodyParts3D frame."""
    x, y, z = point
    return (-y, -x, z)


def grid_obj(vertices, faces):
    lines = ["v %.6f %.6f %.6f" % raw(point) for point in vertices]
    lines += ["f %d %d %d" % (a + 1, b + 1, c + 1) for a, b, c in faces]
    return "\n".join(lines) + "\n"


def plate_mesh(x, ys, zs):
    vertices = [(x, y, z) for y in ys for z in zs]
    faces = []
    for j in range(len(ys) - 1):
        for k in range(len(zs) - 1):
            a = j * len(zs) + k
            faces.append((a, a + 1, a + len(zs) + 1))
            faces.append((a, a + len(zs) + 1, a + len(zs)))
    return vertices, faces


def tube_mesh(stations, ys):
    vertices = [(x, y, z) for (x, z) in stations for y in ys]
    faces = []
    for k in range(len(stations) - 1):
        for j in range(len(ys) - 1):
            a = k * len(ys) + j
            faces.append((a, a + 1, a + len(ys) + 1))
            faces.append((a, a + len(ys) + 1, a + len(ys)))
    return vertices, faces


scenario_report = {}

if scenario == "weights":
    rig, landmarks, pose = two_bone_scene()
    bones, _matrices = bpy_pose.bone_matrices(rig, landmarks, pose)
    lookup = bpy_pose.bone_lookup(bones)
    table = bpy_pose.binding_map({"blend": {"biceps": ["upperArm", "forearm"]}})
    vertices, stations = bar()
    parts = [part(vertices)]
    cloud_vertices, cloud_labels = cloud_of([(-0.5, lookup["upperArm.R"]), (200.5, lookup["forearm.R"])])

    records = []
    weights, mode = bpy_pose.mesh_weights(parts, bones, table, "biceps",
                                          cloud=(cloud_vertices, cloud_labels), report=records)
    distance, label, _index = attach.nearest_contact(vertices, cloud_vertices, cloud_labels,
                                                     bpy_pose.ATTACH_REACH_MM)
    contact = np.isfinite(distance)
    touching = np.flatnonzero(contact)

    old, old_mode = bpy_pose.mesh_weights(parts, bones, table, "biceps")
    expected = np.zeros_like(old)
    restricted = bpy_pose.blend_weights(vertices, bones, ["upperArm.R", "forearm.R"],
                                        bpy_pose.BLEND_WEIGHT_POWER)
    for column, name in enumerate(["upperArm.R", "forearm.R"]):
        expected[:, lookup[name]] = restricted[:, column]

    other = np.delete(weights, [lookup["upperArm.R"], lookup["forearm.R"]], axis=1)
    contact_one_hot = float(np.abs(weights[touching] -
                                   np.eye(len(bones))[label[touching]]).max())
    report = records[0]["report"]
    scenario_report = {
        "mode": mode,
        "oldMode": old_mode,
        "bones": [bone["name"] for bone in bones],
        "contactVertices": int(contact.sum()),
        "contactLabels": sorted(int(value) for value in np.unique(label[contact])),
        "contactOneHotMax": contact_one_hot,
        "thirdBoneMax": float(other.max()) if other.size else 0.0,
        "summary": summary(weights),
        "stationShares": [float(value) for value in weights[np.isclose(vertices[:, 0], 100.0)]
                          [:, lookup["upperArm.R"]]],
        "defaultMatchesBlend": bool(np.array_equal(old, expected)),
        "defaultRowSums": summary(old),
        "defaultTouchShare": [float(value) for value in old[touching, label[touching]]],
        "defaultOtherShare": [float(value) for value in old[touching].sum(axis=1) -
                              old[touching, label[touching]]],
        "anchors": report,
        "anchoredStationCount": int(len(stations)),
    }

elif scenario == "side":
    rig, landmarks, pose = side_scene()
    bones, _matrices = bpy_pose.bone_matrices(rig, landmarks, pose)
    lookup = bpy_pose.bone_lookup(bones)
    table = bpy_pose.binding_map({"blend": {"biceps": ["hand", "upperArm"]}})
    vertices, _stations = bar()
    # The own-side hand's plate sits at the near end of the bar, the other
    # side's hand's plate at the far end, so both are within reach of a part.
    cloud_vertices, cloud_labels = cloud_of([(-0.5, lookup["hand.R"]), (200.5, lookup["hand.L"])])

    rows = {}
    for side in ("right", "left"):
        records = []
        weights, _mode = bpy_pose.mesh_weights([part(vertices, side=side)], bones, table, "biceps",
                                               cloud=(cloud_vertices, cloud_labels), report=records)
        report = records[0]["report"]
        rows[side] = {
            "columns": {bone["name"]: float(weights[:, index].max())
                        for index, bone in enumerate(bones)},
            "anchorBones": [entry["bone"] for entry in report["anchorBones"]],
            "anchorCounts": [entry["vertices"] for entry in report["anchorBones"]],
            "origin": report["origin"],
            "insertion": report["insertion"],
            "inferred": report["inferred"],
            "fallbackUsed": report["fallbackUsed"],
            "contactFraction": report["contactFraction"],
            "nearEndWeights": [float(value) for value in weights[0]],
            "farEndWeights": [float(value) for value in weights[-1]],
            "summary": summary(weights),
        }
    scenario_report = {"bones": [bone["name"] for bone in bones], "rows": rows}

elif scenario == "belly":
    rig, landmarks, pose = leg_scene()
    bones, _matrices = bpy_pose.bone_matrices(rig, landmarks, pose)
    lookup = bpy_pose.bone_lookup(bones)
    table = bpy_pose.binding_map({"blend": {"quadriceps": ["thigh", "shank"]}})
    vertices, _stations = bar()
    muscle = [part(vertices, element_id="FJ9002", name="rectus femoris muscle")]
    expected = bpy_pose.belly_weights(vertices, bones, ["thigh.R", "shank.R"], lookup)
    middle = np.isclose(vertices[:, 0], 100.0)
    near = np.isclose(vertices[:, 0], 22.0)

    rows = {}
    for label, plates in (
        ("natural", [(-0.5, lookup["pelvis"]), (200.5, lookup["shank.R"])]),
        ("flipped", [(200.5, lookup["pelvis"]), (-0.5, lookup["shank.R"])]),
    ):
        cloud_vertices, cloud_labels = cloud_of(plates)
        records = []
        weights, _mode = bpy_pose.mesh_weights(muscle, bones, table, "quadriceps",
                                               cloud=(cloud_vertices, cloud_labels),
                                               report=records)
        report = records[0]["report"]
        distance, bone_label, _index = attach.nearest_contact(vertices, cloud_vertices,
                                                              cloud_labels,
                                                              bpy_pose.ATTACH_REACH_MM)
        touching = np.flatnonzero(np.isfinite(distance))
        rows[label] = {
            "origin": report["origin"],
            "insertion": report["insertion"],
            "anchorBones": [entry["bone"] for entry in report["anchorBones"]],
            "midWeights": [float(value) for value in weights[middle][0]],
            "expectedMid": [float(value) for value in expected[middle][0]],
            "midDiff": float(np.abs(weights[middle] - expected[middle]).max()),
            "pinWeights": [float(value) for value in weights[near][0]],
            "endWeights": {"low": [float(value) for value in weights[0]],
                           "high": [float(value) for value in weights[-1]]},
            "contactOneHotMax": float(np.abs(weights[touching] -
                                             np.eye(len(bones))[bone_label[touching]]).max()),
            "contactVertices": int(len(touching)),
            "summary": summary(weights),
        }
    scenario_report = {
        "bones": [bone["name"] for bone in bones],
        "ranks": bpy_pose.trunk_ranks(bones),
        "rows": rows,
    }

elif scenario == "pose":
    rig, landmarks, pose = two_bone_scene()
    # The forearm turns 40 degrees about the elbow; the upper arm stays put.
    angle = math.radians(40.0)
    cos, sin = math.cos(angle), math.sin(angle)
    pose["joints"]["wristL"] = {"x": 100.0 + 100.0 * cos, "z": 900.0 + 100.0 * sin}
    bones, matrices = bpy_pose.bone_matrices(rig, landmarks, pose)
    lookup = bpy_pose.bone_lookup(bones)
    table = bpy_pose.binding_map({"blend": {"biceps": ["upperArm", "forearm"]}})
    vertices, _stations = bar()
    cloud_vertices, cloud_labels = cloud_of([(-0.5, lookup["upperArm.R"]), (200.5, lookup["forearm.R"])])
    weights, _mode = bpy_pose.mesh_weights([part(vertices)], bones, table, "biceps",
                                           cloud=(cloud_vertices, cloud_labels))
    distance, label, _index = attach.nearest_contact(vertices, cloud_vertices, cloud_labels,
                                                     bpy_pose.ATTACH_REACH_MM)
    contact = np.isfinite(distance)
    touching = np.flatnonzero(contact)
    posed = bpy_pose.apply_lbs(vertices, weights, matrices)
    posed_cloud = bpy_pose.pose_bone_cloud(cloud_vertices, cloud_labels, matrices)

    def worst_off(posed_points):
        worst = 0.0
        for row in touching:
            same = posed_cloud[cloud_labels == label[row]]
            worst = max(worst, float(np.linalg.norm(same - posed_points[row], axis=1).min()))
        return worst

    old = bpy_pose.part_weights(part(vertices), bones, "blend", ("upperArm", "forearm"), lookup)
    scenario_report = {
        "contactVertices": int(contact.sum()),
        "tail": [float(value) for value in pose["joints"]["wristL"].values()],
        "movedMm": float(np.linalg.norm(posed - vertices, axis=1).max()),
        "worstOffMm": worst_off(posed),
        "oldWorstOffMm": worst_off(bpy_pose.apply_lbs(vertices, old, matrices)),
        "reachMm": float(bpy_pose.ATTACH_REACH_MM),
    }

elif scenario == "run":
    cache = tempfile.mkdtemp()
    element_dir = os.path.join(cache, "isa", "isa_BP3D_4.0_obj_99")
    os.makedirs(element_dir)

    def write(path, text):
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)

    parts_rows = []
    element_rows = []
    counter = [0]

    def add_part(name, text):
        counter[0] += 1
        concept = "FMC%03d" % counter[0]
        element = "FJ%04d" % counter[0]
        parts_rows.append("%s\t%sR\t%s" % (concept, concept, name))
        element_rows.append("%s\t%s\t%s" % (concept, name, element))
        write(os.path.join(element_dir, element + ".obj"), text)

    # The humerus plate runs down the top of the upper arm, the radius plate
    # along the bottom of the forearm, and the biceps a millimetre off both.
    humerus_vertices, humerus_faces = plate_mesh(100.0, ARM_Y, [1200.0 + 10.0 * index for index in range(6)])
    radius_vertices, radius_faces = plate_mesh(110.0, ARM_Y, [1000.0 + 10.0 * index for index in range(6)])
    stations = [(101.0 + 9.0 * step / 21.0, 1210.0 - 10.0 * step) for step in range(22)]
    biceps_vertices, biceps_faces = tube_mesh(stations, ARM_Y)
    add_part("humerus", grid_obj(humerus_vertices, humerus_faces))
    add_part("radius", grid_obj(radius_vertices, radius_faces))
    add_part("biceps brachii", grid_obj(biceps_vertices, biceps_faces))

    # The spine is measured off its own rest meshes, so the cache carries a
    # column: 24 vertebral boxes, a sacrum slab under L5 and an occipital plate
    # just above the atlas.
    spine_vocab = json.load(open(spine_vocab_path, encoding="utf-8"))["vocab"]
    ranking = {"l": lambda number: 5 - number,
               "t": lambda number: 17 - number,
               "c": lambda number: 24 - number}
    for record in spine_vocab:
        part_id = record["id"]
        if part_id.startswith("vertebra-"):
            region = part_id[len("vertebra-")]
            number = int(part_id[len("vertebra-") + 1:])
            low = 790.0 + 30.0 * ranking[region](number)
            vertices, faces = plate_mesh(0.0, (-4.0, 0.0, 4.0), [low, low + 20.0])
            add_part(record["bodyParts3D"][0], grid_obj(vertices, faces))
        else:
            add_part(record["bodyParts3D"][0], grid_obj(*plate_mesh(0.0, (-4.0, 0.0, 4.0), [900.0, 920.0])))
    add_part("sacrum", grid_obj(*plate_mesh(0.0, (-4.0, 0.0, 4.0), [755.0, 780.0])))
    occipital_vertices, occipital_faces = plate_mesh(0.0, (-4.0, 0.0, 4.0), [1501.0, 1505.0])
    add_part("occipital bone", grid_obj(occipital_vertices, occipital_faces))

    write(os.path.join(cache, "isa_parts_list_e.txt"),
          "id\trepresentation\tname\n" + "".join(row + "\n" for row in parts_rows))
    write(os.path.join(cache, "isa_element_parts.txt"),
          "concept\tname\telement\n" + "".join(row + "\n" for row in element_rows))
    write(os.path.join(cache, "partof_parts_list_e.txt"), "id\trepresentation\tname\n")
    write(os.path.join(cache, "partof_element_parts.txt"), "concept\tname\telement\n")

    work = tempfile.mkdtemp()
    vocab_path = os.path.join(work, "vocab.json")
    write(vocab_path, json.dumps({"vocab": [
        {"id": "humerus", "layer": "bone", "area": None, "name": "Upper arm bone",
         "segments": ["upperArm"], "sideView": True, "bodyParts3D": ["humerus"]},
        {"id": "radius", "layer": "bone", "area": None, "name": "Forearm bone",
         "segments": ["forearm"], "sideView": True, "bodyParts3D": ["radius"]},
        {"id": "biceps", "layer": "muscle", "area": "upper", "name": "Biceps",
         "segments": ["upperArm", "forearm"], "sideView": True,
         "bodyParts3D": ["biceps brachii"]},
        {"id": "sacrum", "layer": "bone", "area": None, "name": "Sacrum",
         "segments": [], "sideView": True, "bodyParts3D": ["sacrum"]},
        {"id": "occipital-bone", "layer": "bone", "area": None, "name": "Back of the skull",
         "segments": [], "sideView": True, "bodyParts3D": ["occipital bone"]},
    ]}))

    rig_document, landmark_points, pose_joints = scene(40.0)
    landmarks_path = os.path.join(work, "landmarks.json")
    write(landmarks_path, json.dumps({"version": 1, "heightMm": 1700.0, "floorZ": 0.0,
                                      "points": landmark_points["points"],
                                      "segmentsMm": {}, "ratios": {}}))
    pose_path = os.path.join(work, "pose.json")
    write(pose_path, json.dumps({"version": 1, "entry": "fake", "position": 0,
                                 "heightMm": 1700.0, "joints": pose_joints["joints"]}))

    out_dir = os.path.join(work, "out")
    with contextlib.redirect_stdout(io.StringIO()):
        manifest = bpy_pose.run([
            "--cache", cache, "--vocab", vocab_path, "--extra-vocab", spine_vocab_path,
            "--rig", rig_path, "--binding", binding_path,
            "--landmarks", landmarks_path, "--pose", pose_path,
            "--out", out_dir, "--engine", "numpy",
        ])
    scenario_report = {
        "manifest": manifest,
        "missing": manifest["missing"],
        "bicepsObj": open(os.path.join(out_dir, "posed", "biceps.obj"), encoding="utf-8").read(),
    }

else:
    raise SystemExit("unknown scenario " + scenario)

print(json.dumps(scenario_report))