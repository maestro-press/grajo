# SPDX-License-Identifier: GPL-3.0-or-later
"""Drive attach.py from the JS tests: one scenario per run, one JSON report out.

Run as ``python3 -I drive_attach.py <scenario>``; the scenario names are the
branches below. The module beside this folder is on the path, so nothing
outside pose/ has to import it: a test only spawns this file and reads the JSON
it prints.
"""

import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import attach  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)

scenario = sys.argv[1]

Y_Z = (-1.0, 0.0, 1.0)
TWO = [(-0.5, 0), (200.5, 1)]
THREE = [(-0.5, 0), (98.5, 2), (200.5, 1)]


def plate(x):
    return np.asarray([[x, y, z] for y in Y_Z for z in Y_Z], dtype=float)


def bar(start=0.0, stop=200.0, step=1.0):
    stations = np.arange(start, stop + 0.5 * step, step)
    points = np.asarray([[x, y, z] for x in stations for y in Y_Z for z in Y_Z], dtype=float)
    return points, stations


def bone_cloud(plates):
    chunks = [plate(x) for x, _bone in plates]
    labels = [np.full(len(chunk), bone, dtype=np.int64)
              for chunk, (_x, bone) in zip(chunks, plates)]
    return np.vstack(chunks), np.concatenate(labels)


def station(vertices, weights, x):
    return weights[np.flatnonzero(np.isclose(vertices[:, 0], x))]


def spread(vertices, weights, x):
    """How far apart the vertices of one station's weights are."""
    rows = station(vertices, weights, x)
    return float(np.abs(rows - rows.mean(axis=0)).max())


def summary(weights):
    rows = weights.sum(axis=1)
    return {"rowSumMin": float(rows.min()), "rowSumMax": float(rows.max()),
            "weightMin": float(weights.min())}


def nonzero(weights):
    return [int(index) for index, value in enumerate(weights) if value > 0.0]


if scenario == "contact":
    points = np.asarray([[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [2.5, 0.0, 0.0], [10.0, 0.0, 0.0]])
    bone_vertices = np.asarray([[0.5, 0.0, 0.0], [5.0, 0.0, 0.0]])
    labels = np.asarray([7, 9], dtype=np.int64)
    distance, label, index = attach.nearest_contact(points, bone_vertices, labels)
    tie_distance, tie_label, tie_index = attach.nearest_contact(
        np.asarray([[0.0, 0.0, 0.0]]),
        np.asarray([[1.0, 0.0, 0.0], [-1.0, 0.0, 0.0]]),
        np.asarray([4, 6]),
    )
    scenario_report = {
        "distance": [float(value) if np.isfinite(value) else None for value in distance],
        "label": [int(value) for value in label],
        "index": [int(value) for value in index],
        "tieDistance": float(tie_distance[0]),
        "tieLabel": int(tie_label[0]),
        "tieIndex": int(tie_index[0]),
    }

elif scenario == "axis":
    vertices, _stations = bar()
    centre, axis = attach.path_axis(vertices)
    span = attach.path_coordinate(vertices, centre, axis)
    mirrored = vertices * np.asarray([-1.0, 1.0, 1.0])
    _mirror_centre, mirror_axis = attach.path_axis(mirrored)
    tall = np.asarray([[0.0, 0.0, z] for z in np.arange(0.0, 201.0)])
    _tall_centre, tall_axis = attach.path_axis(tall)
    scenario_report = {
        "axis": [float(value) for value in axis],
        "centre": [float(value) for value in centre],
        "spanMin": float(span.min()),
        "spanMax": float(span.max()),
        "spanLength": float(span.max() - span.min()),
        "mirrorAxis": [float(value) for value in mirror_axis],
        "tallAxis": [float(value) for value in tall_axis],
    }

elif scenario == "two":
    vertices, stations = bar()
    bone_vertices, labels = bone_cloud(TWO)
    weights, info = attach.anchor_weights(vertices, bone_vertices, labels, 2, fallback=(0, 1))
    distance, label, _index = attach.nearest_contact(vertices, bone_vertices, labels)
    contact = np.isfinite(distance)
    touching = np.flatnonzero(contact)
    scenario_report = {
        "contactVertices": int(contact.sum()),
        "contactLabels": sorted(int(value) for value in np.unique(label[contact])),
        "oneHotContacts": bool(np.all(weights[touching, label[contact]] == 1.0)
                               and np.all(weights[touching].sum(axis=1) == 1.0)),
        "stationW0": [float(station(vertices, weights, x)[:, 0].mean()) for x in stations],
        "halfWeights": [float(value) for value in station(vertices, weights, 100.0)[0]],
        "summary": summary(weights),
        "info": info,
    }

elif scenario == "three":
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud(THREE)
    weights, info = attach.anchor_weights(vertices, bone_vertices, labels, 3, fallback=(0, 1))
    distance, label, _index = attach.nearest_contact(vertices, bone_vertices, labels)
    contact = np.isfinite(distance)
    middle = station(vertices, weights, 99.0)
    middle_rows = np.flatnonzero(contact & np.isclose(vertices[:, 0], 99.0))
    left = station(vertices, weights, 50.0)[0]
    right = station(vertices, weights, 150.0)[0]
    scenario_report = {
        "middleOneHot": bool(np.all(middle[:, 2] == 1.0) and np.all(middle[:, [0, 1]] == 0.0)),
        "middleLabels": sorted(int(value) for value in np.unique(label[middle_rows])),
        "leftWeights": [float(value) for value in left],
        "leftNonzero": nonzero(left),
        "rightWeights": [float(value) for value in right],
        "rightNonzero": nonzero(right),
        "summary": summary(weights),
        "info": info,
    }

elif scenario == "one":
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud([(-0.5, 0)])
    weights, info = attach.anchor_weights(vertices, bone_vertices, labels, 2, fallback=(0, 1))
    centre, axis = attach.path_axis(vertices)
    coordinate = attach.path_coordinate(vertices, centre, axis)
    scenario_report = {
        "pathLowMm": float(coordinate.min()),
        "pathHighMm": float(coordinate.max()),
        "anchors": info["anchors"],
        "inferred": info["inferred"],
        "fallbackUsed": info["fallbackUsed"],
        "origin": info["origin"],
        "insertion": info["insertion"],
        "farWeights": [float(value) for value in station(vertices, weights, 195.0)[0]],
        "midWeights": [float(value) for value in station(vertices, weights, 100.0)[0]],
        "summary": summary(weights),
    }

elif scenario == "zero":
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud([(-50.0, 0), (250.0, 1)])
    weights, info = attach.anchor_weights(vertices, bone_vertices, labels, 2, fallback=(0, 1))
    alone, alone_info = attach.anchor_weights(vertices, bone_vertices, labels, 2)
    scenario_report = {
        "anchors": info["anchors"],
        "inferred": info["inferred"],
        "fallbackUsed": info["fallbackUsed"],
        "startWeights": [float(value) for value in station(vertices, weights, 0.0)[0]],
        "midWeights": [float(value) for value in station(vertices, weights, 100.0)[0]],
        "endWeights": [float(value) for value in station(vertices, weights, 200.0)[0]],
        "summary": summary(weights),
        "aloneFirst": [float(value) for value in alone[0]],
        "aloneSummary": summary(alone),
        "aloneInfo": alone_info,
    }

elif scenario == "minor":
    # Bone 2 touches the bar with five vertices, under the eight an anchor needs:
    # it is no anchor, and its vertices are still pinned to it.
    vertices, _stations = bar(step=10.0)
    bone_vertices, labels = bone_cloud(TWO)
    bone_vertices = np.vstack([bone_vertices, np.asarray([[60.0, 0.0, 2.9]])])
    labels = np.concatenate([labels, np.asarray([2], dtype=np.int64)])
    weights, info = attach.anchor_weights(vertices, bone_vertices, labels, 3, fallback=(0, 1))
    distance, label, _index = attach.nearest_contact(vertices, bone_vertices, labels)
    contact = np.isfinite(distance)
    touching = np.flatnonzero(contact)
    stuck = touching[np.isclose(vertices[touching, 0], 60.0)]
    free = np.flatnonzero(~contact & np.isclose(vertices[:, 0], 60.0))
    scenario_report = {
        "contactCounts": {str(int(bone)): int(np.count_nonzero(contact & (label == bone)))
                          for bone in np.unique(label[contact])},
        "stuckWeights": [[float(value) for value in weights[row]] for row in stuck],
        "stuckCount": int(len(stuck)),
        "freeAtStation": [[float(value) for value in weights[row]] for row in free],
        "nextWeights": [float(value) for value in station(vertices, weights, 70.0)[0]],
        "anchorBones": [anchor["bone"] for anchor in info["anchors"]],
        "origin": info["origin"],
        "insertion": info["insertion"],
        "summary": summary(weights),
    }

elif scenario == "pose":
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud(THREE)
    weights, _info = attach.anchor_weights(vertices, bone_vertices, labels, 3, fallback=(0, 1))
    distance, label, index = attach.nearest_contact(vertices, bone_vertices, labels)
    contact = np.isfinite(distance)

    theta = math.radians(40.0)
    cos, sin = math.cos(theta), math.sin(theta)
    rotation = np.asarray([[cos, 0.0, sin], [0.0, 1.0, 0.0], [-sin, 0.0, cos]])
    pivot = np.asarray([200.0, 0.0, 0.0])
    matrix = np.eye(4)
    matrix[:3, :3] = rotation
    matrix[:3, 3] = np.asarray([50.0, 0.0, 0.0]) + pivot - rotation @ pivot
    identity = np.eye(4)
    matrices = np.stack([identity, matrix, identity])   # plate A and the middle plate stay

    homogeneous = np.hstack([vertices, np.ones((len(vertices), 1))])

    def lbs(blend, transforms):
        posed = np.zeros_like(vertices)
        for column, transform in enumerate(transforms):
            posed += blend[:, column][:, None] * (homogeneous @ transform[:3, :].T)
        return posed

    posed = lbs(weights, matrices)
    posed_bones = bone_vertices.copy()
    moved = labels == 1
    posed_bones[moved] = (np.hstack([bone_vertices[moved], np.ones((int(moved.sum()), 1))])
                          @ matrix[:3, :].T)
    drift, per_vertex = attach.attachment_drift(vertices, posed, bone_vertices, posed_bones,
                                                distance, index)

    # The plain two-segment distance blend of v2: each vertex split between the
    # two plates by its distance to them, 100 mm of radius, power 2.
    centres = [plate(-0.5).mean(axis=0), plate(200.5).mean(axis=0)]
    gaps = np.column_stack([np.linalg.norm(vertices - centre, axis=1) for centre in centres])
    falloff = np.maximum(gaps / 100.0, 0.35) ** -2.0
    plain = falloff / falloff.sum(axis=1)[:, None]
    plain_posed = lbs(plain, matrices[[0, 1]])
    plain_drift, plain_per_vertex = attach.attachment_drift(
        vertices, plain_posed, bone_vertices, posed_bones, distance, index)

    middle = np.zeros(len(vertices), dtype=bool)
    touching = np.flatnonzero(contact)
    middle[touching] = labels[index[touching]] == 2
    far = np.zeros(len(vertices), dtype=bool)
    far[touching] = labels[index[touching]] == 1
    scenario_report = {
        "contactVertices": int(contact.sum()),
        "middleContactVertices": int(middle.sum()),
        "driftMax": float(drift),
        "driftMiddleMax": float(per_vertex[middle].max()),
        "plainDriftMax": float(plain_drift),
        "plainDriftMiddleMax": float(plain_per_vertex[middle].max()),
        "poseMovedMm": float(np.linalg.norm(posed[far] - vertices[far], axis=1).max()),
    }

elif scenario == "pin":
    # A thigh-like bar: the pelvis touches one end, the shank the other, and the
    # belly rides the binding's own thigh/shank blend (columns 1 and 2).
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud([(-0.5, 0), (200.5, 2)])
    belly = np.zeros((len(vertices), 3), dtype=float)
    belly[:, 1] = 0.6
    belly[:, 2] = 0.4
    weights, info = attach.anchor_weights(
        vertices, bone_vertices, labels, 3, fallback=(1, 2),
        belly=belly, trunk_rank=(0, 1, 2))
    narrow, narrow_info = attach.anchor_weights(
        vertices, bone_vertices, labels, 3, fallback=(1, 2),
        belly=belly, falloff_mm=20.0, trunk_rank=(0, 1, 2))
    distance, label, _index = attach.nearest_contact(vertices, bone_vertices, labels)
    contact = np.isfinite(distance)
    touching = np.flatnonzero(contact)
    marks = (0, 22, 42, 62, 100, 200)
    scenario_report = {
        "contactVertices": int(contact.sum()),
        "contactLabels": sorted(int(value) for value in np.unique(label[contact])),
        "contactOneHotMax": float(np.abs(weights[touching] - np.eye(3)[label[touching]]).max()),
        "bellyRow": [float(value) for value in belly[0]],
        "rows": {str(x): [float(value) for value in station(vertices, weights, x)[0]] for x in marks},
        "spread": float(max(spread(vertices, weights, x) for x in marks)),
        "narrowRows": {str(x): [float(value) for value in station(vertices, narrow, x)[0]]
                       for x in (12, 22)},
        "summary": summary(weights),
        "info": info,
        "narrowInfo": {"mode": narrow_info["mode"], "falloffMm": narrow_info["falloffMm"]},
    }

elif scenario == "pinpose":
    # The same thigh-like bar, with the shank plate turned 40 degrees and moved
    # 50 mm: the pinned ends must stay on their plates.
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud([(-0.5, 0), (200.5, 2)])
    belly = np.zeros((len(vertices), 3), dtype=float)
    belly[:, 1] = 0.6
    belly[:, 2] = 0.4
    weights, _info = attach.anchor_weights(
        vertices, bone_vertices, labels, 3, fallback=(1, 2),
        belly=belly, trunk_rank=(0, 1, 2))
    distance, label, index = attach.nearest_contact(vertices, bone_vertices, labels)
    contact = np.isfinite(distance)

    theta = math.radians(40.0)
    cos, sin = math.cos(theta), math.sin(theta)
    rotation = np.asarray([[cos, 0.0, sin], [0.0, 1.0, 0.0], [-sin, 0.0, cos]])
    pivot = np.asarray([200.0, 0.0, 0.0])
    matrix = np.eye(4)
    matrix[:3, :3] = rotation
    matrix[:3, 3] = np.asarray([50.0, 0.0, 0.0]) + pivot - rotation @ pivot
    identity = np.eye(4)
    matrices = np.stack([identity, identity, matrix])   # only the shank plate turns

    homogeneous = np.hstack([vertices, np.ones((len(vertices), 1))])

    def lbs(blend, transforms):
        posed = np.zeros_like(vertices)
        for column, transform in enumerate(transforms):
            posed += blend[:, column][:, None] * (homogeneous @ transform[:3, :].T)
        return posed

    posed = lbs(weights, matrices)
    posed_bones = bone_vertices.copy()
    moved = labels == 2
    posed_bones[moved] = (np.hstack([bone_vertices[moved], np.ones((int(moved.sum()), 1))])
                          @ matrix[:3, :].T)
    drift, per_vertex = attach.attachment_drift(vertices, posed, bone_vertices, posed_bones,
                                                distance, index)
    touching = np.flatnonzero(contact)
    # Only the belly itself: farther than the 40 mm falloff from either footprint.
    belly_rows = np.flatnonzero(~contact & (vertices[:, 0] >= 42) & (vertices[:, 0] <= 158))
    on_shank = np.zeros(len(vertices), dtype=bool)
    on_shank[touching] = labels[index[touching]] == 2
    scenario_report = {
        "contactVertices": int(contact.sum()),
        "driftMax": float(drift),
        "driftTouchingMax": float(per_vertex[touching].max()),
        "bellyVertices": int(len(belly_rows)),
        "bellyBones": sorted(int(value) for value in np.flatnonzero(weights[belly_rows].sum(axis=0))),
        "bellyPelvisMax": float(weights[belly_rows, 0].max()),
        "movedMm": float(np.linalg.norm(posed[on_shank] - vertices[on_shank], axis=1).max()),
        "summary": summary(weights),
    }

elif scenario == "order":
    # The two ends in anatomical order, whatever way the path axis runs. The
    # arm reads forearm -> trunk along the path; the leg reads shank -> pelvis.
    vertices, _stations = bar()
    arm_vertices, arm_labels = bone_cloud([(-0.5, 0), (200.5, 1)])   # 0 forearm, 1 upperArm
    _arm, arm_info = attach.anchor_weights(
        vertices, arm_vertices, arm_labels, 2, fallback=(0, 1), trunk_rank=(2, 1))
    _path, path_info = attach.anchor_weights(
        vertices, arm_vertices, arm_labels, 2, fallback=(0, 1))
    leg_vertices, leg_labels = bone_cloud([(-0.5, 0), (200.5, 2)])   # 0 shank, 1 thigh, 2 pelvis
    _leg, leg_info = attach.anchor_weights(
        vertices, leg_vertices, leg_labels, 3, fallback=(1, 2), trunk_rank=(2, 1, 0))
    scenario_report = {
        "armAnchors": [anchor["bone"] for anchor in arm_info["anchors"]],
        "armOrigin": arm_info["origin"],
        "armInsertion": arm_info["insertion"],
        "pathOrigin": path_info["origin"],
        "pathInsertion": path_info["insertion"],
        "legAnchors": [anchor["bone"] for anchor in leg_info["anchors"]],
        "legOrigin": leg_info["origin"],
        "legInsertion": leg_info["insertion"],
    }

elif scenario == "pinold":
    vertices, stations = bar(step=25.0)
    bone_vertices, labels = bone_cloud(TWO)
    weights, info = attach.anchor_weights(vertices, bone_vertices, labels, 2, fallback=(0, 1))
    scenario_report = {
        "rows": [[float(value) for value in weights[np.isclose(vertices[:, 0], x)][0]]
                 for x in stations],
        "spread": float(max(spread(vertices, weights, x) for x in stations)),
        "mode": info["mode"],
        "falloffMm": info["falloffMm"],
    }

elif scenario == "stable":
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud(THREE)
    first, first_info = attach.anchor_weights(vertices, bone_vertices, labels, 3, fallback=(0, 1))
    second, second_info = attach.anchor_weights(vertices, bone_vertices, labels, 3, fallback=(0, 1))
    scenario_report = {
        "identical": bool(np.array_equal(first, second)),
        "infoIdentical": json.dumps(first_info, sort_keys=True) == json.dumps(second_info, sort_keys=True),
    }

elif scenario == "invalid":
    vertices, _stations = bar()
    bone_vertices, labels = bone_cloud(TWO)
    messages = {}

    def attempt(name, call):
        try:
            call()
            messages[name] = ""
        except ValueError as exc:
            messages[name] = str(exc)

    attempt("boneCount", lambda: attach.anchor_weights(vertices, bone_vertices, labels, 0))
    attempt("boneCountFraction", lambda: attach.anchor_weights(vertices, bone_vertices, labels, 2.5))
    attempt("labels", lambda: attach.anchor_weights(vertices, bone_vertices, labels[:3], 2))
    attempt("points", lambda: attach.nearest_contact(np.zeros(4), bone_vertices, labels))
    attempt("reach", lambda: attach.nearest_contact(vertices, bone_vertices, labels, 0.0))
    attempt("fallback", lambda: attach.anchor_weights(vertices, bone_vertices, labels, 2, fallback=(0, 5)))
    attempt("belly", lambda: attach.anchor_weights(
        vertices, bone_vertices, labels, 2, fallback=(0, 1),
        belly=np.zeros((len(vertices), 3))))
    attempt("falloff", lambda: attach.anchor_weights(
        vertices, bone_vertices, labels, 2, fallback=(0, 1),
        belly=np.zeros((len(vertices), 2)), falloff_mm=0.0))
    attempt("trunkRank", lambda: attach.anchor_weights(
        vertices, bone_vertices, labels, 2, fallback=(0, 1), trunk_rank=(0,)))
    attempt("drift", lambda: attach.attachment_drift(
        vertices, vertices[:-1], bone_vertices, bone_vertices,
        np.zeros(len(vertices)), np.zeros(len(vertices), dtype=int)))
    scenario_report = {"messages": messages}

else:
    raise SystemExit("unknown scenario " + scenario)

print(json.dumps(scenario_report))