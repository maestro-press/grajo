# SPDX-License-Identifier: GPL-3.0-or-later
"""Drive bpy_pose.py's binding half from the JS tests: one scenario, one JSON report.

Run as ``python3 -I drive_binding.py <rig.json> <binding.json> <vocab-spine.json>
<scenario> [<out.obj>]``; the scenario names are the branches below. The module
beside this folder is on the path, so nothing outside pose/ has to import it: a
test only spawns this file and reads the JSON it prints.
"""

import contextlib
import io
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)
import bpy_pose  # noqa: E402

rig_path, binding_path, spine_vocab_path, scenario, out_path = sys.argv[1:6]


def box(x0, x1, y0, y1, z0, z1):
    corners = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
               [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]
    faces = [[0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6],
             [0, 4, 5], [0, 5, 1], [1, 5, 6], [1, 6, 2],
             [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0]]
    return {"vertices": np.asarray(corners, dtype=float), "faces": np.asarray(faces, dtype=np.int64)}


def part(geometry, side, element_id, name):
    record = dict(geometry)
    record["side"] = side
    record["elementId"] = element_id
    record["name"] = name
    return record


def bone(name, side, lm_from, lm_to, fig_from, fig_to, radius):
    return {"name": name, "side": side, "lmFrom": lm_from, "lmTo": lm_to,
            "figFrom": fig_from, "figTo": fig_to, "radiusMm": radius}


def segment_at(matrices, bones, index):
    head = np.asarray(bones[index]["head"], dtype=float)
    tail = np.asarray(bones[index]["tail"], dtype=float)
    return bpy_pose.bone_segment(matrices[index], head, tail)


def rigid_scene():
    rig = {"bones": [
        bone("hand.R", "R", "wristR", "handR", "wristL", "handL", 30),
        bone("thigh.R", "R", "hipR", "kneeR", "hip", "kneeL", 85),
    ]}
    landmarks = {"points": {"wristR": [300, -10, 900], "handR": [400, -10, 900],
                            "hipR": [0, 200, 800], "kneeR": [0, 200, 400]}}
    pose = {"joints": {"wristL": {"x": 350, "z": 950}, "handL": {"x": 450, "z": 950},
                       "hip": {"x": 0, "z": 800}, "kneeL": {"x": 0, "z": 400}}}
    return rig, landmarks, pose


def blend_scene():
    rig = {"bones": [
        bone("upperArm.R", "R", "shoulderR", "elbowR", "shoulder", "elbowL", 45),
        bone("forearm.R", "R", "elbowR", "wristR", "elbowL", "wristL", 35),
        bone("thigh.R", "R", "hipR", "kneeR", "hip", "kneeL", 85),
    ]}
    landmarks = {"points": {"shoulderR": [0, -10, 1400], "elbowR": [0, -10, 1100],
                            "wristR": [0, -10, 900], "hipR": [0, 0, 800], "kneeR": [0, 0, 400]}}
    pose = {"joints": {"shoulder": {"x": 0, "z": 1400}, "elbowL": {"x": 0, "z": 1100},
                       "wristL": {"x": 0, "z": 900}, "hip": {"x": 0, "z": 800},
                       "kneeL": {"x": 0, "z": 400}}}
    return rig, landmarks, pose


def sides_scene():
    rig = {"bones": [
        bone("hand.R", "R", "wristR", "handR", "wristL", "handL", 30),
        bone("hand.L", "L", "wristL", "handL", "wristR", "handR", 30),
    ]}
    landmarks = {"points": {"wristR": [300, -10, 900], "handR": [400, -10, 900],
                            "wristL": [300, 60, 900], "handL": [400, 60, 900]}}
    pose = {"joints": {"wristL": {"x": 300, "z": 900}, "handL": {"x": 400, "z": 900},
                       "wristR": {"x": 300, "z": 900}, "handR": {"x": 400, "z": 900}}}
    return rig, landmarks, pose


def skingate_scene():
    """A whole body in miniature: trunk, one arm hanging by one thigh."""
    rig = {"bones": [
        bone("pelvis", "C", "hipMid", "waistMid", "hip", "mid", 150),
        bone("torso", "C", "waistMid", "shoulderMid", "mid", "shoulder", 150),
        bone("upperArm.R", "R", "shoulderR", "elbowR", "shoulder", "elbowL", 45),
        bone("forearm.R", "R", "elbowR", "wristR", "elbowL", "wristL", 35),
        bone("hand.R", "R", "wristR", "handR", "wristL", "handL", 30),
        bone("thigh.R", "R", "hipR", "kneeR", "hip", "kneeL", 85),
    ]}
    landmarks = {"points": {
        "hipMid": [0, 0, 800], "waistMid": [0, 0, 950], "shoulderMid": [0, 0, 1250],
        "shoulderR": [0, -10, 1400], "elbowR": [50, -10, 1250],
        "wristR": [100, -10, 1000], "handR": [100, -10, 900],
        "hipR": [100, 70, 900], "kneeR": [100, 70, 500],
    }}
    pose = {"joints": {
        "hip": {"x": 0, "z": 800}, "mid": {"x": 0, "z": 950}, "shoulder": {"x": 0, "z": 1250},
        "elbowL": {"x": 50, "z": 1250}, "wristL": {"x": 100, "z": 1000},
        "handL": {"x": 100, "z": 900}, "kneeL": {"x": 100, "z": 500},
    }}
    return rig, landmarks, pose


scenario_report = {}

if scenario == "mapping":
    table = bpy_pose.load_binding(binding_path)
    rig_document = json.load(open(rig_path, encoding="utf-8"))
    # The rig's own bones plus the 24 virtual vertebra bones the spine chain
    # builds, because the spine's parts name those.
    bones = [{"name": item["name"]} for item in rig_document["bones"]]
    bones += [{"name": name} for name in bpy_pose.SPINE_BONE_NAMES]
    lookup = bpy_pose.bone_lookup(bones)
    unresolved = []
    for part_id, (_mode, segments) in table.items():
        for segment in segments:
            for side in ("right", "left"):
                try:
                    bpy_pose.segment_bone(segment, side, lookup)
                except ValueError as exc:
                    unresolved.append(str(exc))
    scenario_report = {
        "counts": {"rigid": len([1 for entry in table.values() if entry[0] == "rigid"]),
                   "blend": len([1 for entry in table.values() if entry[0] == "blend"]),
                   "all": len([1 for entry in table.values() if entry[0] == "all"])},
        "modes": {part_id: entry[0] for part_id, entry in table.items()},
        "unresolved": unresolved,
    }
    try:
        bpy_pose.binding_entry(table, "not-a-part")
        scenario_report["unmapped"] = {"raised": False, "message": ""}
    except ValueError as exc:
        scenario_report["unmapped"] = {"raised": True, "message": str(exc)}
    try:
        bpy_pose.binding_map({"rigid": {"some-part": "head"}, "all": ["some-part"]})
        scenario_report["twice"] = {"raised": False, "message": ""}
    except ValueError as exc:
        scenario_report["twice"] = {"raised": True, "message": str(exc)}

elif scenario == "rigid":
    rig_document, landmarks_document, pose_document = rigid_scene()
    bones, matrices = bpy_pose.bone_matrices(rig_document, landmarks_document, pose_document)
    table = bpy_pose.binding_map({"rigid": {"hand-bones": "hand"}})
    parts = [
        part(box(0, 20, 195, 205, 600, 620), "right", "FJ0001", "hand bone part"),
        part(box(290, 300, 95, 105, 895, 905), "right", "FJ0002", "finger part"),
    ]
    weights, mode = bpy_pose.mesh_weights(parts, bones, table, "hand-bones")
    rest = np.vstack([item["vertices"] for item in parts])
    posed = bpy_pose.apply_lbs(rest, weights, matrices)
    # The all-bone distance blend with no nearest-limb gate: what the skin carried
    # before the gate, and the flaw rigid binding exists to avoid.
    old = bpy_pose.falloff_weights(rest, bones, bpy_pose.WEIGHT_POWER,
                                   bpy_pose.side_allowed(rest[:, 1], bones))
    old_posed = bpy_pose.apply_lbs(rest, old, matrices)
    gated = bpy_pose.skin_weights(rest, bones)
    lookup = bpy_pose.bone_lookup(bones)
    hand_index = lookup["hand.R"]
    thigh_index = lookup["thigh.R"]

    def stray_of(index, start, count):
        head = np.asarray(bones[index]["head"], dtype=float)
        tail = np.asarray(bones[index]["tail"], dtype=float)
        return bpy_pose.stray_audit(rest[start:start + count], posed[start:start + count],
                                    (head, tail), segment_at(matrices, bones, index))

    others = np.delete(weights, hand_index, axis=1)
    scenario_report = {
        "mode": mode,
        "bones": [item["name"] for item in bones],
        "handMin": float(weights[:, hand_index].min()),
        "handMax": float(weights[:, hand_index].max()),
        "otherMax": float(others.max()) if others.size else 0.0,
        "rowSums": [float(value) for value in weights.sum(axis=1)],
        "translation": [float(value) for value in (posed - rest)[0]],
        "spread": float(np.abs(posed - rest - np.asarray([50.0, 0.0, 50.0])).max()),
        "stray": [stray_of(hand_index, 0, 8), stray_of(hand_index, 8, 8)],
        "oldHand": [float(value) for value in old[0:8, hand_index]],
        "oldThigh": [float(value) for value in old[0:8, thigh_index]],
        "oldFingerHand": [float(value) for value in old[8:16, hand_index]],
        "oldFingerThigh": [float(value) for value in old[8:16, thigh_index]],
        "oldPosedVsRigidMm": float(np.linalg.norm(old_posed - posed, axis=1).max()),
        "gatedHand": [float(value) for value in gated[0:8, hand_index]],
        "gatedThigh": [float(value) for value in gated[0:8, thigh_index]],
        "gatedFingerHand": [float(value) for value in gated[8:16, hand_index]],
        "gatedFingerThigh": [float(value) for value in gated[8:16, thigh_index]],
    }

elif scenario == "blend":
    rig_document, landmarks_document, pose_document = blend_scene()
    bones, matrices = bpy_pose.bone_matrices(rig_document, landmarks_document, pose_document)
    table = bpy_pose.binding_map({"blend": {"biceps": ["upperArm", "forearm"]}})
    parts = [part(box(-10, 10, -5, 5, 1000, 1100), "right", "FJ0100", "biceps muscle")]
    weights, mode = bpy_pose.mesh_weights(parts, bones, table, "biceps")
    lookup = bpy_pose.bone_lookup(bones)
    scenario_report = {
        "mode": mode,
        "bones": [item["name"] for item in bones],
        "nonzero": sorted({item["name"] for index, item in enumerate(bones) if weights[:, index].max() > 0.0}),
        "columns": {item["name"]: float(weights[:, lookup[item["name"]]].max()) for item in bones},
        "rowSums": [float(value) for value in weights.sum(axis=1)],
    }

elif scenario == "skingate":
    rig_document, landmarks_document, pose_document = skingate_scene()
    bones, matrices = bpy_pose.bone_matrices(rig_document, landmarks_document, pose_document)
    names = [item["name"] for item in bones]
    vertices = np.asarray([[110.0, 0.0, 950.0], [400.0, 0.0, 1100.0]])

    gated = bpy_pose.skin_weights(vertices, bones)
    allowed = bpy_pose.side_allowed(vertices[:, 1], bones)
    ungated = bpy_pose.falloff_weights(vertices, bones, bpy_pose.WEIGHT_POWER, allowed)

    def row(weights, index):
        return {names[column]: float(weights[index, column]) for column in range(len(names))}

    scenario_report = {
        "bones": names,
        "nearest": [names[int(index)] for index in bpy_pose.nearest_bone(vertices, bones)],
        "gated": [row(gated, 0), row(gated, 1)],
        "ungated": [row(ungated, 0), row(ungated, 1)],
        "rowSums": [float(value) for value in gated.sum(axis=1)],
        # The limb gate's own candidate lists, so the trunk neighbours the chains
        # hang from can be read without guessing.
        "armCandidates": bpy_pose.limb_candidates("hand.R", set(names)),
        "legCandidates": bpy_pose.limb_candidates("thigh.R", set(names)),
        "spineBonesInRig": [name for name in names if name.startswith("vert-")],
    }

elif scenario == "skinlabels":
    rig_document, landmarks_document, pose_document = skingate_scene()
    bones, matrices = bpy_pose.bone_matrices(rig_document, landmarks_document, pose_document)
    names = [item["name"] for item in bones]
    lookup = bpy_pose.bone_lookup(bones)

    # The hand's own surface sits right beside the finger skin; the thigh's
    # surface is as far out in Y as its axis, so only the thigh AXIS comes near.
    samples = [
        ("hand.R", [100.0, 20.0, 850.0]), ("hand.R", [100.0, 20.0, 870.0]),
        ("hand.R", [110.0, 20.0, 850.0]),
        ("thigh.R", [100.0, 70.0, 850.0]), ("thigh.R", [100.0, 70.0, 700.0]),
        ("pelvis", [0.0, 0.0, 800.0]), ("pelvis", [0.0, 0.0, 950.0]),
    ]
    cloud_points = np.asarray([point for _name, point in samples], dtype=float)
    cloud_labels = np.asarray([lookup[name] for name, _point in samples], dtype=np.int64)

    finger = np.asarray([[100.0, 30.0, 850.0]])     # thigh axis nearest, hand mesh nearest
    far = np.asarray([[600.0, 600.0, 1500.0]])     # no bone mesh within five cells
    labels, fallback = bpy_pose.skin_labels(finger, bones, cloud_points, cloud_labels)
    far_labels, far_fallback = bpy_pose.skin_labels(far, bones, cloud_points, cloud_labels)
    labelled = bpy_pose.skin_weights(finger, bones, labels=labels)
    axis_gated = bpy_pose.skin_weights(finger, bones)

    def row(weights):
        return {names[column]: float(weights[0, column]) for column in range(len(names))}

    # A small random cloud: the voxel lookup must name the same bone as brute force.
    rng = np.random.default_rng(20260907)
    random_points = rng.uniform(0.0, 120.0, size=(120, 3))
    random_labels = rng.integers(0, len(names), size=120).astype(np.int64)
    random_skin = rng.uniform(0.0, 120.0, size=(40, 3))
    voxel = bpy_pose.bone_mesh_labels(random_skin, random_points, random_labels)
    distance = np.linalg.norm(random_skin[:, None, :] - random_points[None, :, :], axis=2)
    brute = random_labels[np.argmin(distance, axis=1)]

    scenario_report = {
        "bones": names,
        "axisNearest": names[int(bpy_pose.nearest_bone(finger, bones)[0])],
        "meshLabel": names[int(labels[0])],
        "labels": [names[int(labels[0])], names[int(far_labels[0])]],
        "farAxisNearest": names[int(bpy_pose.nearest_bone(far, bones)[0])],
        "fallback": [bool(fallback[0]), bool(far_fallback[0])],
        "labelled": row(labelled),
        "axisGated": row(axis_gated),
        "voxel": [names[int(index)] for index in voxel],
        "brute": [names[int(index)] for index in brute],
        "armCandidates": bpy_pose.limb_candidates("hand.R", set(names)),
        "spineBonesInRig": [name for name in names if name.startswith("vert-")],
    }

elif scenario == "sides":
    rig_document, landmarks_document, pose_document = sides_scene()
    bones, matrices = bpy_pose.bone_matrices(rig_document, landmarks_document, pose_document)
    table = bpy_pose.binding_map({"rigid": {"hand-bones": "hand"}})
    lookup = bpy_pose.bone_lookup(bones)
    parts = [
        part(box(300, 310, -200, -190, 900, 910), "right", "FJ0201", "explicit right, far in Y"),
        part(box(300, 310, 195, 205, 900, 910), "left", "FJ0202", "explicit left, near in Y"),
        part(box(300, 310, 8, 12, 900, 910), "mid", "FJ0203", "mid, centroid Y positive"),
        part(box(300, 310, -12, -8, 900, 910), "mid", "FJ0204", "mid, centroid Y negative"),
    ]
    report = []
    for item in parts:
        weights = bpy_pose.part_weights(item, bones, "rigid", ("hand",), lookup)
        index = int(np.argmax(weights.max(axis=0)))
        report.append({"name": item["name"], "partSide": item["side"],
                       "resolved": bones[index]["name"],
                       "centroidY": float(np.asarray(item["vertices"])[:, 1].mean()),
                       "weights": [float(value) for value in weights.max(axis=0)]})
    scenario_report = {"parts": report, "bones": [item["name"] for item in bones]}

elif scenario == "obj":
    parts = [
        part(box(0, 10, 0, 10, 0, 10), "right", "FJ0777", "frontal bone"),
        part(box(20, 30, -10, 0, 0, 10), "left", "FJ0778", "parietal bone"),
        part(box(40, 50, -5, 5, 0, 10), "mid", "FJ0779", "mandible"),
    ]
    vertices, faces, spans = bpy_pose.stack_parts(parts)
    groups = bpy_pose.part_objects(parts, spans, vertices)
    bpy_pose.write_posed_obj(out_path, groups, "binding test")
    skin_groups = bpy_pose.split_by_side(parts, spans, vertices)
    scenario_report = {
        "names": [group[0] for group in groups],
        "skinNames": [group[0] for group in skin_groups],
        "parts": [{"side": item["side"], "elementId": item["elementId"], "name": item["name"]} for item in parts],
        "obj": open(out_path, encoding="utf-8").read(),
    }

elif scenario == "run":
    cache = tempfile.mkdtemp()
    element_dir = os.path.join(cache, "isa", "isa_BP3D_4.0_obj_99")
    os.makedirs(element_dir)

    def write(path, text):
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def obj_text(x0, x1, y0, y1, z0, z1):
        corners = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                   [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]
        faces = [[1, 2, 3], [1, 3, 4], [5, 7, 6], [5, 8, 7],
                 [1, 5, 6], [1, 6, 2], [2, 6, 7], [2, 7, 3],
                 [3, 7, 8], [3, 8, 4], [4, 8, 5], [4, 5, 1]]
        lines = ["v %f %f %f" % (corner[0], corner[1], corner[2]) for corner in corners]
        lines += ["f %d %d %d" % (face[0], face[1], face[2]) for face in faces]
        return "\n".join(lines) + "\n"

    write(os.path.join(cache, "isa_parts_list_e.txt"),
          "id\trepresentation\tname\n" +
          "FMA1\tFMA1R\tskin\n" +
          "FMA2\tFMA2R\tright humerus\n")
    write(os.path.join(cache, "isa_element_parts.txt"),
          "concept\tname\telement\n" +
          "FMA1\tskin\tFJ1000\n" +
          "FMA2\tright humerus\tFJ1001\n")
    write(os.path.join(cache, "partof_parts_list_e.txt"), "id\trepresentation\tname\n")
    write(os.path.join(cache, "partof_element_parts.txt"), "concept\tname\telement\n")
    # The skin is a column of the same width as the spine and spans it, so its
    # surface is a few millimetres from the vertebral meshes and the mesh label
    # decides which bone it rides.
    write(os.path.join(element_dir, "FJ1000.obj"), obj_text(-20, 20, -15, 15, 790, 1510))
    write(os.path.join(element_dir, "FJ1001.obj"), obj_text(-60, -40, -40, -20, 900, 1250))

    # The spine is measured off its own rest meshes, so the cache has to carry a
    # column: 24 vertebral boxes rising from the hip, a sacrum slab under L5 and
    # an occipital plate resting on the atlas' top face.
    spine_vocab = json.load(open(spine_vocab_path, encoding="utf-8"))["vocab"]
    parts_rows = []
    element_rows = []
    ranking = {"l": lambda number: 5 - number,
               "t": lambda number: 17 - number,
               "c": lambda number: 24 - number}
    for index, record in enumerate(spine_vocab):
        element_id = "FJ2%03d" % index
        concept = "FMC%03d" % index
        name = record["bodyParts3D"][0]
        parts_rows.append("%s\t%sR\t%s" % (concept, concept, name))
        element_rows.append("%s\t%s\t%s" % (concept, name, element_id))
        part_id = record["id"]
        if part_id.startswith("vertebra-"):
            region = part_id[len("vertebra-")]
            number = int(part_id[len("vertebra-") + 1:])
            low = 790.0 + 30.0 * ranking[region](number)
            write(os.path.join(element_dir, element_id + ".obj"),
                  obj_text(-15, 15, -15, 15, low, low + 20.0))
        elif part_id == "sacrum":
            write(os.path.join(element_dir, element_id + ".obj"), obj_text(-15, 15, -15, 15, 755, 785))
        elif part_id == "occipital-bone":
            write(os.path.join(element_dir, element_id + ".obj"), obj_text(-15, 15, -15, 15, 1501, 1505))
        else:
            write(os.path.join(element_dir, element_id + ".obj"), obj_text(-8, 8, -8, 8, 900, 920))
    # The sacrum anchors L5-S1 and the occipital bone the C0-C1 pivot; both come
    # from the shipped vocabulary, so this fake one carries them too.
    for element_id, concept, name, slab in (("FJ3000", "FMC900", "sacrum", (755, 785)),
                                            ("FJ3001", "FMC901", "occipital bone", (1501, 1505))):
        parts_rows.append("%s\t%sR\t%s" % (concept, concept, name))
        element_rows.append("%s\t%s\t%s" % (concept, name, element_id))
        write(os.path.join(element_dir, element_id + ".obj"),
              obj_text(-15, 15, -15, 15, slab[0], slab[1]))
    write(os.path.join(cache, "isa_parts_list_e.txt"),
          "id\trepresentation\tname\n" +
          "FMA1\tFMA1R\tskin\n" +
          "FMA2\tFMA2R\tright humerus\n" +
          "".join(row + "\n" for row in parts_rows))
    write(os.path.join(cache, "isa_element_parts.txt"),
          "concept\tname\telement\n" +
          "FMA1\tskin\tFJ1000\n" +
          "FMA2\tright humerus\tFJ1001\n" +
          "".join(row + "\n" for row in element_rows))

    work = tempfile.mkdtemp()
    vocab_path = os.path.join(work, "vocab.json")
    write(vocab_path, json.dumps({"vocab": [
        {"id": "humerus", "layer": "bone", "area": None, "name": "Upper arm bone",
         "segments": ["upperArm"], "sideView": True, "bodyParts3D": ["humerus"]},
        {"id": "sacrum", "layer": "bone", "area": None, "name": "Sacrum",
         "segments": [], "sideView": True, "bodyParts3D": ["sacrum"]},
        {"id": "occipital-bone", "layer": "bone", "area": None, "name": "Back of the skull",
         "segments": [], "sideView": True, "bodyParts3D": ["occipital bone"]},
    ]}))

    rig_document = json.load(open(rig_path, encoding="utf-8"))
    points = {}
    joints = {}
    for index, item in enumerate(rig_document["bones"]):
        for name in (item["lmFrom"], item["lmTo"]):
            points.setdefault(name, [20.0 * index, 30.0, 100.0 + 100.0 * index])
        for name in (item["figFrom"], item["figTo"]):
            joints.setdefault(name, {"x": 10.0 * index, "z": 50.0 + 30.0 * index})
    landmarks_path = os.path.join(work, "landmarks.json")
    write(landmarks_path, json.dumps({"version": 1, "heightMm": 1700.0, "floorZ": 0.0,
                                      "points": points, "segmentsMm": {}, "ratios": {}}))
    pose_path = os.path.join(work, "pose.json")
    write(pose_path, json.dumps({"version": 1, "entry": "fake", "position": 0,
                                 "heightMm": 1700.0, "joints": joints}))

    out_dir = os.path.join(work, "out")
    with contextlib.redirect_stdout(io.StringIO()):
        manifest = bpy_pose.run([
            "--cache", cache, "--vocab", vocab_path, "--extra-vocab", spine_vocab_path,
            "--rig", rig_path,
            "--landmarks", landmarks_path, "--pose", pose_path,
            "--out", out_dir, "--engine", "numpy",
        ])
    scenario_report = {
        "manifest": manifest,
        "humerusObj": open(os.path.join(out_dir, "posed", "humerus.obj"), encoding="utf-8").read(),
        "skinObj": open(os.path.join(out_dir, "posed", "skin.obj"), encoding="utf-8").read(),
        "missing": manifest["missing"],
    }

else:
    raise SystemExit("unknown scenario " + scenario)

print(json.dumps(scenario_report))