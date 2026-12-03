# SPDX-License-Identifier: GPL-3.0-or-later
"""Spine kinematics: one joint per vertebral interspace, moved by real mobility.

The v2 figure turns the whole torso and the whole neck as single rigid pieces, so
a turning head carries the cervical vertebrae with the torso and they end up
sticking out of the back of the neck instead of running up to the skull. Here
every interspace from L5-S1 to C0-C1 is its own joint, and a trunk or neck angle
handed to this module is shared across those joints in proportion to the
published flexion-extension range of each interspace (:data:`ROM_DEG`,
:func:`share_angle`).

Source of the ranges: White AA, Panjabi MM, *Clinical Biomechanics of the
Spine*, 2nd ed., Lippincott 1990, Table 2-4. The same table is printed as
Table 7-1 in the Clinical Gate chapter "Biomechanics of the Spinal Motion
Segment", which is where these values were read. Each number is the combined
flexion-extension range of one interspace in degrees: a population
representative midpoint of the cited limits, not one body's own range.

Frame: side view, X forward, Y toward the viewer, Z up, millimetres. Every joint
turns about the lateral Y axis with the rotation convention of
``bpy_pose.bone_transform``: a vector (dx, dz) maps to
(dx*cos - dz*sin, dx*sin + dz*cos), and Y is unchanged. Angles are radians
inside the functions; degrees appear only in :data:`ROM_DEG` and in report
fields named ``...Deg``.

The chain runs bottom to top: joint ``j`` sits BELOW vertebra ``j`` of
:data:`VERTEBRAE_UP` for ``j < 24``, and joint 24 (C0-C1) sits between the atlas
and the skull. Nothing here holds module state; every function is a pure
function of its arguments.
"""

import math

import numpy as np

#: Combined flexion-extension range per interspace, degrees, bottom to top.
#: White AA, Panjabi MM, Clinical Biomechanics of the Spine, 2nd ed.,
#: Lippincott 1990, Table 2-4 (also Table 7-1 of the Clinical Gate chapter
#: "Biomechanics of the Spinal Motion Segment"): population representative
#: midpoints, not one body's own ranges. The order matches :data:`JOINTS_UP`.
ROM_DEG = {
    "L5-S1": 17,
    "L4-L5": 16,
    "L3-L4": 15,
    "L2-L3": 14,
    "L1-L2": 12,
    "T12-L1": 12,
    "T11-T12": 12,
    "T10-T11": 9,
    "T9-T10": 6,
    "T8-T9": 6,
    "T7-T8": 6,
    "T6-T7": 5,
    "T5-T6": 4,
    "T4-T5": 4,
    "T3-T4": 4,
    "T2-T3": 4,
    "T1-T2": 4,
    "C7-T1": 9,
    "C6-C7": 17,
    "C5-C6": 20,
    "C4-C5": 20,
    "C3-C4": 15,
    "C2-C3": 10,
    "C1-C2": 20,
    "C0-C1": 25,
}

#: The 24 vertebrae, bottom to top.
VERTEBRAE_UP = (
    "L5", "L4", "L3", "L2", "L1",
    "T12", "T11", "T10", "T9", "T8", "T7", "T6", "T5", "T4", "T3", "T2", "T1",
    "C7", "C6", "C5", "C4", "C3", "C2", "C1",
)

#: The 25 interspaces, bottom to top: joint ``j`` below vertebra ``j``, and
#: C0-C1 (joint 24) between the atlas and the skull.
JOINTS_UP = (
    "L5-S1", "L4-L5", "L3-L4", "L2-L3", "L1-L2",
    "T12-L1", "T11-T12", "T10-T11", "T9-T10", "T8-T9", "T7-T8", "T6-T7",
    "T5-T6", "T4-T5", "T3-T4", "T2-T3", "T1-T2",
    "C7-T1", "C6-C7", "C5-C6", "C4-C5", "C3-C4", "C2-C3", "C1-C2", "C0-C1",
)

#: The 17 trunk interspaces, L5-S1 up to T1-T2.
TRUNK_JOINTS = JOINTS_UP[:17]
#: The 8 neck interspaces, C7-T1 up to C0-C1.
NECK_JOINTS = JOINTS_UP[17:]

#: Where :data:`TRUNK_JOINTS` and :data:`NECK_JOINTS` sit in :data:`JOINTS_UP`.
TRUNK_INDICES = tuple(JOINTS_UP.index(name) for name in TRUNK_JOINTS)
NECK_INDICES = tuple(JOINTS_UP.index(name) for name in NECK_JOINTS)

#: Number of joints, vertebrae and chain entries (the skull included).
JOINT_COUNT = len(JOINTS_UP)
#: The vertebra the trunk fit carries by default: its transform places the
#: shoulder. A caller whose shoulder girdle rides another vertebra (T4, the
#: sternal angle) passes that vertebra's index as ``carrier_index``.
T1_INDEX = VERTEBRAE_UP.index("T1")
#: The chain entry of the skull, one past the last vertebra.
HEAD_INDEX = len(VERTEBRAE_UP)

#: Step of the trunk fit's coarse scan, radians.
SCAN_STEP_RAD = math.radians(1.0)
#: Half the span of that scan around the start angle, radians.
SCAN_HALF_SPAN_RAD = math.radians(170.0)
#: Bisection stops when the bracket is narrower than this, radians.
BISECTION_TOLERANCE_RAD = 1e-9
#: A vector shorter than this has no (X, Z) direction, millimetres.
MIN_DIRECTION_MM = 1e-9


# -- input validation -----------------------------------------------------


def _array(value, name, shape):
    """``value`` as a finite float array of exactly ``shape``."""
    try:
        array = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError):
        raise ValueError("%s must be a numeric array" % (name,))
    if array.shape != tuple(shape):
        raise ValueError("%s must have shape %s, got %s" % (name, tuple(shape), array.shape))
    if not np.all(np.isfinite(array)):
        raise ValueError("%s holds a non-finite value" % (name,))
    return array


def _stack(value, name):
    """``value`` as a finite (N, 4, 4) float array."""
    try:
        array = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError):
        raise ValueError("%s must be a numeric array" % (name,))
    if array.ndim != 3 or array.shape[1:] != (4, 4):
        raise ValueError("%s must have shape (N, 4, 4), got %s" % (name, array.shape))
    if not np.all(np.isfinite(array)):
        raise ValueError("%s holds a non-finite value" % (name,))
    return array


def _number(value, name):
    """``value`` as a finite float."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError("%s must be a number, got %r" % (name, value))
    if not math.isfinite(number):
        raise ValueError("%s is not finite" % (name,))
    return number


def _joint_indices(values, name, expected):
    """Joint indices in :data:`JOINTS_UP` order, all distinct and in range."""
    try:
        items = list(values)
    except TypeError:
        raise ValueError("%s must be a sequence of joint indices" % (name,))
    if len(items) != expected:
        raise ValueError("%s must name %d joints, got %d" % (name, expected, len(items)))
    numbers = []
    for item in items:
        if isinstance(item, bool) or not isinstance(item, (int, np.integer)):
            raise ValueError("%s must hold joint indices, got %r" % (name, item))
        index = int(item)
        if index < 0 or index >= JOINT_COUNT:
            raise ValueError("%s holds joint index %d outside 0..%d" % (name, index, JOINT_COUNT - 1))
        numbers.append(index)
    if len(set(numbers)) != len(numbers):
        raise ValueError("%s names a joint twice" % (name,))
    if numbers != sorted(numbers):
        raise ValueError("%s is not in JOINTS_UP order" % (name,))
    return tuple(numbers)


def _carrier_index(value, name="carrier_index"):
    """``value`` as the index of one of the 24 vertebrae."""
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)):
        raise ValueError("%s must be a vertebra index, got %r" % (name, value))
    index = int(value)
    if index < 0 or index >= len(VERTEBRAE_UP):
        raise ValueError(
            "%s must be a vertebra index in 0..%d, got %d" % (name, len(VERTEBRAE_UP) - 1, index)
        )
    return index


def _direction_xz(vector, name):
    """Angle of a vector's (X, Z) part, in the joints' own rotation sense."""
    forward = float(vector[0])
    up = float(vector[2])
    if math.hypot(forward, up) <= MIN_DIRECTION_MM:
        raise ValueError("%s has no (X, Z) direction" % (name,))
    return math.atan2(up, forward)


def _wrap_rad(angle):
    """An angle folded into [-pi, pi)."""
    return (float(angle) + math.pi) % (2.0 * math.pi) - math.pi


def _apply(matrix, point):
    """Carry ``point`` by a 4x4 transform."""
    return matrix[:3, :3] @ point + matrix[:3, 3]


# -- joints ---------------------------------------------------------------


def share_angle(total_rad, joint_names):
    """Split a total joint angle over joints by their ranges.

    Each joint gets ``total * ROM_DEG[name] / sum(ROM_DEG[names])``, so the
    shares add up to ``total`` to float precision and are proportional to the
    cited flexion-extension ranges: the mobile lower neck and lumbar interspaces
    move more than a stiff thoracic one for the same trunk or neck angle.

    ``joint_names`` is any sequence of interspace names (:data:`TRUNK_JOINTS`
    and :data:`NECK_JOINTS` are the two the figure uses). An unknown interspace
    or an empty list is an error.
    """
    total = _number(total_rad, "total_rad")
    try:
        names = [str(name) for name in joint_names]
    except TypeError:
        raise ValueError("joint_names must be a sequence of interspace names")
    if not names:
        raise ValueError("joint_names is empty: there is no joint to share the angle over")
    unknown = [name for name in names if name not in ROM_DEG]
    if unknown:
        raise ValueError("joint_names names an unknown interspace: %s" % (", ".join(unknown),))
    share_total = sum(float(ROM_DEG[name]) for name in names)
    return [total * float(ROM_DEG[name]) / share_total for name in names]


def rotation_about(pivot, angle):
    """4x4 rotation by ``angle`` about the line through ``pivot`` along Y.

    The (X, Z) convention is ``bpy_pose.bone_transform``'s: a vector (dx, dz)
    maps to (dx*cos - dz*sin, dx*sin + dz*cos). Y is untouched, and the pivot
    itself is a fixed point.
    """
    point = _array(pivot, "pivot", (3,))
    radians = _number(angle, "angle")
    cos, sin = math.cos(radians), math.sin(radians)
    matrix = np.eye(4, dtype=np.float64)
    matrix[:3, :3] = ((cos, 0.0, -sin), (0.0, 1.0, 0.0), (sin, 0.0, cos))
    matrix[:3, 3] = point - matrix[:3, :3] @ point
    return matrix


def spine_chain(base, pivots, angles):
    """Every vertebra's 4x4 transform, plus the skull's, up a bent spine.

    ``base`` is the pelvis/sacrum transform, ``pivots`` the (25, 3) REST joint
    points in :data:`JOINTS_UP` order and ``angles`` the 25 joint angles in the
    same order. Entry ``k < 24`` is the transform of vertebra
    ``VERTEBRAE_UP[k]``, ``base @ R_0 @ ... @ R_k``; entry 24 is the skull,
    ``(the C1 transform) @ R_24``, so the skull turns about the C0-C1 pivot.
    """
    base_matrix = _array(base, "base", (4, 4))
    rest_pivots = _array(pivots, "pivots", (JOINT_COUNT, 3))
    joint_angles = _array(angles, "angles", (JOINT_COUNT,))
    chain = np.empty((JOINT_COUNT, 4, 4), dtype=np.float64)
    running = base_matrix
    for index in range(JOINT_COUNT):
        running = running @ rotation_about(rest_pivots[index], joint_angles[index])
        chain[index] = running
    return chain


def chain_orientation(matrices):
    """In-plane orientation angle (radians) of each 4x4 in ``matrices``.

    ``atan2(M[2, 0], M[0, 0])``, the same sense the joints turn in, so an
    orientation difference is the angle a body part has been turned by.
    """
    stack = _stack(matrices, "matrices")
    return np.arctan2(stack[:, 2, 0], stack[:, 0, 0])


# -- fitting the trunk to the figure --------------------------------------


def fit_trunk_angle(
    base, pivots, trunk_indices, point_rest, target_point, origin_posed, start_rad, carrier_index=T1_INDEX
):
    """Total trunk flexion angle that puts ``point_rest`` on the target ray.

    The total is shared over :data:`TRUNK_JOINTS` with :func:`share_angle` and
    the neck joints are held at zero, so the fit only sees the trunk.
    ``point_rest`` is a rest point carried by one vertebra — the shoulder, by
    default on T1 — ``origin_posed`` the posed point the ray leaves from and
    ``target_point`` a point the ray passes through. ``carrier_index`` names
    the vertebra that carries ``point_rest``: T1 by default, and T4 when the
    shoulder girdle rides the fourth thoracic vertebra.

    The direction error (wrapped to [-pi, pi]) is scanned over
    ``[start - 170 deg, start + 170 deg]`` in one degree steps; the sign change
    nearest ``start_rad`` is bisected down to 1e-9 rad. With no sign change the
    angle with the smallest absolute error is returned instead.

    Returns ``(total_rad, residual_rad)``, the residual being the signed
    direction error left at the returned total.
    """
    base_matrix = _array(base, "base", (4, 4))
    rest_pivots = _array(pivots, "pivots", (JOINT_COUNT, 3))
    indices = _joint_indices(trunk_indices, "trunk_indices", len(TRUNK_JOINTS))
    carrier = _carrier_index(carrier_index)
    carried = _array(point_rest, "point_rest", (3,))
    target = _array(target_point, "target_point", (3,))
    origin = _array(origin_posed, "origin_posed", (3,))
    start = _number(start_rad, "start_rad")
    target_direction = _direction_xz(target - origin, "target_point")
    slot = np.asarray(indices, dtype=np.intp)

    def error(total):
        angles = np.zeros(JOINT_COUNT, dtype=np.float64)
        angles[slot] = share_angle(total, TRUNK_JOINTS)
        posed = _apply(spine_chain(base_matrix, rest_pivots, angles)[carrier], carried)
        return _wrap_rad(_direction_xz(posed - origin, "point_rest") - target_direction)

    samples = start + np.arange(
        -int(round(SCAN_HALF_SPAN_RAD / SCAN_STEP_RAD)),
        int(round(SCAN_HALF_SPAN_RAD / SCAN_STEP_RAD)) + 1,
        dtype=np.float64,
    ) * SCAN_STEP_RAD
    errors = [error(value) for value in samples]

    bracket = None
    bracket_gap = None
    for index in range(len(samples) - 1):
        left, right = errors[index], errors[index + 1]
        if left * right > 0.0:
            continue
        # A wrapped error jumps by nearly 2*pi where the direction crosses the
        # branch cut; that is not a crossing of the target direction.
        if abs(left - right) > math.pi:
            continue
        gap = abs(0.5 * (samples[index] + samples[index + 1]) - start)
        if bracket_gap is None or gap < bracket_gap:
            bracket_gap, bracket = gap, index

    if bracket is None:
        best = int(np.argmin(np.abs(np.asarray(errors))))
        return float(samples[best]), float(errors[best])

    low, high = float(samples[bracket]), float(samples[bracket + 1])
    low_error = errors[bracket]
    while high - low > BISECTION_TOLERANCE_RAD:
        middle = 0.5 * (low + high)
        middle_error = error(middle)
        if middle_error == 0.0:
            low = high = middle
            break
        if (low_error <= 0.0) == (middle_error <= 0.0):
            low, low_error = middle, middle_error
        else:
            high = middle
    total = 0.5 * (low + high)
    return total, error(total)


def pose_spine(
    rest, pelvis_matrix, pelvis_theta, torso_theta, head_theta, shoulder_target, origin_posed,
    carrier_index=T1_INDEX,
):
    """Pose the whole spine: the pipeline's one entry point.

    ``rest`` is ``{"pivots": (25, 3) rest joint points in JOINTS_UP order,
    "shoulderMid": (3,) rest landmark}`` and ``carrier_index`` the vertebra that
    carries it (T1 by default, T4 when the shoulder girdle rides T4).
    ``pelvis_matrix`` is the pelvis/sacrum transform whose own orientation is
    ``pelvis_theta``; ``torso_theta`` and ``head_theta`` are the figure's trunk
    and head angles in the side-view frame. The trunk total is fitted so the
    posed shoulder lands on the ray from ``origin_posed`` through
    ``shoulder_target``.

    Returns a dict: ``matrices`` (25, 4, 4) as :func:`spine_chain` gives it,
    ``jointDeg`` (all 25 interspaces in degrees), ``trunkTotalDeg``,
    ``neckTotalDeg``, ``fitResidualDeg`` and ``shoulderErrorMm`` (perpendicular
    distance from the posed shoulder to the target ray's line, in X and Z).
    """
    try:
        pivots = rest["pivots"]
        shoulder_rest = rest["shoulderMid"]
    except (TypeError, KeyError):
        raise ValueError("rest must be a mapping with 'pivots' and 'shoulderMid'")
    rest_pivots = _array(pivots, "rest['pivots']", (JOINT_COUNT, 3))
    shoulder_point = _array(shoulder_rest, "rest['shoulderMid']", (3,))
    base_matrix = _array(pelvis_matrix, "pelvis_matrix", (4, 4))
    pelvis = _number(pelvis_theta, "pelvis_theta")
    torso = _number(torso_theta, "torso_theta")
    head = _number(head_theta, "head_theta")
    target = _array(shoulder_target, "shoulder_target", (3,))
    origin = _array(origin_posed, "origin_posed", (3,))
    carrier = _carrier_index(carrier_index)

    trunk_total, residual = fit_trunk_angle(
        base_matrix, rest_pivots, TRUNK_INDICES, shoulder_point, target, origin, torso - pelvis,
        carrier_index=carrier,
    )

    angles = np.zeros(JOINT_COUNT, dtype=np.float64)
    angles[list(TRUNK_INDICES)] = share_angle(trunk_total, TRUNK_JOINTS)
    trunk_orientation = pelvis + trunk_total
    neck_total = head - trunk_orientation
    angles[list(NECK_INDICES)] = share_angle(neck_total, NECK_JOINTS)

    chain = spine_chain(base_matrix, rest_pivots, angles)
    shoulder_posed = _apply(chain[carrier], shoulder_point)
    target_direction = _direction_xz(target - origin, "shoulder_target")
    offset = shoulder_posed - origin
    shoulder_error = abs(
        math.cos(target_direction) * float(offset[2]) - math.sin(target_direction) * float(offset[0])
    )

    return {
        "matrices": chain,
        "jointDeg": {name: math.degrees(float(angles[index])) for index, name in enumerate(JOINTS_UP)},
        "trunkTotalDeg": math.degrees(trunk_total),
        "neckTotalDeg": math.degrees(neck_total),
        "fitResidualDeg": math.degrees(residual),
        "shoulderErrorMm": shoulder_error,
    }