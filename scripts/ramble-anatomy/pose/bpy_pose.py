# SPDX-License-Identifier: GPL-3.0-or-later
"""Pose BodyParts3D part meshes with our own armature.

The armature is described by rig.json: one bone per entry, head and tail taken
from landmarks.json, target head and tail taken from the pose's solved joints.
Each bone is hinged about the lateral Y axis through its rest head, scaled
along its own rest axis so its tail lands on the target tail, and finally
translated so its head lands on the target head; the mesh then follows the
same joint angles figure.cjs already draws with. ``--rigid-lengths`` keeps the
bone unscaled instead — scale exactly 1.0 for every bone, so the body's own
proportions reach the mesh and ``tailErrorMm`` says how far the unscaled tail
lands from the figure's joint. On top of those rig bones the
spine adds one virtual bone per vertebra (:func:`spine_bones`), so the armature
the mesh is deformed by is the rig plus 24 vertebrae.

Skinning is linear blend skinning, and a *binding map* (``binding.json``,
``--binding``, by default the ``binding.json`` next to the rig file) says how
each drawable id is bound:

* ``rigid`` — one bone, weight exactly 1.0. A bone never bends, so a bone mesh
  must never be blended; the distance formula hands parts of the body a share of
  bones far from them (a finger part 280 mm from the hand axis, hanging beside
  the thigh at rest, used to keep half of the pelvis and the thigh and stretch
  from the hand back down to the hip).
* ``blend`` — a muscle crossing one joint. Per PART its contact footprints are
  read off the bone MESHES (:mod:`attach`): the vertices that touch a bone
  within :data:`ATTACH_REACH_MM` are pinned rigidly to it, and only the free
  belly is blended. That belly rides the two-segment distance blend of the
  binding map's own pair (:func:`belly_weights`) and fades into the nearest
  footprint's bone within :data:`ATTACH_FALLOFF_MM`, so a two-joint muscle keeps
  its belly on the segments the binding names (thigh and shank for the
  quadriceps) instead of splitting it between the two bones its ends touch (the
  pelvis and the tibia). The binding map's two adjacent segments are also the
  FALLBACK — a part with one footprint infers the other end from them — and a
  part never anchors on a limb bone of the OTHER side. The manifest names the
  two ends in anatomical order: the ``origin`` is the anchor nearer the trunk
  (:func:`trunk_ranks`), the ``insertion`` the other.
* ``all`` — the distance falloff over every bone, masked by side and gated by
  the vertex's own bone: the skin, one whole-body surface with no bone of its
  own. A vertex whose bone belongs to a limb chain keeps only that same-side
  chain plus the trunk it hangs from (:func:`skin_gate`), so skin the hand
  carries cannot also ride the pelvis and the thigh and stretch back to the hip.
  The legacy ``torso`` and ``neck`` bones take no part in this blend
  (:data:`RETIRED_SKIN_BONES`): the spine's vertebra bones carry the trunk.

The spine is a chain of its own: :func:`rest_spine` measures the 25 joint
points off the rest meshes, :func:`spine_bones` makes one ``vert-*`` bone per
vertebra, and :func:`pose_spine_bones` bends the column with ``spine.py`` and
appends those bones and matrices to the rig — the atlas' tail is the C0-C1
pivot the skull hangs from, and the skull, torso and neck bones are re-pointed
at their vertebra so nothing rides a stale rigid segment.

Which bone that is comes from the real bone MESHES, not from the bone axes: a
rigid part carries an exact segment by identity, so every rigid-bound bone
vertex of the rest pose is a sample of its bone's surface. Those samples are
hashed into 10 mm cells (:func:`voxel_hash`) and a skin vertex is labelled with
the bone of the nearest sample, found cell by cell outwards from its own cell
(:func:`bone_mesh_labels`). The axis distance only decides for a vertex with no
bone vertex within :data:`VOXEL_MAX_SHELL` cells (:func:`skin_labels`). A finger
hanging beside the thigh at rest is nearer the thigh AXIS — 85 mm of radius
against the hand's 30 — but nearer the hand's own mesh, and the mesh wins.

Weights are computed per PART, not per id, so every part of an id resolves its
own side: the segment takes the part's side (``.R`` for ``right``, ``.L`` for
``left``, and for a ``mid`` part the side its centroid falls on in the side-view
frame, Y >= 0 being the near anatomical right).

Otherwise every vertex is weighted by its distance to each candidate bone's rest
segment, w = (d / radiusMm) ** -p, normalised; ``p`` is :data:`WEIGHT_POWER` for
the skin and :data:`BLEND_WEIGHT_POWER` for the fallback of a blended muscle. An
id that the binding map does not name is an error: never a silent fall back to
the distance weights.

Each id is written as ONE ``o`` object per part, named
``<side>|<elementId>|<partName>``, so the drawing side can re-assemble parts and
keep them apart; the skin, being one surface, keeps its three per-side objects.
:func:`stray_audit` measures how far a rigid part drifts under its bone (a bone
scaled along its own axis cannot keep every vertex distance), and the manifest
records it per id and in total. For a blended muscle the manifest records the
anchors each part settled on (``anchors``, the two ends named in anatomical
order) and the largest
:func:`attach.attachment_drift` over its touching vertices (``attachmentDriftMm``,
with ``attachmentDriftWorst`` naming the id and part): a pinned vertex keeps its
distance to its bone vertex, so the number is how far the pose pulled a contact
off the bone it started on.

Two engines produce the same vertices:

* ``blender`` — a real armature, one mesh per id with vertex groups and an
  Armature modifier, read back from the evaluated depsgraph. Needs ``bpy``.
* ``numpy`` — :func:`apply_lbs` on the matrices. Runs under plain python3.

The numpy half (:func:`bone_matrices`, :func:`skin_weights`,
:func:`apply_lbs`) imports and runs without Blender. Run it here:

    python3 -I bpy_pose.py --cache DIR --vocab FILE --rig FILE \
        --landmarks FILE --pose FILE --out DIR --engine numpy

Inside Blender (everything after ``--`` is ours):

    blender -b --factory-startup --python bpy_pose.py -- ARGS

Vocabulary: ``--vocab`` takes a vocab.json style file, and ``--extra-vocab``
(repeatable) appends another such file's entries on top of it — a caller that
merges the two itself may instead hand the merged document to ``--vocab``. An
entry's ``"replaces": "<id>"`` drops that id, so the skull's own bones
(``vocab-detail.json``) can replace the merged skull mesh.

The side-view frame is X forward, Y toward the viewer (anatomical right near),
Z up, millimetres, floor at Z = 0. Work happens in it directly: millimetres
throughout, no unit scaling.
"""

import argparse
import json
import math
import os
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import attach  # noqa: E402  (after the sys.path insert: `python3 -I` drops the script directory)
import bp3d  # noqa: E402
import spine  # noqa: E402

#: Weight falloff sharpness, w = (d / radiusMm) ** -WEIGHT_POWER. Tunable, unverified.
WEIGHT_POWER = 4
#: The same exponent for the fallback blend of a muscle, over its two
#: neighbouring bones only. Tunable, unverified.
BLEND_WEIGHT_POWER = 2
#: Contact reach of a muscle footprint: a muscle vertex within this distance of a
#: bone MESH vertex touches that bone and is pinned to it. Tunable, unverified.
ATTACH_REACH_MM = 3.0
#: Touching vertices it takes to make a bone an anchor of a blended muscle, so
#: one stray vertex cannot pull a whole muscle onto a bone. Tunable, unverified.
ATTACH_MIN_CONTACT = 8
#: How near a footprint a free belly vertex must be for the pin to fade in,
#: millimetres: nearer than this and it mixes its binding blend with the
#: footprint's bone, farther it keeps the blend alone. Tunable, unverified.
ATTACH_FALLOFF_MM = 40.0
#: Trunk distance rank of a bone's base name: smaller is nearer the trunk. The
#: manifest names a muscle's trunk-nearer end its ORIGIN, whatever way the
#: part's path axis happens to run. Sides are ignored.
TRUNK_RANK = {
    "pelvis": 0,
    "torso": 0,
    "neck": 0,
    "head": 0,
    "upperArm": 1,
    "thigh": 1,
    "forearm": 2,
    "shank": 2,
    "hand": 3,
    "foot": 3,
}
#: The rank of every ``vert-*`` vertebra bone, and of a bone the table does not
#: name: neither belongs to a limb chain, so both count as trunk-side.
TRUNK_RANK_TRUNK = 0
#: The binding map read when ``--binding`` is not given, beside the rig file.
DEFAULT_BINDING_NAME = "binding.json"
#: Weights below this are dropped and the rest renormalised.
MIN_WEIGHT = 0.02
#: Floor of the distance/radius ratio, so a vertex on a bone axis stays finite.
MIN_FALLOFF = 0.35
#: A one-sided bone only reaches this far across the midline.
SIDE_BAND_MM = 15.0
#: A bone shorter than this is degenerate; it gets a 1 mm stand-in direction.
ZERO_LENGTH_MM = 1.0
#: The limb chains the skin's nearest-bone gate knows, each with the trunk bones
#: the chain hangs from: an arm's upperArm/forearm/hand from the whole spine (the
#: shoulder girdle rides the fourth thoracic vertebra, so an arm follows the
#: vertebra bones instead of a rigid torso), a leg's thigh/shank/foot from the
#: pelvis. A bone's base name is the part before its ``.R``/``.L`` suffix;
#: :data:`SPINE_TRUNK` stands for every ``vert-*`` bone the rig has.
LIMB_CHAINS = (
    (("upperArm", "forearm", "hand"), "spine"),
    (("thigh", "shank", "foot"), "pelvis"),
)
#: The trunk neighbour in :data:`LIMB_CHAINS` that means every vertebra bone.
SPINE_TRUNK = "spine"
#: Prefix of the virtual vertebra bones the spine chain adds.
SPINE_BONE_PREFIX = "vert-"
#: Rig bones the whole-body blend no longer uses: the vertebra bones carry the
#: trunk skin now, so the two legacy rigid torso bones are masked out of ``all``.
RETIRED_SKIN_BONES = ("torso", "neck")
#: The vocab-spine.json ids the 24 vertebra bones are measured from, bottom to top.
VERTEBRA_MESH_IDS = tuple("vertebra-" + name.lower() for name in spine.VERTEBRAE_UP)
#: The virtual vertebra bone each of those meshes rides, bottom to top.
SPINE_BONE_NAMES = tuple(SPINE_BONE_PREFIX + name for name in spine.VERTEBRAE_UP)
#: The sacrum mesh and the skull bone whose contact patch anchors the spine's ends.
SACRUM_ID = "sacrum"
OCCIPITAL_ID = "occipital-bone"
#: The rest meshes the spine's pivots are measured from.
SPINE_REST_IDS = VERTEBRA_MESH_IDS + (SACRUM_ID, OCCIPITAL_ID)
#: The sacrum slab whose centroid anchors L5-S1, millimetres below the sacrum's top.
#: Tunable, unverified.
SACRUM_CAP_MM = 15.0
#: How near the atlas an occipital vertex must be to count as the condyle patch.
#: Tunable, unverified.
CONDYLE_PATCH_MM = 6.0
#: The vertebra the shoulder girdle rides: the sternal angle sits at T4/T5 and the
#: scapula spans T2-T7, so one carrier keeps the girdle in one piece.
SHOULDER_CARRIER = "T4"
#: The vertebra the legacy ``torso`` bone's matrix is taken from, and the one the
#: legacy ``neck`` bone's matrix is taken from, so nothing rides a stale segment.
TORSO_CARRIER = "T6"
NECK_CARRIER = "C4"
#: Rows the atlas/occipital gap sweeps at a time (numpy only).
GAP_CHUNK_VERTICES = 512
#: Region of a vertebra by the first letter of its name, for ``spine.radiusMm``.
SPINE_REGION = {"C": "cervical", "T": "thoracic", "L": "lumbar"}
#: Edge of one voxel cell for the skin's nearest-bone-mesh label, millimetres.
#: Tunable, unverified.
VOXEL_CELL_MM = 10.0
#: How many cells the voxel search widens before a skin vertex falls back to the
#: axis nearest bone. Tunable, unverified.
VOXEL_MAX_SHELL = 5
#: Bits per axis in the packed integer voxel key; a side-view cell stays far
#: inside it.
VOXEL_KEY_BITS = 16
#: Packed-key bias, so a cell coordinate is never negative before packing.
VOXEL_KEY_OFFSET = 1 << (VOXEL_KEY_BITS - 1)
STANDIN_DIRECTION = (0.0, 0.0, 1.0)
#: Range the per-bone length scale is clamped to; 1.0 is the rest length.
SCALE_MIN = 0.3
SCALE_MAX = 3.0
SIDES = ("right", "left", "mid")


# -- side-view frame ------------------------------------------------------


def to_side_view(vertices, floor_z):
    """Raw BodyParts3D vertices -> side-view frame (X=-y, Y=-x, Z=z-floorZ)."""
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    return np.column_stack((-verts[:, 1], -verts[:, 0], verts[:, 2] - float(floor_z)))


# -- bones ----------------------------------------------------------------


def _point(points, name, label):
    try:
        value = points[name]
    except (KeyError, TypeError):
        raise ValueError("%s has no point %r" % (label, name))
    return np.asarray(value, dtype=np.float64).reshape(3)


def _joint(joints, name):
    try:
        joint = joints[name]
    except (KeyError, TypeError):
        raise ValueError("pose joints have no %r" % name)
    if not isinstance(joint, dict) or "x" not in joint or "z" not in joint:
        raise ValueError("pose joint %r needs numeric x and z" % name)
    return float(joint["x"]), float(joint["z"])


def _direction_xz(vector):
    """The (X, Z) part of a direction, with the 1 mm zero-length stand-in."""
    dx = float(vector[0])
    dz = float(vector[2])
    if math.hypot(dx, dz) < ZERO_LENGTH_MM:
        return STANDIN_DIRECTION[0], STANDIN_DIRECTION[2]
    return dx, dz


def hinge_angle(rest_vector, target_vector):
    """Angle that turns the rest (X, Z) direction onto the target one."""
    rest_x, rest_z = _direction_xz(rest_vector)
    target_x, target_z = _direction_xz(target_vector)
    dot = rest_x * target_x + rest_z * target_z
    cross = rest_x * target_z - rest_z * target_x
    if dot == 0.0 and cross == 0.0:
        return 0.0
    return math.atan2(cross, dot)


def _xz_length(vector):
    """Length of a vector's forward/up (X, Z) components."""
    return math.hypot(float(vector[0]), float(vector[2]))


def _rest_axis(vector):
    """Unit 3D direction of a rest bone, with the stand-in when it is degenerate."""
    vector = np.asarray(vector, dtype=np.float64).reshape(3)
    length = float(np.linalg.norm(vector))
    if length < ZERO_LENGTH_MM:
        return np.asarray(STANDIN_DIRECTION, dtype=np.float64)
    return vector / length


def scale_factor(rest_vector, target_vector):
    """How far the bone must stretch along its axis to reach the target tail.

    The factor is the ratio of the target's (X, Z) length to the rest one's,
    clamped to [:data:`SCALE_MIN`, :data:`SCALE_MAX`]; a rest bone with no
    (X, Z) extent gets 1. Returns ``(scale, clamped)``, where ``clamped`` says
    whether the clamp actually fired.
    """
    rest_xz = _xz_length(rest_vector)
    if rest_xz <= ZERO_LENGTH_MM:
        return 1.0, False
    scale = _xz_length(target_vector) / rest_xz
    clamped = scale < SCALE_MIN or scale > SCALE_MAX
    return min(max(scale, SCALE_MIN), SCALE_MAX), clamped


def axis_scale_matrix(unit, scale):
    """3x3 S = I + (s - 1) u u^T: stretch along ``u`` only, nothing across it."""
    unit = np.asarray(unit, dtype=np.float64).reshape(3)
    return np.eye(3, dtype=np.float64) + (float(scale) - 1.0) * np.outer(unit, unit)


def bone_transform(head, tail, theta, scale, target_head):
    """4x4 per-bone transform: T(target head) . R(theta about Y) . S . T(-head).

    The hinge about the lateral Y axis turns the rest (X, Z) direction onto the
    target one, a vector (dx, dz) mapping to (dx*cos - dz*sin, dx*sin + dz*cos).
    ``S`` then stretches the bone along its own rest axis (``tail - head``) by
    ``scale``, so the tail lands on the target tail instead of falling short or
    overshooting; nothing is scaled across the axis. Finally the head is moved
    onto the target head's (X, Z) while its Y stays at the rest value.

    The bone-local Y axis follows the rest axis, so ``S`` is a plain bone-local
    Y scale for the Blender armature.
    """
    head = np.asarray(head, dtype=np.float64).reshape(3)
    target_head = np.asarray(target_head, dtype=np.float64).reshape(3)
    cos, sin = math.cos(theta), math.sin(theta)
    rotation = np.array(
        [[cos, 0.0, -sin], [0.0, 1.0, 0.0], [sin, 0.0, cos]], dtype=np.float64
    )
    linear = rotation @ axis_scale_matrix(_rest_axis(tail - head), scale)
    matrix = np.eye(4, dtype=np.float64)
    matrix[:3, :3] = linear
    matrix[:3, 3] = target_head - linear @ head
    return matrix


def bone_matrices(rig, landmarks, pose, rigid_lengths=False):
    """Per-bone rest segments and 4x4 side-view transforms.

    Each transform rotates the bone onto its target direction and scales it
    along its own axis (see :func:`bone_transform`). With ``rigid_lengths`` the
    hinge angle and the target head are the same, but every bone keeps its own
    rest length — the scale is exactly 1.0 and the clamp never fires — so the
    unbent body's proportions survive the pose and ``tailErrorMm`` records how
    far the unscaled tail lands from the figure's tail.

    Returns ``(bones, matrices)``: ``bones`` is a list of dicts with ``name``,
    ``side``, ``head``, ``tail``, ``radiusMm`` and the diagnostics
    ``thetaDeg``/``scale``/``scaleClamped``/``tailErrorMm``; ``matrices`` is a
    (B, 4, 4) array. Feed them to :func:`skin_weights` and :func:`apply_lbs` in
    that order.
    """
    points = landmarks["points"]
    joints = pose["joints"]
    bones = []
    matrices = []
    for spec in rig["bones"]:
        head = _point(points, spec["lmFrom"], "landmarks")
        tail = _point(points, spec["lmTo"], "landmarks")
        fig_from = _joint(joints, spec["figFrom"])
        fig_to = _joint(joints, spec["figTo"])
        target_head = np.array([fig_from[0], head[1], fig_from[1]], dtype=np.float64)
        target_tail = np.array([fig_to[0], tail[1], fig_to[1]], dtype=np.float64)

        rest_vector = tail - head
        target_vector = target_tail - target_head
        theta = hinge_angle(rest_vector, target_vector)
        if rigid_lengths:
            scale, scale_clamped = 1.0, False
        else:
            scale, scale_clamped = scale_factor(rest_vector, target_vector)
        matrix = bone_transform(head, tail, theta, scale, target_head)
        moved_tail = matrix[:3, :3] @ tail + matrix[:3, 3]

        bones.append(
            {
                "name": spec["name"],
                "side": spec["side"],
                "head": head,
                "tail": tail,
                "radiusMm": float(spec["radiusMm"]),
                "thetaDeg": math.degrees(theta),
                "scale": scale,
                "scaleClamped": scale_clamped,
                "tailErrorMm": float(np.linalg.norm(moved_tail - target_tail)),
            }
        )
        matrices.append(matrix)
    stacked = np.asarray(matrices, dtype=np.float64).reshape(-1, 4, 4)
    return bones, stacked


#: Rig bones whose own transform the vertebra chain replaces, so their
#: ``tailErrorMm`` is the chain's and not the bone placement's.
CHAIN_REPLACED_BONES = ("neck", "head")


def max_tail_error(bones, rig):
    """``(mm, name)``: the worst ``tailErrorMm`` over the rig's own bones.

    The vertebra chain replaces the matrix of every bone in
    :data:`CHAIN_REPLACED_BONES`, so those two keep their chain number and take
    no part in this figure. A rig with no bone left returns ``(0.0, None)``.
    """
    wanted = {
        str(spec["name"])
        for spec in rig.get("bones") or []
        if str(spec["name"]) not in CHAIN_REPLACED_BONES
    }
    worst_mm = 0.0
    worst_name = None
    for bone in bones:
        name = str(bone["name"])
        if name not in wanted:
            continue
        error = float(bone.get("tailErrorMm", 0.0))
        if worst_name is None or error > worst_mm:
            worst_mm, worst_name = error, name
    return worst_mm, worst_name


# -- the bending spine ----------------------------------------------------


def mesh_rest_vertices(meshes, ids=None):
    """``{id: (N, 3)}``: the REST side-view vertices of the resolved meshes.

    All parts of an id are stacked, so a mesh whose right and left halves are
    separate parts still has one centroid. ``ids`` keeps the table to the meshes
    it names (the spine needs a handful of them, not the whole vocabulary).
    """
    wanted = None if ids is None else {str(item) for item in ids}
    table = {}
    for mesh in meshes:
        mesh_id = str(mesh["id"])
        if wanted is not None and mesh_id not in wanted:
            continue
        chunks = [
            np.asarray(part.get("vertices", ()), dtype=np.float64).reshape(-1, 3)
            for part in mesh.get("parts") or []
        ]
        chunks = [chunk for chunk in chunks if len(chunk)]
        if chunks:
            table[mesh_id] = np.vstack(chunks)
    return table


def _rest_vertices(table, mesh_id, label):
    """The rest vertices of one mesh the spine needs; never a silent default."""
    if not isinstance(table, dict):
        raise ValueError("%s needs a mapping of mesh id to rest vertices" % (label,))
    try:
        points = table[mesh_id]
    except KeyError:
        raise ValueError("%s: the rest mesh %r was not loaded" % (label, mesh_id))
    try:
        array = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    except (TypeError, ValueError):
        raise ValueError("%s: the rest mesh %r is not an (N, 3) array" % (label, mesh_id))
    if len(array) == 0:
        raise ValueError("%s: the rest mesh %r has no vertices" % (label, mesh_id))
    if not np.all(np.isfinite(array)):
        raise ValueError("%s: the rest mesh %r holds a non-finite vertex" % (label, mesh_id))
    return array


def _centroid(points):
    """Mean of a point set, the one number a part's shape is reduced to here."""
    array = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    if len(array) == 0:
        raise ValueError("_centroid needs at least one point")
    return array.mean(axis=0)


def _nearest_distance(points, reference, chunk=GAP_CHUNK_VERTICES):
    """Smallest distance from each point to any of the ``reference`` points."""
    array = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    ref = np.asarray(reference, dtype=np.float64).reshape(-1, 3)
    if len(ref) == 0:
        raise ValueError("_nearest_distance needs a non-empty reference point set")
    nearest = np.full(len(array), np.inf, dtype=np.float64)
    for start in range(0, len(array), int(chunk)):
        block = array[start:start + int(chunk)]
        nearest[start:start + len(block)] = np.linalg.norm(
            block[:, None, :] - ref[None, :, :], axis=2
        ).min(axis=1)
    return nearest


def min_gap(points, reference, chunk=GAP_CHUNK_VERTICES):
    """Smallest distance between any point of ``points`` and any of ``reference``.

    Swept in chunks so a pair of real meshes never materialises one huge
    distance matrix.
    """
    array = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    if len(array) == 0:
        raise ValueError("min_gap needs two non-empty point sets")
    return float(_nearest_distance(array, reference, chunk).min())


def rest_spine(mesh_vertices):
    """The 25 REST joint points of the spine, in :data:`spine.JOINTS_UP` order.

    ``mesh_vertices`` is ``{id: (N, 3) array}`` of the rest pose's side-view
    vertices, all parts of an id stacked (:func:`mesh_rest_vertices`). Each
    vertebra's centroid stands for the vertebra, whatever its shape, and an
    interspace is the midpoint of the two centroids it separates. The ends are
    anchored on real contact surfaces: L5-S1 is the midpoint of the L5 centroid
    and the centroid of the sacrum's upper slab (the vertices within
    :data:`SACRUM_CAP_MM` of the sacrum's highest Z), and C0-C1 is the centroid
    of the occipital-bone vertices within :data:`CONDYLE_PATCH_MM` of any atlas
    vertex — the condyle contact patch, which is where the skull hinges.

    Stated approximation: a vertebral centroid is pulled backwards by its
    spinous process, by about the same distance on every vertebra of the column,
    so each joint sits a little behind the true centre of rotation. The shift is
    near constant from vertebra to vertebra and so mostly cancels from the joint
    spacing; it is not measured per vertebra here.

    A mesh a pivot needs and the caller did not load raises ValueError naming
    it; nothing falls back to a default.
    """
    vertebra_points = [
        _rest_vertices(mesh_vertices, mesh_id, "rest_spine") for mesh_id in VERTEBRA_MESH_IDS
    ]
    sacrum = _rest_vertices(mesh_vertices, SACRUM_ID, "rest_spine")
    occipital = _rest_vertices(mesh_vertices, OCCIPITAL_ID, "rest_spine")
    atlas = vertebra_points[-1]
    centroids = [_centroid(points) for points in vertebra_points]

    sacrum_top = float(sacrum[:, 2].max())
    cap = sacrum[sacrum[:, 2] >= sacrum_top - SACRUM_CAP_MM]
    if len(cap) == 0:
        raise ValueError("rest_spine: the %r mesh has no vertex in its upper slab" % (SACRUM_ID,))
    patch = occipital[_nearest_distance(occipital, atlas) <= CONDYLE_PATCH_MM]
    if len(patch) == 0:
        raise ValueError(
            "rest_spine: no %r vertex lies within %g mm of the atlas"
            % (OCCIPITAL_ID, CONDYLE_PATCH_MM)
        )

    pivots = np.empty((spine.JOINT_COUNT, 3), dtype=np.float64)
    pivots[0] = 0.5 * (centroids[0] + _centroid(cap))
    for index in range(1, len(centroids)):
        pivots[index] = 0.5 * (centroids[index - 1] + centroids[index])
    pivots[spine.JOINT_COUNT - 1] = _centroid(patch)
    return pivots


def spine_bones(pivots, rig):
    """The 24 virtual ``vert-<V>`` bones of the spine, bottom to top.

    Bone ``k`` runs from joint ``k`` — the interspace below vertebra
    ``VERTEBRAE_UP[k]`` — to joint ``k + 1``, the one above it, so the atlas'
    tail is the C0-C1 pivot the skull hangs from and its head is the C1-C2 one.
    There is one column, so ``side`` is "C" and the name needs no ``.R``/``.L``
    suffix. ``radiusMm`` comes from ``rig["spine"]["radiusMm"]`` by region.

    The diagnostics start at their rest values: a vertebra is placed by its
    joint chain and is not hinged or stretched along its own axis, so its scale
    stays 1.0, the clamp never fires and its tail lands exactly on the joint
    above it (:func:`pose_spine_bones` fills ``thetaDeg`` in from the chain).
    """
    rest_pivots = np.asarray(pivots, dtype=np.float64).reshape(spine.JOINT_COUNT, 3)
    if not np.all(np.isfinite(rest_pivots)):
        raise ValueError("spine_bones: a rest pivot is not finite")
    try:
        radii = rig["spine"]["radiusMm"]
    except (KeyError, TypeError):
        raise ValueError("spine_bones: the rig file has no spine.radiusMm block")
    bones = []
    for index, vertebra in enumerate(spine.VERTEBRAE_UP):
        region = SPINE_REGION[vertebra[0]]
        try:
            radius = float(radii[region])
        except (KeyError, TypeError):
            raise ValueError("spine_bones: the rig names no %r radius" % (region,))
        if not math.isfinite(radius) or radius <= 0.0:
            raise ValueError("spine_bones: rig spine.radiusMm[%r] is not a positive number" % (region,))
        bones.append(
            {
                "name": SPINE_BONE_PREFIX + vertebra,
                "side": "C",
                "head": rest_pivots[index],
                "tail": rest_pivots[index + 1],
                "radiusMm": radius,
                "thetaDeg": 0.0,
                "scale": 1.0,
                "scaleClamped": False,
                "tailErrorMm": 0.0,
            }
        )
    return bones


def carry(matrix, point):
    """A point carried by one 4x4 transform."""
    transform = np.asarray(matrix, dtype=np.float64).reshape(4, 4)
    return transform[:3, :3] @ np.asarray(point, dtype=np.float64).reshape(3) + transform[:3, 3]


def _translation(vector):
    """4x4 pure translation by a 3-vector."""
    matrix = np.eye(4, dtype=np.float64)
    matrix[:3, 3] = np.asarray(vector, dtype=np.float64).reshape(3)
    return matrix


def _bone_column(bones, name):
    """Index of the bone called ``name``; a rig without it is an error."""
    for index, bone in enumerate(bones):
        if str(bone["name"]) == name:
            return index
    raise ValueError("the rig has no %r bone: the spine chain needs it" % (name,))


def _figure_target_head(spec, points, joints):
    """A bone's target head: the solved joint's X and Z, its own rest Y."""
    head = _point(points, spec["lmFrom"], "landmarks")
    forward, up = _joint(joints, spec["figFrom"])
    return np.array([forward, head[1], up], dtype=np.float64)


def pose_spine_bones(rig, bones, matrices, landmarks, pose, mesh_vertices):
    """Wire the bending spine into the rig: 24 vertebra bones and a bent column.

    The trunk total is fitted on the fourth thoracic vertebra (the girdle's
    carrier) so the shoulder lands on the figure's shoulder ray, and it is
    shared over the 17 trunk joints by :func:`spine.share_angle`, which leaves
    the neck joints to close the rest of the head angle. The 24 vertebra bones
    and their chain matrices are appended to ``bones``/``matrices``, and the
    legacy bones are then re-pointed at the chain so nothing rides a stale rigid
    segment: ``head`` at the skull (chain entry 24), ``torso`` at T6 and
    ``neck`` at C4. ``pelvis`` keeps its own transform — the chain starts there.

    The shoulder girdle rides T4 now, so both arms move with it: each arm's
    upperArm/forearm/hand matrices are premultiplied by one translation that
    puts the arm's head back on the T4-carried shoulder landmark, keeping every
    arm angle and length.

    Returns ``(bones, matrices, report)``; the report carries the spine numbers
    the manifest records (``jointDeg``, the trunk and neck totals, the fit
    residual, the shoulder error, ``armOffsetMm`` per side and
    ``headCentreErrorMm``).
    """
    points = landmarks["points"]
    joints = pose["joints"]
    specs = {str(spec["name"]): spec for spec in rig["bones"]}
    stacks = np.asarray(matrices, dtype=np.float64).reshape(-1, 4, 4)
    rest_pivots = rest_spine(mesh_vertices)

    pelvis_column = _bone_column(bones, "pelvis")
    pelvis_matrix = stacks[pelvis_column]
    shoulder_rest = _point(points, "shoulderMid", "landmarks")
    rest = {"pivots": rest_pivots, "shoulderMid": shoulder_rest}
    origin_posed = carry(pelvis_matrix, _point(points, "hipMid", "landmarks"))
    forward, up = _joint(joints, "shoulder")
    shoulder_target = np.array([forward, shoulder_rest[1], up], dtype=np.float64)
    carrier = spine.VERTEBRAE_UP.index(SHOULDER_CARRIER)

    posed = spine.pose_spine(
        rest,
        pelvis_matrix,
        math.radians(float(bones[pelvis_column]["thetaDeg"])),
        math.radians(float(bones[_bone_column(bones, "torso")]["thetaDeg"])),
        math.radians(float(bones[_bone_column(bones, "head")]["thetaDeg"])),
        shoulder_target,
        origin_posed,
        carrier_index=carrier,
    )
    chain = np.asarray(posed["matrices"], dtype=np.float64).reshape(spine.JOINT_COUNT, 4, 4)
    orientation = spine.chain_orientation(chain)

    vertebra_bones = spine_bones(rest_pivots, rig)
    for index, bone in enumerate(vertebra_bones):
        bone["thetaDeg"] = math.degrees(float(orientation[index]))

    bones = list(bones)
    stacked = np.vstack([stacks, chain[: len(spine.VERTEBRAE_UP)]])
    bones.extend(vertebra_bones)

    overrides = (
        ("head", spine.HEAD_INDEX),
        ("torso", spine.VERTEBRAE_UP.index(TORSO_CARRIER)),
        ("neck", spine.VERTEBRAE_UP.index(NECK_CARRIER)),
    )
    for name, entry in overrides:
        column = _bone_column(bones, name)
        stacked[column] = chain[entry]
        bone = dict(bones[column])
        bone["thetaDeg"] = math.degrees(float(orientation[entry]))
        bone["scale"] = 1.0
        bone["scaleClamped"] = False
        spec = specs.get(name)
        if spec is not None:
            forward, up = _joint(joints, spec["figTo"])
            target_tail = np.array([forward, float(bone["tail"][1]), up], dtype=np.float64)
            bone["tailErrorMm"] = float(np.linalg.norm(carry(chain[entry], bone["tail"]) - target_tail))
        bones[column] = bone

    arm_offset_mm = {}
    for side in ("R", "L"):
        upper = "upperArm." + side
        spec = specs.get(upper)
        if spec is None:
            raise ValueError("the rig has no %r bone: the arm cannot follow the girdle" % (upper,))
        carried = carry(chain[carrier], _point(points, spec["lmFrom"], "landmarks"))
        offset = carried - _figure_target_head(spec, points, joints)
        shift = np.array([float(offset[0]), 0.0, float(offset[2])], dtype=np.float64)
        shift_matrix = _translation(shift)
        for base in ("upperArm", "forearm", "hand"):
            column = _bone_column(bones, base + "." + side)
            stacked[column] = shift_matrix @ stacked[column]
        arm_offset_mm[side] = float(np.linalg.norm(shift))

    head_centre = carry(chain[spine.HEAD_INDEX], _point(points, "headCentre", "landmarks"))
    forward, up = _joint(joints, "head")
    report = {
        "jointDeg": {name: float(value) for name, value in posed["jointDeg"].items()},
        "trunkTotalDeg": float(posed["trunkTotalDeg"]),
        "neckTotalDeg": float(posed["neckTotalDeg"]),
        "fitResidualDeg": float(posed["fitResidualDeg"]),
        "shoulderErrorMm": float(posed["shoulderErrorMm"]),
        "armOffsetMm": arm_offset_mm,
        "headCentreErrorMm": float(math.hypot(float(head_centre[0]) - forward, float(head_centre[2]) - up)),
    }
    return bones, stacked, report


def spine_gap_report(mesh_vertices, posed):
    """The atlas/occipital gap at rest and posed, as the manifest records it.

    The gap is the smallest distance between any atlas vertex and any
    occipital-bone vertex, swept in chunks (:func:`min_gap`). ``posed`` maps a
    mesh id to its POSED vertices, so an id that was not posed leaves the posed
    gap and the drift null rather than a stale rest number.
    """
    atlas_id = VERTEBRA_MESH_IDS[-1]
    rest_gap = None
    rest_atlas = None
    rest_occipital = None
    if isinstance(mesh_vertices, dict):
        rest_atlas = mesh_vertices.get(atlas_id)
        rest_occipital = mesh_vertices.get(OCCIPITAL_ID)
    if rest_atlas is not None and rest_occipital is not None:
        if len(np.asarray(rest_atlas).reshape(-1, 3)) and len(np.asarray(rest_occipital).reshape(-1, 3)):
            rest_gap = min_gap(rest_atlas, rest_occipital)
    posed_gap = None
    posed_atlas = posed.get(atlas_id) if isinstance(posed, dict) else None
    posed_occipital = posed.get(OCCIPITAL_ID) if isinstance(posed, dict) else None
    if posed_atlas is not None and posed_occipital is not None:
        if len(np.asarray(posed_atlas).reshape(-1, 3)) and len(np.asarray(posed_occipital).reshape(-1, 3)):
            posed_gap = min_gap(posed_atlas, posed_occipital)
    drift = None if rest_gap is None or posed_gap is None else posed_gap - rest_gap
    return {"restMm": rest_gap, "posedMm": posed_gap, "driftMm": drift}


# -- binding map ----------------------------------------------------------


def binding_map(document):
    """Normalised ``{id: (mode, segments)}`` from a binding.json document.

    ``mode`` is ``"rigid"`` (one segment), ``"blend"`` (two adjacent segments)
    or ``"all"`` (every bone). An id may sit in exactly one of the three
    sections; anything else is an error, never a silent fallback.
    """
    if not isinstance(document, dict):
        raise ValueError("binding file is not a JSON object")
    rigid = document.get("rigid") or {}
    blend = document.get("blend") or {}
    whole = document.get("all") or []
    if not isinstance(rigid, dict) or not isinstance(blend, dict) or not isinstance(whole, (list, tuple)):
        raise ValueError("binding file needs a rigid object, a blend object and an all list")
    table = {}
    for part_id, segment in rigid.items():
        if not isinstance(segment, str) or not segment.strip():
            raise ValueError("binding: rigid %r names no segment" % (part_id,))
        _bind(table, part_id, "rigid", (segment.strip(),))
    for part_id, segments in blend.items():
        if not isinstance(segments, (list, tuple)):
            raise ValueError("binding: blend %r needs a list of two segments" % (part_id,))
        pair = tuple(str(item).strip() for item in segments)
        if len(pair) != 2 or not all(pair):
            raise ValueError("binding: blend %r needs exactly two segments" % (part_id,))
        _bind(table, part_id, "blend", pair)
    for part_id in whole:
        _bind(table, part_id, "all", ())
    return table


def _bind(table, part_id, mode, segments):
    name = str(part_id).strip()
    if not name:
        raise ValueError("binding: an id is empty")
    if name in table:
        raise ValueError("binding: %r is bound twice (rigid, blend and all must not overlap)" % name)
    table[name] = (mode, tuple(segments))


def load_binding(path):
    """Read and normalise a binding.json file."""
    return binding_map(load_json(path, "binding"))


def binding_entry(binding, part_id):
    """``(mode, segments)`` for one drawable id; an unmapped id raises."""
    try:
        return binding[part_id]
    except KeyError:
        raise ValueError(
            "no binding for %r: add it to the rigid, blend or all section of the binding file" % (part_id,)
        )


def bone_lookup(bones):
    """Bone name -> column index."""
    return {str(bone["name"]): index for index, bone in enumerate(bones)}


def part_side(part):
    """'right' or 'left' for one part: its own side, else its centroid's Y side.

    A part BodyParts3D places on the midline (``mid``) takes the side its
    centroid falls on in the side-view frame: Y >= 0 is the near (anatomical
    right) side.
    """
    side = str(part.get("side") or "mid").strip().lower()
    if side in ("right", "left"):
        return side
    vertices = np.asarray(part.get("vertices", ()), dtype=np.float64).reshape(-1, 3)
    if len(vertices) == 0:
        return "right"
    return "right" if float(vertices[:, 1].mean()) >= 0.0 else "left"


def segment_bone(segment, side, lookup):
    """The rig bone name a segment resolves to on a side.

    A limb segment (one that only exists with a side) takes the part's side; a
    centre segment (pelvis, torso, neck, head) has no suffix.
    """
    if segment in lookup:
        return segment
    name = segment + (".R" if side == "right" else ".L")
    if name in lookup:
        return name
    raise ValueError("binding segment %r has no bone for the %s side in the rig" % (segment, side))


# -- skinning -------------------------------------------------------------


def _segment_distance(points, head, tail):
    """Distance from every point to the segment [head, tail] (3D)."""
    head = np.asarray(head, dtype=np.float64)
    tail = np.asarray(tail, dtype=np.float64)
    segment = tail - head
    length_squared = float(segment @ segment)
    if length_squared <= 0.0:
        return np.linalg.norm(points - head, axis=1)
    t = np.clip(((points - head) @ segment) / length_squared, 0.0, 1.0)
    return np.linalg.norm(points - (head + t[:, None] * segment), axis=1)


def side_allowed(vertex_y, bones):
    """Per vertex and bone: may this bone influence this vertex?

    Centre bones always may; a right-side bone only where the vertex is on the
    near half (Y > -15) and a left-side bone only where it is on the far half
    (Y < 15).
    """
    allowed = np.ones((len(vertex_y), len(bones)), dtype=bool)
    sides = np.array([str(bone.get("side", "C")) for bone in bones])
    near = np.asarray(vertex_y, dtype=np.float64) > -SIDE_BAND_MM
    far = np.asarray(vertex_y, dtype=np.float64) < SIDE_BAND_MM
    allowed &= ~((sides == "R")[None, :] & ~near[:, None])
    allowed &= ~((sides == "L")[None, :] & ~far[:, None])
    return allowed


def _distance_ratio(vertices, bones):
    """Distance from every vertex to each bone's rest segment, over its radius."""
    ratio = np.empty((len(vertices), len(bones)), dtype=np.float64)
    for index, bone in enumerate(bones):
        radius = max(float(bone["radiusMm"]), ZERO_LENGTH_MM)
        ratio[:, index] = _segment_distance(vertices, bone["head"], bone["tail"]) / radius
    return ratio


def split_bone_name(name):
    """``(base, side)`` of a rig bone name: ``"hand.R"`` -> ``("hand", "R")``.

    Only a trailing ``.R``/``.L`` counts as a side; a centre bone (pelvis, torso,
    neck, head, the ``vert-*`` vertebrae) comes back with an empty side.
    """
    text = str(name)
    if len(text) > 2 and text[-2] == "." and text[-1] in ("R", "L"):
        return text[:-2], text[-1]
    return text, ""


def trunk_ranks(bones):
    """One trunk distance rank per bone: smaller is nearer the trunk.

    ``pelvis``, ``torso``, ``neck``, ``head`` and every ``vert-*`` vertebra are
    0, ``upperArm`` and ``thigh`` 1, ``forearm`` and ``shank`` 2, ``hand`` and
    ``foot`` 3 (:data:`TRUNK_RANK`, sides ignored). A part whose path axis runs
    from a limb bone to the trunk then still reads the right way round: its
    trunk-nearer end is the origin. A bone the table does not name takes
    :data:`TRUNK_RANK_TRUNK`.
    """
    ranks = []
    for bone in bones:
        base, _side = split_bone_name(bone["name"])
        if base.startswith(SPINE_BONE_PREFIX):
            ranks.append(TRUNK_RANK_TRUNK)
            continue
        ranks.append(TRUNK_RANK.get(base, TRUNK_RANK_TRUNK))
    return ranks


def limb_candidates(bone_name, bone_names):
    """The candidate bones a skin vertex nearest ``bone_name`` may use.

    A limb bone — an arm's upperArm/forearm/hand or a leg's thigh/shank/foot —
    hands the vertex only that same-side chain plus the trunk it hangs from: an
    arm from every ``vert-*`` vertebra bone (the arm follows the spine now that
    the shoulder girdle rides T4), a leg from the pelvis. The side is the bone's
    own ``.R``/``.L`` suffix. Any other nearest bone returns ``None``: every bone
    stays a candidate, as it always was.
    """
    base, side = split_bone_name(bone_name)
    if not side:
        return None
    spine_bones_available = sorted(
        str(name) for name in bone_names if str(name).startswith(SPINE_BONE_PREFIX)
    )
    for chain, trunk in LIMB_CHAINS:
        if base not in chain:
            continue
        wanted = [item + "." + side for item in chain]
        if trunk == SPINE_TRUNK:
            wanted.extend(spine_bones_available)
        else:
            wanted.append(trunk)
        return [name for name in wanted if name in bone_names]
    return None


def nearest_bone(vertices, bones):
    """(N,) index of each vertex's nearest bone by distance/radius ratio.

    The same ratio the weights use. The skin gate now labels by the nearest bone
    MESH vertex instead (:func:`skin_labels`); this is the fallback for a vertex
    no bone vertex comes near.
    """
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    return np.argmin(_distance_ratio(verts, bones), axis=1)


def voxel_cells(points, cell_mm=VOXEL_CELL_MM):
    """Integer cell coordinates of every point (floor, so the cells tile space)."""
    array = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    return np.floor(array / float(cell_mm)).astype(np.int64)


def voxel_keys(cells):
    """One int64 key per cell, so cells sort, compare and search as numbers."""
    coords = np.asarray(cells, dtype=np.int64).reshape(-1, 3)
    shifted = coords + VOXEL_KEY_OFFSET
    if shifted.size and (shifted.min() < 0 or shifted.max() >= (1 << VOXEL_KEY_BITS)):
        raise ValueError(
            "a voxel cell coordinate is outside the packed key range: %s" % (coords.tolist(),)
        )
    return (shifted[:, 0] << (2 * VOXEL_KEY_BITS)) | (shifted[:, 1] << VOXEL_KEY_BITS) | shifted[:, 2]


def voxel_hash(points, labels, cell_mm=VOXEL_CELL_MM):
    """``{cell key: (owner, vertex indices)}`` over a labelled point cloud.

    ``owner`` is the label that owns most of the cell's points (the lowest label
    on a tie), so a cell on its own already says whose bone it is; ``indices``
    point back into ``points`` so a shell can also be resolved by real distance
    instead of by its cells.
    """
    array = np.asarray(points, dtype=np.float64).reshape(-1, 3)
    index = np.asarray(labels, dtype=np.int64).reshape(-1)
    if len(array) != len(index):
        raise ValueError("voxel hash needs one label per point")
    if len(array) == 0:
        return {}
    keys = voxel_keys(voxel_cells(array, cell_mm))
    # Sort by cell, then by label, so a cell's points sit together and each
    # label's share of the cell is one contiguous run.
    order = np.lexsort((index, keys))
    sorted_keys = keys[order]
    sorted_labels = index[order]
    run_start = np.flatnonzero(
        np.r_[True, (sorted_keys[1:] != sorted_keys[:-1]) | (sorted_labels[1:] != sorted_labels[:-1])]
    )
    run_ends = np.r_[run_start[1:], len(sorted_keys)]
    run_keys = sorted_keys[run_start]
    run_labels = sorted_labels[run_start]
    run_counts = run_ends - run_start
    # The owner of a cell is its largest run; the label-sorted order makes the
    # first largest run the lowest label, so a tie is decided and stable.
    owner_order = np.lexsort((run_labels, -run_counts, run_keys))
    owner_keys = run_keys[owner_order]
    owner_first = np.flatnonzero(np.r_[True, owner_keys[1:] != owner_keys[:-1]])
    owners = run_labels[owner_order][owner_first]
    cell_start = np.flatnonzero(np.r_[True, sorted_keys[1:] != sorted_keys[:-1]])
    cell_end = np.r_[cell_start[1:], len(sorted_keys)]
    table = {}
    for start, end, owner in zip(cell_start, cell_end, owners):
        table[int(sorted_keys[start])] = (int(owner), order[start:end])
    return table


def shell_offsets(radius):
    """Cell offsets at Chebyshev distance exactly ``radius`` (0: the cell itself)."""
    if radius <= 0:
        return ((0, 0, 0),)
    span = range(-int(radius), int(radius) + 1)
    return tuple(
        (dx, dy, dz)
        for dx in span
        for dy in span
        for dz in span
        if max(abs(dx), abs(dy), abs(dz)) == radius
    )


def bone_mesh_labels(
    vertices, bone_vertices, bone_labels, cell_mm=VOXEL_CELL_MM, max_shell=VOXEL_MAX_SHELL
):
    """(N,) bone index per vertex, from the nearest bone MESH vertex; -1 if none.

    ``bone_vertices`` are the rest-pose vertices of the rigid-bound bone parts and
    ``bone_labels`` the bone index each one rides. The cloud is hashed into
    ``cell_mm`` cells (:func:`voxel_hash`). A vertex starts in its own cell and
    probes shell after shell out to ``max_shell`` cells, comparing real
    distances inside each shell (a cell's owner breaks an exact tie); a wider
    shell is probed only while it can still hold a closer bone vertex, so the
    label is the nearest bone mesh vertex and not merely the first shell's. -1
    means no bone vertex came within ``max_shell`` cells, and the caller falls
    back to the bone axes.
    """
    array = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    labels = np.full(len(array), -1, dtype=np.int64)
    table = voxel_hash(bone_vertices, bone_labels, cell_mm)
    if len(array) == 0 or not table:
        return labels
    bone_points = np.asarray(bone_vertices, dtype=np.float64).reshape(-1, 3)
    bone_index = np.asarray(bone_labels, dtype=np.int64).reshape(-1)
    # The hash flattened to sorted keys, each with its vertex range in ``flat``.
    keys = np.array(sorted(table), dtype=np.int64)
    owners = np.array([table[int(key)][0] for key in keys], dtype=np.int64)
    chunks = [np.asarray(table[int(key)][1], dtype=np.int64) for key in keys]
    counts = np.array([len(chunk) for chunk in chunks], dtype=np.int64)
    starts = np.concatenate((np.zeros(1, dtype=np.int64), np.cumsum(counts)[:-1]))
    flat = np.concatenate(chunks)

    cells = voxel_cells(array, cell_mm)
    best = np.full(len(array), np.inf, dtype=np.float64)
    for radius in range(0, int(max_shell) + 1):
        # Nothing in this shell can be closer than this to the vertex it serves.
        bound = max(0.0, (radius - 1) * float(cell_mm))
        rows = np.nonzero(best > bound)[0]
        if rows.size == 0:
            break
        cells_of_rows = cells[rows]
        for offset in shell_offsets(radius):
            probe = voxel_keys(cells_of_rows + np.asarray(offset, dtype=np.int64))
            slots = np.searchsorted(keys, probe)
            occupied = (slots < len(keys)) & (keys[np.minimum(slots, len(keys) - 1)] == probe)
            if not occupied.any():
                continue
            hit_rows = rows[occupied]
            hit_slots = slots[occupied]
            hit_starts = starts[hit_slots]
            hit_counts = counts[hit_slots]
            total = int(hit_counts.sum())
            if total == 0:
                continue
            # Every bone vertex of these cells, paired with the vertex looking at it.
            looking = np.repeat(hit_rows, hit_counts)
            within = np.arange(total) - np.repeat(np.cumsum(hit_counts) - hit_counts, hit_counts)
            bone_ids = flat[np.repeat(hit_starts, hit_counts) + within]
            distance = np.linalg.norm(bone_points[bone_ids] - array[looking], axis=1)
            candidates = bone_index[bone_ids]
            off_owner = candidates != np.repeat(owners[hit_slots], hit_counts)
            order = np.lexsort((candidates, off_owner, distance, looking))
            chosen = looking[order]
            first = np.flatnonzero(np.r_[True, chosen[1:] != chosen[:-1]])
            winner = order[first]
            win_rows = looking[winner]
            closer = distance[winner] < best[win_rows]
            if closer.any():
                win_rows = win_rows[closer]
                best[win_rows] = distance[winner][closer]
                labels[win_rows] = candidates[winner][closer]
    return labels


def skin_labels(
    vertices, bones, bone_vertices, bone_labels, cell_mm=VOXEL_CELL_MM, max_shell=VOXEL_MAX_SHELL
):
    """(N,) bone index per skin vertex, and the mask of vertices that fell back.

    The label is the bone whose MESH vertex is nearest (:func:`bone_mesh_labels`);
    a vertex with no bone vertex within ``max_shell`` cells takes the axis
    nearest bone the gate used before (:func:`nearest_bone`).
    """
    array = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    labels = bone_mesh_labels(array, bone_vertices, bone_labels, cell_mm, max_shell)
    fallback = labels < 0
    if fallback.any():
        labels = labels.copy()
        labels[fallback] = nearest_bone(array[fallback], bones)
    return labels, fallback


def skin_gate(vertices, bones, labels=None):
    """(N, B) mask: the bones the skin's limb gate keeps per vertex.

    See :func:`limb_candidates`: a vertex labelled with a limb bone keeps that
    limb chain and the trunk it hangs from (the vertebra bones of the arm, the
    pelvis of the leg), a vertex labelled with pelvis, a vertebra bone or head
    keeps every bone. ``labels`` are the per-vertex bone indices of
    :func:`skin_labels`; without them the axis nearest bone decides, as before.
    """
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    names = [str(bone["name"]) for bone in bones]
    gate = np.ones((len(verts), len(bones)), dtype=bool)
    if len(verts) == 0 or not names:
        return gate
    if labels is None:
        nearest = nearest_bone(verts, bones)
    else:
        nearest = np.asarray(labels, dtype=np.int64).reshape(-1)
        if len(nearest) != len(verts):
            raise ValueError("skin gate needs one label per vertex")
    for column, name in enumerate(names):
        rows = np.nonzero(nearest == column)[0]
        if rows.size == 0:
            continue
        candidates = limb_candidates(name, set(names))
        if candidates is None:
            continue
        gate[rows] = np.isin(names, candidates)
    return gate


def falloff_weights(vertices, bones, p=WEIGHT_POWER, allowed=None):
    """(N, B) distance weights over exactly ``bones``: falloff, normalised.

    ``w = max(d / radius, MIN_FALLOFF) ** -p``, masked where ``allowed`` is
    false, normalised, thresholded at :data:`MIN_WEIGHT` and renormalised. A
    vertex's largest weight always survives the threshold; a vertex every bone
    was masked out for goes to the nearest of the allowed ones.
    """
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    count = len(verts)
    bone_count = len(bones)
    if count == 0 or bone_count == 0:
        return np.zeros((count, bone_count), dtype=np.float64)

    ratio = _distance_ratio(verts, bones)
    scaled = np.maximum(ratio, MIN_FALLOFF)
    weights = scaled ** (-float(p))
    if allowed is not None:
        weights = np.where(allowed, weights, 0.0)

    totals = weights.sum(axis=1)
    stranded = totals <= 0.0
    if stranded.any():
        # Every bone was masked out for this vertex: hand it to the nearest one.
        cost = ratio if allowed is None else np.where(allowed, ratio, np.inf)
        rows = np.nonzero(stranded)[0]
        nearest = np.argmin(cost[rows], axis=1)
        weights[rows, nearest] = 1.0
        totals = weights.sum(axis=1)

    weights = weights / totals[:, None]
    largest = np.argmax(weights, axis=1)
    keep = weights >= MIN_WEIGHT
    keep[np.arange(count), largest] = True
    weights = np.where(keep, weights, 0.0)
    return weights / weights.sum(axis=1)[:, None]


def skin_weights(vertices, bones, p=WEIGHT_POWER, labels=None, retired=RETIRED_SKIN_BONES):
    """(N, B) blend weights for a whole mesh at once, over every bone.

    The whole-body behaviour (:data:`WEIGHT_POWER`) that the ``all`` binding
    mode and the skin keep, masked by side and by the limb gate of
    :func:`skin_gate`: a vertex labelled with a limb bone is blended only inside
    that limb and the trunk it hangs from. ``labels`` come from
    :func:`skin_labels`; without them the axis nearest bone decides.

    ``retired`` names rig bones the blend no longer uses — ``torso`` and
    ``neck``, whose trunk is the vertebra bones' work now that the bone mesh
    cloud labels trunk skin with ``vert-*`` bones. Their columns are masked out,
    so they hold no weight at all; every other bone stays as it was.
    """
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    if len(verts) == 0 or not bones:
        return falloff_weights(verts, bones, p)
    allowed = skin_gate(verts, bones, labels) & side_allowed(verts[:, 1], bones)
    blocked = [index for index, bone in enumerate(bones) if str(bone["name"]) in set(retired or ())]
    if blocked:
        allowed[:, blocked] = False
        stranded = ~allowed.any(axis=1)
        if stranded.any():
            # Only a retired bone was in reach: hand the vertex to the nearest
            # bone the blend still keeps, or to the nearest one at all when the
            # rig has nothing else.
            ratio = _distance_ratio(verts[stranded], bones)
            kept = np.ones(len(bones), dtype=bool)
            kept[blocked] = False
            cost = ratio if not kept.any() else np.where(kept[None, :], ratio, np.inf)
            allowed[np.nonzero(stranded)[0], np.argmin(cost, axis=1)] = True
    return falloff_weights(verts, bones, p, allowed)


def blend_weights(vertices, bones, bone_names, p=BLEND_WEIGHT_POWER):
    """(N, B) distance weights restricted to exactly the named bones."""
    by_name = {str(bone["name"]): bone for bone in bones}
    subset = []
    for name in bone_names:
        bone = by_name.get(name)
        if bone is None:
            raise ValueError("blend bone %r is not in the rig" % (name,))
        subset.append(bone)
    return falloff_weights(vertices, subset, p)


def belly_weights(vertices, bones, names, lookup):
    """(N, B) the two-segment distance blend of a blended part's own bones.

    The binding map's pair, resolved to this part's side, blended by the v2
    distance falloff (:data:`BLEND_WEIGHT_POWER`) and written into one column
    per rig bone. This is what the free belly of a ``blend`` part rides: the
    pinned footprints sit on the bone each really touches, and between them the
    part keeps exactly this blend of the two segments the binding names.
    """
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    restricted = blend_weights(verts, bones, names)
    weights = np.zeros((len(verts), len(bones)), dtype=np.float64)
    for column, name in enumerate(names):
        weights[:, lookup[name]] = restricted[:, column]
    return weights


# -- muscle anchors -------------------------------------------------------


def side_contact_mask(labels, bones, side):
    """Which bone cloud rows a part of ``side`` may touch at all.

    A bone whose name carries the OPPOSITE ``.R``/``.L`` suffix is no contact for
    this part, whatever the mesh happens to pass near it: a muscle of one limb
    never anchors on the other limb's bone. Those bone vertices are left out of
    the cloud the contacts are read from, so such a vertex simply has no contact
    there; the centre bones and the part's own side stay as they are.
    """
    index = np.asarray(labels, dtype=np.int64).reshape(-1)
    kept = np.ones(len(index), dtype=bool)
    wanted = "R" if side == "right" else "L"
    for bone in np.unique(index):
        _base, bone_side = split_bone_name(bones[int(bone)]["name"])
        if bone_side and bone_side != wanted:
            kept[index == bone] = False
    return kept


def attach_weights(part, bones, names, lookup, cloud, belly=None, trunk_rank=None):
    """``(weights, record)``: a blended part anchored on its bone contacts.

    The footprints are read off the bone MESH cloud of the rest pose (``cloud``
    is the :func:`bone_mesh_cloud` pair), so the vertices that touch a bone are
    pinned rigidly to it. The free belly rides ``belly`` — the part's own
    :func:`belly_weights`, the binding map's two segments resolved to this
    part's side — and fades into the nearest footprint's bone within
    :data:`ATTACH_FALLOFF_MM` (:func:`attach.anchor_weights`). ``trunk_rank``
    ranks the bones by distance from the trunk (:func:`trunk_ranks`), which
    decides which anchor the manifest calls the origin.

    ``record`` holds the manifest's per-part anchor entry next to what
    :func:`attach.attachment_drift` needs after posing: the part's rest
    ``vertices``, the ``distance`` to and the ``cloudIndex`` of its nearest bone
    vertex.
    """
    vertices = np.asarray(part.get("vertices", ()), dtype=np.float64).reshape(-1, 3)
    side = part_side(part)
    fallback = [lookup[name] for name in names]
    cloud_vertices, cloud_labels = cloud
    kept = np.flatnonzero(side_contact_mask(cloud_labels, bones, side))
    reachable = np.asarray(cloud_vertices, dtype=np.float64).reshape(-1, 3)[kept]
    reachable_labels = np.asarray(cloud_labels, dtype=np.int64).reshape(-1)[kept]
    weights, info = attach.anchor_weights(
        vertices,
        reachable,
        reachable_labels,
        len(bones),
        fallback=fallback,
        reach_mm=ATTACH_REACH_MM,
        min_contact=ATTACH_MIN_CONTACT,
        belly=belly,
        falloff_mm=ATTACH_FALLOFF_MM,
        trunk_rank=trunk_rank,
    )
    # The contact each vertex keeps, so its drift can be measured once the pose
    # is known: the same filtered cloud is looked up, and the row is mapped back
    # to the whole cloud the posed vertices are indexed by.
    distance, _label, near = attach.nearest_contact(
        vertices, reachable, reachable_labels, ATTACH_REACH_MM
    )
    cloud_index = np.full(len(vertices), -1, dtype=np.int64)
    touched = near >= 0
    cloud_index[touched] = kept[near[touched]]
    record = {
        "report": {
            "part": part_object_name(part),
            "side": side,
            "origin": str(bones[info["origin"]]["name"]),
            "insertion": str(bones[info["insertion"]]["name"]),
            "inferred": bool(info["inferred"]),
            "fallbackUsed": bool(info["fallbackUsed"]),
            "contactFraction": round(float(info["contactFraction"]), 6),
            "pathLengthMm": round(float(info["pathLengthMm"]), 4),
            "anchorBones": [
                {"bone": str(bones[anchor["bone"]]["name"]), "vertices": int(anchor["vertices"])}
                for anchor in info["anchors"]
            ],
        },
        "vertices": vertices,
        "distance": distance,
        "cloudIndex": cloud_index,
    }
    return weights, record


def part_weights(part, bones, mode, segments, lookup, labels=None, cloud=None, report=None):
    """(N, B) weights for one part of an id, by its binding mode.

    ``rigid`` is one-hot on the single bone (weight exactly 1.0), ``all`` is
    :func:`skin_weights` over the bones its limb gate keeps, and ``labels`` are
    this part's own per-vertex bone indices (:func:`skin_labels`).

    ``blend`` is per PART: with a bone cloud (``cloud``, the
    :func:`bone_mesh_cloud` pair) the part is pinned by its own contact
    footprints (:func:`attach_weights`) and its free belly rides the binding
    map's two segments (:func:`belly_weights`); without one the whole part is
    the distance falloff over those two adjacent bones of its own side.
    ``report``, when given, is a list the part's anchor record is appended to.
    """
    vertices = np.asarray(part.get("vertices", ()), dtype=np.float64).reshape(-1, 3)
    if mode == "rigid":
        weights = np.zeros((len(vertices), len(bones)), dtype=np.float64)
        weights[:, lookup[segment_bone(segments[0], part_side(part), lookup)]] = 1.0
        return weights
    if mode == "blend":
        side = part_side(part)
        names = [segment_bone(segment, side, lookup) for segment in segments]
        belly = belly_weights(vertices, bones, names, lookup)
        if cloud is not None:
            weights, record = attach_weights(
                part, bones, names, lookup, cloud, belly, trunk_ranks(bones)
            )
            if report is not None:
                report.append(record)
            return weights
        return belly
    return skin_weights(vertices, bones, WEIGHT_POWER, labels)


def mesh_weights(parts, bones, binding, part_id, labels=None, cloud=None, report=None):
    """Stacked (N, B) weights for one id's parts, plus its binding mode.

    ``labels`` are the id's stacked per-vertex bone indices, in the same part
    order as :func:`stack_parts`; each part takes its own slice of them.
    ``cloud`` is the rest pose's bone mesh cloud (:func:`bone_mesh_cloud`
    pair): a ``blend`` id then pins each part on its own contact footprints and
    lets the free belly ride the binding's two segments, and ``report``, when
    given, collects one anchor record per part.
    """
    mode, segments = binding_entry(binding, part_id)
    lookup = bone_lookup(bones)
    stacked = None if labels is None else np.asarray(labels, dtype=np.int64).reshape(-1)
    rows = []
    start = 0
    for part in parts:
        count = len(np.asarray(part.get("vertices", ()), dtype=np.float64).reshape(-1, 3))
        chunk = None if stacked is None else stacked[start:start + count]
        rows.append(part_weights(part, bones, mode, segments, lookup, chunk, cloud, report))
        start += count
    if not rows:
        return np.zeros((0, len(bones)), dtype=np.float64), mode
    return np.vstack(rows), mode


def bone_mesh_cloud(stacks, bones, lookup=None):
    """The rest-pose vertices of every rigid-bound part, with the bone each rides.

    A rigid part carries exactly one segment by identity, so these vertices are
    samples of the real bone surfaces — the labels :func:`skin_labels` hands the
    skin. Segments resolve ``.R``/``.L`` per part, exactly as
    :func:`part_weights` does.

    Returns ``(vertices, labels)``: an (M, 3) array and one bone index per row.
    """
    lookup = bone_lookup(bones) if lookup is None else lookup
    chunks = []
    labels = []
    for stack in stacks.values():
        if stack["mode"] != "rigid":
            continue
        segment = stack["segments"][0]
        for part, span in zip(stack["mesh"]["parts"], stack["spans"]):
            count = int(span["count"])
            if count == 0:
                continue
            start = int(span["start"])
            name = segment_bone(segment, part_side(part), lookup)
            chunks.append(np.asarray(stack["vertices"][start:start + count], dtype=np.float64))
            labels.append(np.full(count, lookup[name], dtype=np.int64))
    if not chunks:
        return np.zeros((0, 3), dtype=np.float64), np.zeros((0,), dtype=np.int64)
    return np.vstack(chunks), np.concatenate(labels)


def apply_lbs(vertices, weights, matrices):
    """Linear blend skinning: sum of w_b * (M_b applied to v), per vertex."""
    verts = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    blend = np.asarray(weights, dtype=np.float64)
    transforms = np.asarray(matrices, dtype=np.float64).reshape(-1, 4, 4)
    if len(verts) == 0:
        return verts.copy()
    homogeneous = np.hstack([verts, np.ones((len(verts), 1))])
    posed = np.zeros_like(verts)
    for index in range(transforms.shape[0]):
        column = blend[:, index]
        active = column > 0.0
        if not active.any():
            continue
        posed[active] += column[active][:, None] * (homogeneous[active] @ transforms[index, :3, :].T)
    return posed


def pose_bone_cloud(vertices, labels, matrices):
    """The bone cloud carried by each vertex's own bone, in the posed frame."""
    points = np.asarray(vertices, dtype=np.float64).reshape(-1, 3)
    index = np.asarray(labels, dtype=np.int64).reshape(-1)
    if len(points) != len(index):
        raise ValueError("pose_bone_cloud needs one bone label per cloud vertex")
    transforms = np.asarray(matrices, dtype=np.float64).reshape(-1, 4, 4)
    posed = np.array(points, dtype=np.float64, copy=True)
    if len(points) == 0:
        return posed
    if int(index.max()) >= len(transforms):
        raise ValueError("pose_bone_cloud: a cloud label names no bone matrix")
    homogeneous = np.hstack([points, np.ones((len(points), 1))])
    for bone in np.unique(index):
        rows = index == bone
        posed[rows] = homogeneous[rows] @ transforms[int(bone), :3, :].T
    return posed


def attachment_audit(records, stacks, posed, rest_cloud, posed_cloud):
    """``{anchors, driftMm, driftWorst}``: the muscle anchor block of the manifest.

    ``records`` maps an id to the per-part anchor records :func:`attach_weights`
    returned, ``stacks`` holds the posed ids, and ``rest_cloud``/``posed_cloud``
    are the bone mesh cloud at rest and posed. ``driftMm`` is the largest
    :func:`attach.attachment_drift` over every anchored part, and
    ``driftWorst`` names the ``{id, part}`` that set it — both at their rest
    values when no muscle was anchored at all.
    """
    anchors = {}
    worst_mm = 0.0
    worst = None
    for mesh_id, part_records in records.items():
        if not part_records:
            continue
        stack = stacks[mesh_id]
        entries = []
        for record, span in zip(part_records, stack["spans"]):
            start = int(span["start"])
            count = int(span["count"])
            drift, _per_vertex = attach.attachment_drift(
                record["vertices"],
                posed[mesh_id][start:start + count],
                rest_cloud,
                posed_cloud,
                record["distance"],
                record["cloudIndex"],
            )
            if worst is None or drift > worst_mm:
                worst_mm = drift
                worst = {"id": mesh_id, "part": record["report"]["part"]}
            entries.append(record["report"])
        anchors[mesh_id] = entries
    return {"anchors": anchors, "driftMm": float(worst_mm), "driftWorst": worst}


def stray_audit(rest_vertices, posed_vertices, bone_rest, bone_posed):
    """Largest |d_posed - d_rest| over the vertices, in millimetres.

    ``d`` is a vertex's distance to a bone segment — the bone's at rest and the
    bone's posed. A rigid part bound to that bone keeps every one of those
    distances, so the number is the part's stray deformation; a bone scaled
    along its own axis cannot keep them all, and the manifest records how far it
    misses by. ``bone_rest`` and ``bone_posed`` are each ``(head, tail)``.
    """
    rest = np.asarray(bone_rest, dtype=np.float64).reshape(2, 3)
    posed = np.asarray(bone_posed, dtype=np.float64).reshape(2, 3)
    verts_rest = np.asarray(rest_vertices, dtype=np.float64).reshape(-1, 3)
    verts_posed = np.asarray(posed_vertices, dtype=np.float64).reshape(-1, 3)
    if len(verts_rest) == 0 or len(verts_rest) != len(verts_posed):
        return 0.0
    d_rest = _segment_distance(verts_rest, rest[0], rest[1])
    d_posed = _segment_distance(verts_posed, posed[0], posed[1])
    return float(np.abs(d_posed - d_rest).max())


def bone_segment(matrix, head, tail):
    """A bone's ``(head, tail)`` after a 4x4 transform."""
    linear = np.asarray(matrix, dtype=np.float64).reshape(4, 4)[:3, :3]
    offset = np.asarray(matrix, dtype=np.float64).reshape(4, 4)[:3, 3]
    head = np.asarray(head, dtype=np.float64).reshape(3)
    tail = np.asarray(tail, dtype=np.float64).reshape(3)
    return linear @ head + offset, linear @ tail + offset


def rigid_stray(stack, posed_vertices, bones, matrices, segments):
    """(maxStrayMm, worstPart) of a rigid id: how far its parts drift."""
    lookup = bone_lookup(bones)
    transforms = np.asarray(matrices, dtype=np.float64).reshape(-1, 4, 4)
    worst_mm = 0.0
    worst_part = None
    for part, span in zip(stack["mesh"]["parts"], stack["spans"]):
        index = lookup[segment_bone(segments[0], part_side(part), lookup)]
        bone = bones[index]
        head = np.asarray(bone["head"], dtype=np.float64)
        tail = np.asarray(bone["tail"], dtype=np.float64)
        start = int(span["start"])
        count = int(span["count"])
        stray = stray_audit(
            stack["vertices"][start:start + count],
            posed_vertices[start:start + count],
            (head, tail),
            bone_segment(transforms[index], head, tail),
        )
        if worst_part is None or stray > worst_mm:
            worst_mm, worst_part = stray, part_object_name(part)
    return worst_mm, worst_part


# -- meshes ---------------------------------------------------------------


def build_meshes(cache_dir, vocab_path, floor_z, extra_vocab_paths=()):
    """Load the drawable ids in the side-view frame; also return missing ids."""
    bp = bp3d.Bp3d(cache_dir)
    result = bp3d.vocab_parts(bp, vocab_path, extra_vocab_paths)
    meshes = []
    for entry in result.entries:
        parts = []
        for part in entry["parts"]:
            verts = to_side_view(part["vertices"], floor_z)
            if len(verts) == 0:
                continue
            parts.append(
                {
                    "side": part["side"],
                    "elementId": part.get("elementId"),
                    "name": part.get("name"),
                    "vertices": verts,
                    "faces": np.asarray(part["faces"], dtype=np.int64).reshape(-1, 3),
                }
            )
        if parts:
            meshes.append({"id": entry["id"], "layer": entry["layer"], "area": entry["area"], "parts": parts})
    return meshes, list(result.missing)


def stack_parts(parts):
    """One id's parts as (vertices, faces, spans) in one coordinate list."""
    chunks = []
    faces = []
    spans = []
    start = 0
    for part in parts:
        count = len(part["vertices"])
        spans.append({"side": part["side"], "start": start, "count": count})
        chunks.append(part["vertices"])
        faces.append(part["faces"] + start)
        start += count
    vertices = np.vstack(chunks)
    stacked_faces = np.vstack(faces) if faces else np.zeros((0, 3), dtype=np.int64)
    return vertices, stacked_faces.astype(np.int64), spans


def split_by_side(parts, spans, posed):
    """Group an id's posed vertices into right/left/mid objects for writing."""
    groups = []
    for side in SIDES:
        chunks = []
        faces = []
        offset = 0
        for part, span in zip(parts, spans):
            if span["side"] != side or span["count"] == 0:
                continue
            chunks.append(posed[span["start"] : span["start"] + span["count"]])
            faces.append(part["faces"] + offset)
            offset += span["count"]
        if not chunks:
            continue
        group_faces = np.vstack(faces) if faces else np.zeros((0, 3), dtype=np.int64)
        if len(group_faces) == 0:
            continue
        groups.append((side, np.vstack(chunks), group_faces))
    return groups


def part_object_name(part):
    """``<side>|<elementId>|<partName>``: one OBJ object per BodyParts3D part."""
    side = str(part.get("side") or "mid")
    element_id = part.get("elementId")
    name = part.get("name")
    return "%s|%s|%s" % (
        side,
        "unknown" if element_id in (None, "") else str(element_id),
        "part" if name in (None, "") else str(name),
    )


def part_objects(parts, spans, posed):
    """One (name, vertices, faces) group per part, its faces re-indexed from 0."""
    groups = []
    for part, span in zip(parts, spans):
        if span["count"] == 0:
            continue
        faces = np.asarray(part["faces"], dtype=np.int64).reshape(-1, 3)
        if len(faces) == 0:
            continue
        chunk = posed[span["start"] : span["start"] + span["count"]]
        groups.append((part_object_name(part), chunk, faces))
    return groups


def write_posed_obj(path, groups, note):
    """One OBJ: one ``o`` object per group, 1-based indices global in the file."""
    lines = ["# %s" % note] if note else []
    vertex_index = 1
    for name, vertices, faces in groups:
        lines.append("o " + name)
        for vertex in vertices:
            lines.append("v %.4f %.4f %.4f" % (float(vertex[0]), float(vertex[1]), float(vertex[2])))
        for face in faces:
            lines.append(
                "f %d %d %d" % (int(face[0]) + vertex_index, int(face[1]) + vertex_index, int(face[2]) + vertex_index)
            )
        vertex_index += len(vertices)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")


# -- blender engine -------------------------------------------------------


def _import_bpy():
    try:
        import bpy  # noqa: F401  (only the blender engine may touch it)
    except ImportError as exc:
        raise SystemExit("bpy_pose: the blender engine needs Blender's bundled python: %s" % exc)
    return bpy


def build_armature(bpy, bones):
    """Armature object whose bones are the rig, no parents, no connections."""
    data = bpy.data.armatures.new("ramble_rig")
    obj = bpy.data.objects.new("ramble_rig", data)
    bpy.context.scene.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    for bone in bones:
        edit_bone = data.edit_bones.new(bone["name"])
        head = np.asarray(bone["head"], dtype=np.float64)
        tail = np.asarray(bone["tail"], dtype=np.float64)
        if float(np.linalg.norm(tail - head)) < ZERO_LENGTH_MM:
            tail = head + np.asarray(STANDIN_DIRECTION, dtype=np.float64)
        edit_bone.head = tuple(float(value) for value in head)
        edit_bone.tail = tuple(float(value) for value in tail)
        edit_bone.roll = 0.0
        edit_bone.use_connect = False
    bpy.ops.object.mode_set(mode="OBJECT")
    return obj, data


def build_mesh_object(bpy, mesh_id, stack, armature_object, bones):
    """Mesh object with one vertex group per bone and an Armature modifier."""
    mesh = bpy.data.meshes.new("ramble_" + str(mesh_id))
    verts = [tuple(float(value) for value in vertex) for vertex in stack["vertices"]]
    faces = [tuple(int(index) for index in face) for face in stack["faces"]]
    mesh.from_pydata(verts, [], faces)
    mesh.update()

    obj = bpy.data.objects.new("ramble_" + str(mesh_id), mesh)
    bpy.context.scene.collection.objects.link(obj)

    weights = stack["weights"]
    for column, bone in enumerate(bones):
        group = obj.vertex_groups.new(name=bone["name"])
        column_weights = weights[:, column]
        for vertex_index in np.nonzero(column_weights)[0]:
            group.add([int(vertex_index)], float(column_weights[vertex_index]), "REPLACE")

    modifier = obj.modifiers.new(name="Armature", type="ARMATURE")
    modifier.object = armature_object
    modifier.use_deform_preserve_volume = False
    return obj


def blender_pose(stacks, bones, matrices):
    """Deform every id with a real armature; returns {id: posed vertices}.

    Each per-bone matrix already carries the rotation and the scale along the
    bone's own axis, so ``pb.matrix = M @ bone.matrix_local`` gives the pose
    bone a plain bone-local Y scale next to the rotation.
    """
    bpy = _import_bpy()
    from mathutils import Matrix

    armature_object, armature_data = build_armature(bpy, bones)
    objects = {}
    for mesh_id, stack in stacks.items():
        objects[mesh_id] = build_mesh_object(bpy, mesh_id, stack, armature_object, bones)

    for bone, matrix in zip(bones, matrices):
        pose_bone = armature_object.pose.bones[bone["name"]]
        pose_bone.rotation_mode = "QUATERNION"
        transform = Matrix([[float(value) for value in row] for row in matrix])
        rest = armature_data.bones[bone["name"]].matrix_local
        pose_bone.matrix = transform @ rest
    bpy.context.view_layer.update()

    depsgraph = bpy.context.evaluated_depsgraph_get()
    posed = {}
    for mesh_id, obj in objects.items():
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        coords = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
        mesh.vertices.foreach_get("co", coords)
        posed[mesh_id] = coords.reshape(-1, 3).astype(np.float64)
        evaluated.to_mesh_clear()
    return posed


def verify_against_numpy(stacks, posed):
    """Largest absolute per-vertex difference between Blender and LBS."""
    per_id = {}
    for mesh_id, stack in stacks.items():
        expected = apply_lbs(stack["vertices"], stack["weights"], stack["matrices"])
        difference = np.abs(expected - posed[mesh_id])
        per_id[mesh_id] = float(difference.max()) if difference.size else 0.0
    return {
        "maxDiffMm": max(per_id.values()) if per_id else 0.0,
        "perIdMaxDiffMm": {key: round(value, 6) for key, value in per_id.items()},
    }


# -- command line ---------------------------------------------------------


def script_args(argv=None):
    """Our arguments: everything after the ``--`` Blender passes through."""
    args = list(sys.argv[1:] if argv is None else argv)
    if "--" in args:
        args = args[args.index("--") + 1 :]
    return args


def parse_args(args):
    parser = argparse.ArgumentParser(
        prog="bpy_pose.py",
        description="Pose BodyParts3D parts with the RAMBLE rig.",
    )
    parser.add_argument("--cache", required=True, help="BodyParts3D cache directory")
    parser.add_argument("--vocab", required=True, help="vocab.json (a merged document is accepted)")
    parser.add_argument(
        "--extra-vocab",
        action="append",
        default=[],
        metavar="FILE",
        help="a vocab-detail.json style file whose entries are appended (repeatable)",
    )
    parser.add_argument("--rig", required=True, help="rig.json")
    parser.add_argument(
        "--binding",
        default="",
        help="binding.json (default: %s next to the rig file)" % DEFAULT_BINDING_NAME,
    )
    parser.add_argument("--landmarks", required=True, help="landmarks.json")
    parser.add_argument("--pose", required=True, help="pose.json")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--only", default="", help="comma separated ids to pose")
    parser.add_argument("--engine", choices=("blender", "numpy"), default="blender")
    parser.add_argument(
        "--rigid-lengths",
        action="store_true",
        help="keep every bone its own rest length (scale 1.0) and record the tail miss instead of stretching",
    )
    parser.add_argument("--verify", action="store_true", help="also run LBS and record the difference")
    parser.add_argument("--variant-note", default="", help="free text recorded in the manifest")
    return parser.parse_args(args)


def load_json(path, label):
    if not os.path.isfile(path):
        raise SystemExit("bpy_pose: missing %s file: %s" % (label, path))
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def progress(message):
    print("[pose] " + message, flush=True)


def select_meshes(meshes, only):
    """Meshes in the requested order; ids no mesh exists for go to ``unknown``."""
    if not only:
        return list(meshes), []
    by_id = {mesh["id"]: mesh for mesh in meshes}
    selected = []
    unknown = []
    for wanted in [item.strip() for item in only.split(",") if item.strip()]:
        if wanted in by_id:
            selected.append(by_id[wanted])
        else:
            unknown.append(wanted)
    return selected, unknown


def run(argv=None):
    """Resolve, weight, deform and write; returns the manifest it wrote."""
    args = parse_args(script_args(argv))
    started = time.perf_counter()

    rig = load_json(args.rig, "rig")
    landmark_data = load_json(args.landmarks, "landmarks")
    pose = load_json(args.pose, "pose")
    binding_path = args.binding or os.path.join(
        os.path.dirname(os.path.abspath(args.rig)), DEFAULT_BINDING_NAME
    )
    binding = load_binding(binding_path)
    if not os.path.isdir(args.cache):
        raise SystemExit("bpy_pose: missing BodyParts3D cache directory: %s" % args.cache)
    if not os.path.isfile(args.vocab):
        raise SystemExit("bpy_pose: missing vocab file: %s" % args.vocab)
    try:
        floor_z = float(landmark_data["floorZ"])
    except (KeyError, TypeError):
        raise SystemExit("bpy_pose: landmarks file has no floorZ")
    if not rig.get("bones"):
        raise SystemExit("bpy_pose: rig file has no bones")
    load_seconds = time.perf_counter() - started
    progress(
        "load %.2fs bones=%d binding=%d pose=%s#%s"
        % (load_seconds, len(rig["bones"]), len(binding), pose.get("entry"), pose.get("position"))
    )

    stage = time.perf_counter()
    meshes, missing = build_meshes(args.cache, args.vocab, floor_z, args.extra_vocab)
    resolve_seconds = time.perf_counter() - stage
    progress("resolve %.2fs ids=%d missing=%d" % (resolve_seconds, len(meshes), len(missing)))

    selected, unknown = select_meshes(meshes, args.only)
    if unknown:
        unresolved = [mesh_id for mesh_id in unknown if mesh_id in missing]
        absent = [mesh_id for mesh_id in unknown if mesh_id not in missing]
        if unresolved:
            progress("skip %d id(s) with no mesh: %s" % (len(unresolved), ",".join(unresolved)))
        if absent:
            raise SystemExit("bpy_pose: no such vocabulary id: %s" % ",".join(absent))

    stage = time.perf_counter()
    bones, matrices = bone_matrices(rig, landmark_data, pose, rigid_lengths=args.rigid_lengths)
    bones_seconds = time.perf_counter() - stage
    progress("bones %.2fs count=%d" % (bones_seconds, len(bones)))

    # The spine is measured from the whole resolved vocabulary, not only the ids
    # this run poses, so ``--only`` never silently drops a vertebra.
    stage = time.perf_counter()
    rest_vertices = mesh_rest_vertices(meshes, SPINE_REST_IDS)
    bones, matrices, spine_report = pose_spine_bones(
        rig, bones, matrices, landmark_data, pose, rest_vertices
    )
    spine_seconds = time.perf_counter() - stage
    progress(
        "spine %.2fs bones=%d trunk=%.3fdeg neck=%.3fdeg"
        % (spine_seconds, len(bones), spine_report["trunkTotalDeg"], spine_report["neckTotalDeg"])
    )
    tail_error_mm, tail_error_bone = max_tail_error(bones, rig)

    stage = time.perf_counter()
    stacks = {}
    for mesh in selected:
        vertices, faces, spans = stack_parts(mesh["parts"])
        mode, segments = binding_entry(binding, mesh["id"])
        stacks[mesh["id"]] = {
            "mesh": mesh,
            "vertices": vertices,
            "faces": faces,
            "spans": spans,
            "mode": mode,
            "segments": segments,
            "matrices": matrices,
        }
    stack_seconds = time.perf_counter() - stage
    progress("stack %.2fs ids=%d" % (stack_seconds, len(stacks)))

    # Now that the bone parts are stacked and before the skin is weighted: every
    # rigid-bound bone vertex of the rest pose is a sample of its own bone mesh,
    # and the skin is labelled by the nearest sample, not by the bone axis.
    stage = time.perf_counter()
    lookup = bone_lookup(bones)
    cloud_vertices, cloud_labels = bone_mesh_cloud(stacks, bones, lookup)
    skin_label_counts = {}
    skin_fallback_vertices = 0
    for mesh_id, stack in stacks.items():
        stack["labels"] = None
        if stack["mode"] != "all":
            continue
        labels, fallback = skin_labels(stack["vertices"], bones, cloud_vertices, cloud_labels)
        stack["labels"] = labels
        skin_fallback_vertices += int(np.count_nonzero(fallback))
        bone_names, counts = np.unique(labels, return_counts=True)
        for index, count in zip(bone_names, counts):
            name = str(bones[int(index)]["name"])
            skin_label_counts[name] = skin_label_counts.get(name, 0) + int(count)
    labels_seconds = time.perf_counter() - stage
    progress(
        "labels %.2fs boneVertices=%d fallback=%d"
        % (labels_seconds, len(cloud_vertices), skin_fallback_vertices)
    )

    stage = time.perf_counter()
    attach_records = {}
    for mesh_id, stack in stacks.items():
        records = []
        weights, _mode = mesh_weights(
            stack["mesh"]["parts"],
            bones,
            binding,
            mesh_id,
            stack["labels"],
            (cloud_vertices, cloud_labels),
            records,
        )
        stack["weights"] = weights
        attach_records[mesh_id] = records
    total_vertices = sum(len(stack["vertices"]) for stack in stacks.values())
    weights_seconds = time.perf_counter() - stage
    progress("weights %.2fs vertices=%d" % (weights_seconds, total_vertices))

    stage = time.perf_counter()
    verify = None
    if args.engine == "blender":
        posed = blender_pose(stacks, bones, matrices)
        if args.verify:
            verify = verify_against_numpy(stacks, posed)
            progress("verify maxDiffMm=%.6f" % verify["maxDiffMm"])
    else:
        posed = {
            mesh_id: apply_lbs(stack["vertices"], stack["weights"], matrices)
            for mesh_id, stack in stacks.items()
        }
        if args.verify:
            progress("verify skipped: the numpy engine is the reference")
    deform_seconds = time.perf_counter() - stage
    progress("deform %.2fs engine=%s" % (deform_seconds, args.engine))
    spine_report["atlasOccipitalGapMm"] = spine_gap_report(rest_vertices, posed)

    # The anchors hold a touching vertex onto its bone vertex through the pose,
    # so the drift is the same contact measured on the posed bone cloud.
    stage = time.perf_counter()
    posed_cloud = pose_bone_cloud(cloud_vertices, cloud_labels, matrices)
    attach_report = attachment_audit(attach_records, stacks, posed, cloud_vertices, posed_cloud)
    attach_seconds = time.perf_counter() - stage
    progress("attach %.2fs drift=%.6fmm" % (attach_seconds, attach_report["driftMm"]))

    stage = time.perf_counter()
    posed_dir = os.path.join(args.out, "posed")
    os.makedirs(posed_dir, exist_ok=True)
    ids_report = {}
    rigid_strays = {}
    for mesh_id, stack in stacks.items():
        parts = stack["mesh"]["parts"]
        if mesh_id == bp3d.SKIN_NAME:
            groups = split_by_side(parts, stack["spans"], posed[mesh_id])
        else:
            groups = part_objects(parts, stack["spans"], posed[mesh_id])
        write_posed_obj(
            os.path.join(posed_dir, mesh_id + ".obj"),
            groups,
            "%s posed with the ramble rig (%s engine)" % (mesh_id, args.engine),
        )
        side_totals = {}
        for part in parts:
            side = str(part.get("side") or "mid")
            bucket = side_totals.setdefault(side, {"vertices": 0, "faces": 0})
            bucket["vertices"] += int(len(part["vertices"]))
            bucket["faces"] += int(len(part["faces"]))
        ids_report[mesh_id] = {
            "vertices": int(len(stack["vertices"])),
            "faces": int(len(stack["faces"])),
            "binding": stack["mode"],
            "sides": side_totals,
            "objects": [
                {"name": name, "vertices": int(len(vertices)), "faces": int(len(faces))}
                for name, vertices, faces in groups
            ],
        }
        if stack["mode"] == "rigid":
            stray_mm, worst_part = rigid_stray(stack, posed[mesh_id], bones, matrices, stack["segments"])
            ids_report[mesh_id]["maxStrayMm"] = round(stray_mm, 6)
            ids_report[mesh_id]["worstPart"] = worst_part
            rigid_strays[mesh_id] = stray_mm
    write_seconds = time.perf_counter() - stage

    manifest = {
        "engine": args.engine,
        "ids": ids_report,
        "missing": missing,
        "strayMm": round(max(rigid_strays.values()) if rigid_strays else 0.0, 6),
        # One entry per PART of every blended muscle: where its anchors put the
        # origin (the trunk-nearer end) and the insertion, whether the binding
        # map's pair had to stand in for a footprint, and how far a touching
        # vertex came off its bone.
        "anchors": attach_report["anchors"],
        "attachmentDriftMm": round(float(attach_report["driftMm"]), 6),
        "attachmentDriftWorst": attach_report["driftWorst"],
        # One entry per bone the skin was labelled with (a fallback vertex is
        # labelled too, by its axis nearest bone), and how many fell back.
        "skinLabels": dict(sorted(skin_label_counts.items())),
        "skinFallbackVertices": int(skin_fallback_vertices),
        "spine": {
            "jointDeg": {name: round(float(value), 4) for name, value in spine_report["jointDeg"].items()},
            "trunkTotalDeg": round(float(spine_report["trunkTotalDeg"]), 4),
            "neckTotalDeg": round(float(spine_report["neckTotalDeg"]), 4),
            "fitResidualDeg": round(float(spine_report["fitResidualDeg"]), 4),
            "shoulderErrorMm": round(float(spine_report["shoulderErrorMm"]), 4),
            "armOffsetMm": {
                side: round(float(value), 4) for side, value in spine_report["armOffsetMm"].items()
            },
            "headCentreErrorMm": round(float(spine_report["headCentreErrorMm"]), 4),
            "atlasOccipitalGapMm": {
                key: (None if value is None else round(float(value), 4))
                for key, value in spine_report["atlasOccipitalGapMm"].items()
            },
        },
        "bones": [
            {
                "name": bone["name"],
                "thetaDeg": round(bone["thetaDeg"], 4),
                "scale": round(bone["scale"], 6),
                "scaleClamped": bone["scaleClamped"],
                "tailErrorMm": round(bone["tailErrorMm"], 4),
            }
            for bone in bones
        ],
        # Native lengths: every bone keeps its own, and the tail miss is how far
        # that puts the bone's far end from the figure's joint, over the rig
        # bones the vertebra chain does not re-point.
        "rigidLengths": bool(args.rigid_lengths),
        "maxTailErrorMm": round(float(tail_error_mm), 4),
        "maxTailErrorBone": tail_error_bone,
        "timingsSeconds": {
            "load": round(load_seconds, 3),
            "resolve": round(resolve_seconds, 3),
            "bones": round(bones_seconds, 3),
            "spine": round(spine_seconds, 3),
            "stack": round(stack_seconds, 3),
            "labels": round(labels_seconds, 3),
            "weights": round(weights_seconds, 3),
            "deform": round(deform_seconds, 3),
            "attachment": round(attach_seconds, 3),
            "write": round(write_seconds, 3),
            "total": round(time.perf_counter() - started, 3),
        },
    }
    if verify is not None:
        manifest["verify"] = verify
    if args.variant_note:
        manifest["variantNote"] = args.variant_note

    manifest_path = os.path.join(posed_dir, "_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)
        handle.write("\n")
    progress("write %.2fs ids=%d manifest=%s" % (write_seconds, len(ids_report), manifest_path))
    progress("total %.2fs" % (time.perf_counter() - started))
    return manifest


def main(argv=None):
    try:
        run(argv)
    except (OSError, KeyError, TypeError, ValueError, AttributeError) as exc:
        raise SystemExit("bpy_pose: %s" % exc)


if __name__ == "__main__":
    main()