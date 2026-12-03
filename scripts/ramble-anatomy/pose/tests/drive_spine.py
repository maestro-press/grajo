# SPDX-License-Identifier: GPL-3.0-or-later
"""Drive spine.py from the JS tests: one scenario per run, one JSON report out.

Run as ``python3 -I drive_spine.py <scenario>``; the scenario names are the
branches below. The module beside this folder is on the path, so nothing outside
pose/ has to import it: a test only spawns this file and reads the JSON it
prints.
"""

import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import spine  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)

scenario = sys.argv[1]

JOINTS = 25
TRUNK_INDICES = [spine.JOINTS_UP.index(name) for name in spine.TRUNK_JOINTS]
T1 = spine.VERTEBRAE_UP.index("T1")
C1 = spine.VERTEBRAE_UP.index("C1")
HEAD = 24
SKULL_PIVOT = 24


def straight():
    """A straight vertical spine: 25 pivots 20 mm apart, the lowest at Z = 20."""
    return np.array([[0.0, 0.0, 20.0 * (index + 1)] for index in range(JOINTS)])


def rest_spine():
    return {"pivots": straight(), "shoulderMid": np.array([0.0, 0.0, 400.0])}


def posed(matrix, point):
    return matrix[:3, :3] @ np.asarray(point, dtype=float) + matrix[:3, 3]


def ray_point(degrees, radius=400.0):
    angle = math.radians(degrees)
    return np.array([radius * math.cos(angle), 0.0, radius * math.sin(angle)])


def trunk_chain(total, base=None, pivots=None):
    angles = np.zeros(JOINTS)
    angles[TRUNK_INDICES] = spine.share_angle(total, spine.TRUNK_JOINTS)
    return spine.spine_chain(np.eye(4) if base is None else base,
                             straight() if pivots is None else pivots, angles)


def raised(call):
    try:
        call()
    except ValueError as error:
        return {"raised": True, "message": str(error)}
    return {"raised": False, "message": ""}


report = {}

if scenario == "rom":
    report = {
        "count": len(spine.ROM_DEG),
        "rom": {name: float(degrees) for name, degrees in spine.ROM_DEG.items()},
        "order": list(spine.ROM_DEG),
        "joinOrder": list(spine.JOINTS_UP),
        "vertebrae": list(spine.VERTEBRAE_UP),
        "trunk": list(spine.TRUNK_JOINTS),
        "neck": list(spine.NECK_JOINTS),
    }

elif scenario == "share":
    total = math.radians(37.0)
    shares = spine.share_angle(total, spine.TRUNK_JOINTS)
    weight = sum(float(spine.ROM_DEG[name]) for name in spine.TRUNK_JOINTS)
    neck = spine.share_angle(math.radians(60.0), spine.NECK_JOINTS)
    report = {
        "total": total,
        "sum": float(sum(shares)),
        "shares": {name: value for name, value in zip(spine.TRUNK_JOINTS, shares)},
        "ratios": [value / (total * float(spine.ROM_DEG[name]) / weight)
                   for name, value in zip(spine.TRUNK_JOINTS, shares)],
        "zero": list(spine.share_angle(0.0, spine.JOINTS_UP)),
        "neckSum": float(sum(neck)),
        "neckTotal": math.radians(60.0),
        "allSums": float(sum(spine.share_angle(total, spine.JOINTS_UP))),
        "unknown": raised(lambda: spine.share_angle(0.1, ["C0-C1", "C1-L2"])),
        "empty": raised(lambda: spine.share_angle(0.1, [])),
    }

elif scenario == "chain":
    pivots = straight()
    zero_chain = spine.spine_chain(np.eye(4), pivots, np.zeros(JOINTS))
    rng = np.random.default_rng(7)
    angles = rng.uniform(-0.3, 0.3, JOINTS)
    chain = spine.spine_chain(np.eye(4), pivots, angles)
    orientation = spine.chain_orientation(chain)
    rigid = []
    for matrix in chain:
        linear = matrix[:3, :3]
        rigid.append({
            "orthonormal": float(np.max(np.abs(linear.T @ linear - np.eye(3)))),
            "det": float(np.linalg.det(linear)),
            "bottomRow": [float(value) for value in matrix[3]],
            "yRow": [float(value) for value in matrix[1, :3]],
            "yColumn": [float(value) for value in matrix[:3, 1]],
            "yTranslation": float(matrix[1, 3]),
        })
    pivot = np.array([3.0, -7.0, 60.0])
    report = {
        "zeroIdentities": float(max(np.max(np.abs(matrix - np.eye(4))) for matrix in zero_chain)),
        "zeroOrientationMax": float(np.max(np.abs(spine.chain_orientation(zero_chain)))),
        "orientations": [float(value) for value in orientation],
        "sums": [float(value) for value in np.cumsum(angles)],
        "baseOrientation": float(spine.chain_orientation(np.eye(4).reshape(1, 4, 4))[0]),
        "rigid": rigid,
        "pivotMovedMm": float(np.linalg.norm(posed(spine.rotation_about(pivot, 0.4), pivot) - pivot)),
        "zeroPivotMovedMm": float(np.linalg.norm(posed(spine.rotation_about(pivot, 0.0), pivot) - pivot)),
    }

elif scenario == "bend":
    chain = trunk_chain(math.radians(40.0))
    orientation = spine.chain_orientation(chain)
    report = {
        "degrees": [math.degrees(value) for value in orientation],
        "t1": T1,
        "head": HEAD,
        "total": 40.0,
        "baseOrientationDeg": 0.0,
    }

elif scenario == "head":
    rest = rest_spine()
    pivots = straight()
    rows = []
    for pelvis_deg in (-10.0, 0.0, 15.0):
        pelvis = math.radians(pelvis_deg)
        base = spine.rotation_about(np.zeros(3), pelvis)
        torso = math.radians(20.0)
        target = posed(trunk_chain(torso - pelvis, base, pivots)[T1], rest["shoulderMid"])
        for head_deg in (-30.0, 0.0, 55.0):
            pose = spine.pose_spine(rest, base, pelvis, torso, math.radians(head_deg),
                                    target, np.zeros(3))
            chain = pose["matrices"]
            viaC1 = posed(chain[C1], pivots[SKULL_PIVOT])
            viaHead = posed(chain[HEAD], pivots[SKULL_PIVOT])
            rows.append({
                "pelvisDeg": pelvis_deg,
                "headDeg": head_deg,
                "headOrientationDeg": math.degrees(spine.chain_orientation(chain)[HEAD]),
                "trunkTotalDeg": pose["trunkTotalDeg"],
                "neckTotalDeg": pose["neckTotalDeg"],
                "fitResidualDeg": pose["fitResidualDeg"],
                "shoulderErrorMm": pose["shoulderErrorMm"],
                "jointNames": list(pose["jointDeg"]),
                "jointDegrees": [pose["jointDeg"][name] for name in spine.JOINTS_UP],
                "sumDeg": float(sum(pose["jointDeg"].values())),
                "pivotSplitMm": float(np.linalg.norm(viaC1 - viaHead)),
                "pivot": [float(value) for value in viaHead],
                "matrixShape": list(chain.shape),
            })
    report = {"rows": rows}

elif scenario == "skull":
    pivots = straight()
    base = spine.rotation_about(np.zeros(3), math.radians(8.0))
    neck_total = math.radians(-15.0)
    angles = np.zeros(JOINTS)
    angles[TRUNK_INDICES] = spine.share_angle(math.radians(25.0), spine.TRUNK_JOINTS)
    angles[list(spine.NECK_INDICES)] = spine.share_angle(neck_total, spine.NECK_JOINTS)
    rows = []
    for skull_deg in (-40.0, 0.0, 65.0, 120.0):
        turned = angles.copy()
        turned[SKULL_PIVOT] = math.radians(skull_deg)
        chain = spine.spine_chain(base, pivots, turned)
        viaC1 = posed(chain[C1], pivots[SKULL_PIVOT])
        viaHead = posed(chain[HEAD], pivots[SKULL_PIVOT])
        rows.append({
            "skullDeg": skull_deg,
            "splitMm": float(np.linalg.norm(viaC1 - viaHead)),
            "pivot": [float(value) for value in viaHead],
            "headOrientationDeg": math.degrees(spine.chain_orientation(chain)[HEAD]),
            "c1OrientationDeg": math.degrees(spine.chain_orientation(chain)[C1]),
        })
    report = {"rows": rows}

elif scenario == "fit":
    rest = rest_spine()
    fits = []
    for target_deg in (70.0, 80.0, 90.0, 100.0, 110.0):
        target = ray_point(target_deg)
        total, residual = spine.fit_trunk_angle(np.eye(4), straight(), TRUNK_INDICES,
                                                rest["shoulderMid"], target, np.zeros(3), 0.0)
        placed = posed(trunk_chain(total)[T1], rest["shoulderMid"])
        left = placed - np.zeros(3)
        direction = math.atan2(float(left[2]), float(left[0]))
        error = (direction - math.radians(target_deg) + math.pi) % (2.0 * math.pi) - math.pi
        fits.append({
            "targetDeg": target_deg,
            "totalDeg": math.degrees(total),
            "residualRad": float(residual),
            "directionErrorRad": float(error),
            "distanceMm": float(np.hypot(float(left[0]), float(left[2]))),
        })
    fallback = spine.fit_trunk_angle(np.eye(4), straight(), TRUNK_INDICES,
                                     rest["shoulderMid"], ray_point(-90.0), np.zeros(3), 0.0)
    report = {"fits": fits, "fallbackTotalDeg": math.degrees(fallback[0]),
              "fallbackResidualRad": float(fallback[1])}

elif scenario == "errors":
    rest = rest_spine()
    target = ray_point(90.0)
    report = {
        "base": raised(lambda: spine.spine_chain(np.eye(3), straight(), np.zeros(JOINTS))),
        "pivots": raised(lambda: spine.spine_chain(np.eye(4), np.zeros((24, 3)), np.zeros(JOINTS))),
        "angles": raised(lambda: spine.spine_chain(np.eye(4), straight(), np.zeros(24))),
        "pivot": raised(lambda: spine.rotation_about([0.0, 0.0], 0.1)),
        "pelvis": raised(lambda: spine.pose_spine(rest, np.eye(3), 0.0, 0.0, 0.0, target, np.zeros(3))),
        "rest": raised(lambda: spine.pose_spine({"pivots": straight()}, np.eye(4), 0.0, 0.0, 0.0,
                                                target, np.zeros(3))),
        "shoulder": raised(lambda: spine.fit_trunk_angle(np.eye(4), straight(), TRUNK_INDICES,
                                                         np.zeros(2), target, np.zeros(3), 0.0)),
        "indexOrder": raised(lambda: spine.fit_trunk_angle(np.eye(4), straight(),
                                                           TRUNK_INDICES[::-1],
                                                           rest["shoulderMid"], target, np.zeros(3), 0.0)),
    }

else:
    raise SystemExit("unknown scenario " + scenario)

print(json.dumps(report))