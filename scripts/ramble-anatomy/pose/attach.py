# SPDX-License-Identifier: GPL-3.0-or-later
"""Anchor a muscle at its real origin and insertion footprints.

A muscle mesh touches a bone mesh only where it attaches: the vertices of its
origin and insertion footprints come within a couple of millimetres of a vertex
of that bone (the gastrocnemius touches the femur, the deltoid the clavicle and
the scapula, the splenius capitis the cervical vertebrae and the temporal bone).
Between the two footprints the belly is free. The v2 weighting blended every
vertex of a muscle between two whole segments by distance, so the two ends slid
off their bones as soon as the joint between them turned.

This module reads the contact footprints off the geometry itself
(:func:`nearest_contact`), calls every bone a footprint touches an ANCHOR, and
pins every touching vertex rigidly to the bone it touches, so an attachment can
never slide off its bone. The free belly between the footprints is weighted one
of two ways, chosen by the caller:

* ``belly=None`` — the belly blends by where the vertex sits along the origin ->
  insertion path (:func:`path_axis`, :func:`path_coordinate`,
  :func:`_anchor_pattern`);
* ``belly`` given — the belly rides the caller's own blend of the segments the
  binding names, and near a footprint it fades into that footprint's bone
  (:func:`_pin_and_belly`). A two-joint muscle whose path happens to run from
  the trunk to a limb bone keeps its whole belly on the two bones it really
  crosses instead of splitting it between the two bones at its ends.

:func:`attachment_drift` measures how far a touching vertex came off its bone
vertex between the rest pose and the posed one.

Everything is millimetres in the side-view frame (X forward, Y toward the
viewer, Z up), and every function is pure: no module state, numpy only, no
scipy.

A bone is called an anchor when at least :data:`MIN_CONTACT` vertices of the
part touch it, so one stray vertex near a bone cannot pull a whole muscle onto
it. Its footprint is the band of the path between the 5th and the 95th
percentile of the path coordinates of the vertices that touch it, and the path
order of the anchors (by the mean of those coordinates) is what the belly
blends across.

The two ends are named in ANATOMICAL order (:func:`_anatomical_ends`): the
``origin`` is the end whose bone is nearer the trunk, the ``insertion`` the
other, whatever way the path axis happens to run.

Three cases the caller may hand us:

* two or more anchors — the footprints are the two ends, and the belly in
  between is a smoothstep transition between neighbouring anchors only (in the
  path mode; the pin mode takes the caller's ``belly`` instead);
* exactly one anchor — the binding map's ``blend`` pair names the other bone,
  and that bone is INFERRED as the far end of the path (the last
  :data:`INFERRED_FRACTION` of it), reported as ``inferred``;
* no anchor at all — nothing touches a bone, so in the path mode the part
  keeps the v2 behaviour of one smoothstep between the first two fallback bones
  over its whole path range, reported as ``fallbackUsed``. With fewer than two
  fallback bones every vertex goes to the one there is, or to bone 0 when there
  is none, and the report says ``unbound``. The pin mode keeps the caller's
  ``belly`` for every free vertex, pins whatever did touch a bone, and reports
  the same fields.
"""

import numpy as np

#: Default reach of a contact: a muscle vertex within this distance of a bone
#: vertex touches that bone. Tunable, unverified.
REACH_MM = 3.0
#: Default number of touching vertices that make a bone an anchor. Tunable,
#: unverified.
MIN_CONTACT = 8
#: Default reach of a footprint pin, millimetres: a free vertex nearer than this
#: to a touching vertex mixes its belly row with that footprint's bone, and one
#: farther from every footprint keeps its belly row as it is. Tunable, unverified.
FALLOFF_MM = 40.0
#: Percentiles of the touching vertices' path coordinates that bound a footprint.
FOOTPRINT_PERCENTILES = (5.0, 95.0)
#: Share of the path range an inferred far end covers. Tunable, unverified.
INFERRED_FRACTION = 0.10
#: Narrowest smoothstep transition, millimetres, so a zero gap stays a step.
MIN_GAP_MM = 1.0
#: Bits per axis in the packed integer cell key; a side-view cell stays inside.
CELL_KEY_BITS = 21
#: Packed-key bias, so a cell coordinate is never negative before packing.
CELL_KEY_OFFSET = 1 << (CELL_KEY_BITS - 1)
#: The 27 cells a point may share a reach with: its own and its neighbours'.
CELL_OFFSETS = tuple(
    (dx, dy, dz)
    for dx in (-1, 0, 1)
    for dy in (-1, 0, 1)
    for dz in (-1, 0, 1)
)
STANDIN_AXIS = (1.0, 0.0, 0.0)


# -- arguments ------------------------------------------------------------


def _millimetres(value, name):
    """(N, 3) float array out of a point list, with an error naming ``name``."""
    try:
        array = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError):
        raise ValueError("%s must be an array of millimetres" % name)
    if array.size == 0:
        return np.zeros((0, 3), dtype=np.float64)
    if array.ndim != 2 or array.shape[1] != 3:
        try:
            array = array.reshape(-1, 3)
        except ValueError:
            raise ValueError(
                "%s must be an (N, 3) array of millimetres, got shape %s" % (name, array.shape)
            )
    return array


def _indices(value, name, length=None, length_of="row"):
    """(N,) int array out of an index list, with an error naming ``name``."""
    try:
        array = np.asarray(value, dtype=np.int64)
    except (TypeError, ValueError):
        raise ValueError("%s must be whole numbers" % name)
    array = array.reshape(-1)
    if length is not None and len(array) != length:
        raise ValueError(
            "%s must hold one entry per %s (%d), got %d" % (name, length_of, length, len(array))
        )
    return array


def _bone_count(value):
    """A positive whole number of bones, with an error naming the argument."""
    if isinstance(value, (bool, np.bool_)):
        raise ValueError("bone_count must be a whole number of bones, got %r" % (value,))
    try:
        count = int(value)
        exact = float(value) == float(count)
    except (TypeError, ValueError):
        raise ValueError("bone_count must be a whole number of bones, got %r" % (value,))
    if not exact:
        raise ValueError("bone_count must be a whole number of bones, got %r" % (value,))
    if count < 1:
        raise ValueError("bone_count must be at least 1, got %r" % (value,))
    return count


def _minimum_contact(value):
    """A positive whole number of touching vertices."""
    try:
        count = int(value)
        exact = float(value) == float(count)
    except (TypeError, ValueError):
        raise ValueError("min_contact must be a whole number of vertices, got %r" % (value,))
    if not exact:
        raise ValueError("min_contact must be a whole number of vertices, got %r" % (value,))
    if count < 1:
        raise ValueError("min_contact must be at least 1, got %r" % (value,))
    return count


def _falloff_mm(value):
    """A positive reach of a footprint pin, in millimetres."""
    try:
        reach = float(value)
    except (TypeError, ValueError):
        raise ValueError("falloff_mm must be a number of millimetres, got %r" % (value,))
    if not np.isfinite(reach) or not reach > 0.0:
        raise ValueError("falloff_mm must be positive, got %r" % (value,))
    return reach


def _belly_matrix(value, rows, bone_count):
    """(N, bone_count) belly weights, or None when the caller handed none in."""
    if value is None:
        return None
    try:
        array = np.asarray(value, dtype=np.float64)
    except (TypeError, ValueError):
        raise ValueError("belly must be a weight matrix of %d bones" % (bone_count,))
    if array.size == 0:
        array = array.reshape(0, bone_count)
    if array.ndim != 2 or array.shape != (rows, bone_count):
        raise ValueError(
            "belly must be one row per vertex and one column per bone (%d, %d), got shape %s"
            % (rows, bone_count, array.shape)
        )
    if not np.all(np.isfinite(array)):
        raise ValueError("belly must hold finite weights")
    return array


def _trunk_rank(value, bone_count):
    """One trunk distance rank per bone (smaller is nearer), or None for none.

    The caller ranks its own bones, so this module needs no bone names: the
    rank is only used to say which end of a part is its origin and which its
    insertion (:func:`_anatomical_ends`).
    """
    if value is None:
        return None
    try:
        table = np.asarray(value, dtype=np.float64).reshape(-1)
    except (TypeError, ValueError):
        raise ValueError("trunk_rank must hold one rank per bone")
    if len(table) != bone_count:
        raise ValueError(
            "trunk_rank must hold one rank per bone (%d), got %d" % (bone_count, len(table))
        )
    if not np.all(np.isfinite(table)):
        raise ValueError("trunk_rank must hold finite ranks")
    return table


def _bone_indices(value, name, bone_count):
    """The bone indices of a fallback list, each below ``bone_count``."""
    table = _indices(value if value is not None else (), name)
    if table.size and (int(table.min()) < 0 or int(table.max()) >= bone_count):
        raise ValueError(
            "%s must name bones below bone_count (%d), got %s"
            % (name, bone_count, sorted({int(item) for item in table}))
        )
    return table


# -- voxel hash -----------------------------------------------------------


def _voxel_cells(points, cell_mm):
    """Integer cell coordinates of every point (floor, so the cells tile space)."""
    return np.floor(points / float(cell_mm)).astype(np.int64)


def _cell_keys(cells):
    """One int64 key per cell, so cells sort, compare and search as numbers."""
    shifted = np.asarray(cells, dtype=np.int64).reshape(-1, 3) + CELL_KEY_OFFSET
    if shifted.size and (shifted.min() < 0 or shifted.max() >= (1 << CELL_KEY_BITS)):
        raise ValueError("a contact cell coordinate is outside the packed key range")
    return (shifted[:, 0] << (2 * CELL_KEY_BITS)) | (shifted[:, 1] << CELL_KEY_BITS) | shifted[:, 2]


# -- contacts -------------------------------------------------------------


def nearest_contact(points, bone_vertices, bone_labels, reach_mm=REACH_MM):
    """The nearest bone vertex of every point, within ``reach_mm``.

    Returns ``(distance, label, bone_vertex_index)``, three (N,) arrays: for each
    point the nearest bone vertex no farther than ``reach_mm``, its bone label
    and its index into ``bone_vertices``. A point with nothing in reach comes
    back as ``(inf, -1, -1)``, so ``np.isfinite(distance)`` is the contact mask.
    An exact tie goes to the lower bone vertex index.

    The bone cloud is hashed into cells ``reach_mm`` wide and every point probes
    the 27 cells around its own — vectorised: the 27 offsets are walked, each
    probe key looked up with ``np.searchsorted`` on the sorted packed keys — so
    the nearest bone vertex is always inside the probed cells and no pair scan
    is needed.
    """
    verts = _millimetres(points, "points")
    bones = _millimetres(bone_vertices, "bone_vertices")
    labels = _indices(bone_labels, "bone_labels", len(bones), "bone vertex")
    try:
        reach = float(reach_mm)
    except (TypeError, ValueError):
        raise ValueError("reach_mm must be a number of millimetres, got %r" % (reach_mm,))
    if not reach > 0.0:
        raise ValueError("reach_mm must be positive, got %r" % (reach_mm,))

    distance = np.full(len(verts), np.inf, dtype=np.float64)
    label = np.full(len(verts), -1, dtype=np.int64)
    index = np.full(len(verts), -1, dtype=np.int64)
    if len(verts) == 0 or len(bones) == 0:
        return distance, label, index

    bone_keys = _cell_keys(_voxel_cells(bones, reach))
    order = np.argsort(bone_keys, kind="stable")
    sorted_keys = bone_keys[order]
    cells = _voxel_cells(verts, reach)

    looking_parts = []
    bone_parts = []
    for offset in CELL_OFFSETS:
        probe = _cell_keys(cells + np.asarray(offset, dtype=np.int64))
        left = np.searchsorted(sorted_keys, probe, side="left")
        right = np.searchsorted(sorted_keys, probe, side="right")
        counts = right - left
        total = int(counts.sum())
        if total == 0:
            continue
        looking_parts.append(np.repeat(np.arange(len(verts)), counts))
        starts = np.repeat(left, counts)
        within = np.arange(total) - np.repeat(np.cumsum(counts) - counts, counts)
        bone_parts.append(order[starts + within])
    if not looking_parts:
        return distance, label, index

    looking = np.concatenate(looking_parts)
    bone_ids = np.concatenate(bone_parts)
    deltas = bones[bone_ids] - verts[looking]
    span = np.einsum("ij,ij->i", deltas, deltas)
    # Nearest first; an equal distance is decided by the lower bone vertex index.
    ranked = np.lexsort((bone_ids, span, looking))
    chosen = looking[ranked]
    winner = ranked[np.flatnonzero(np.r_[True, chosen[1:] != chosen[:-1]])]
    nearest = np.sqrt(span[winner])
    in_reach = nearest <= reach
    rows = looking[winner][in_reach]
    distance[rows] = nearest[in_reach]
    index[rows] = bone_ids[winner][in_reach]
    label[rows] = labels[index[rows]]
    return distance, label, index


# -- the origin -> insertion path -----------------------------------------


def path_axis(vertices):
    """``(centre, unit axis)``: the first principal axis of the vertices.

    The centre is the mean of the vertices and the axis the first right
    singular vector of the centred points (SVD), so it is the direction the
    muscle runs in. Its sign is fixed so the largest component is positive, and
    a degenerate cloud (one vertex, or all vertices identical) takes the X axis.
    """
    verts = _millimetres(vertices, "vertices")
    standin = np.asarray(STANDIN_AXIS, dtype=np.float64)
    if len(verts) == 0:
        return np.zeros(3, dtype=np.float64), standin.copy()
    centre = verts.mean(axis=0)
    if len(verts) < 2:
        return centre, standin.copy()
    try:
        _u, _s, vt = np.linalg.svd(verts - centre, full_matrices=False)
    except np.linalg.LinAlgError:
        raise ValueError("vertices have no principal axis: the decomposition did not converge")
    if vt.shape[0] == 0:
        return centre, standin.copy()
    axis = np.asarray(vt[0], dtype=np.float64)
    if axis[int(np.argmax(np.abs(axis)))] < 0.0:
        axis = -axis
    length = float(np.linalg.norm(axis))
    if length <= 0.0:
        return centre, standin.copy()
    return centre, axis / length


def path_coordinate(vertices, centre, axis):
    """(N,) millimetres of each vertex along the path: ``(v - centre) . axis``."""
    verts = _millimetres(vertices, "vertices")
    centres = _millimetres(centre, "centre")
    if len(centres) != 1:
        raise ValueError("centre must be one point (3,), got %d points" % len(centres))
    directions = _millimetres(axis, "axis")
    if len(directions) != 1:
        raise ValueError("axis must be one direction (3,), got %d" % len(directions))
    return (verts - centres[0]) @ directions[0]


def smoothstep(value):
    """``x*x*(3-2x)`` on [0, 1], clamped outside it."""
    x = np.clip(np.asarray(value, dtype=np.float64), 0.0, 1.0)
    return x * x * (3.0 - 2.0 * x)


# -- weights --------------------------------------------------------------


def _footprints(coordinates, label, contact, min_contact):
    """One anchor per bone touched by ``min_contact`` vertices, along the path.

    Each anchor is a dict with its ``bone`` index, how many ``vertices`` touch
    it, the ``meanMm`` of their path coordinates and the ``loMm``/``hiMm``
    percentiles of them (:data:`FOOTPRINT_PERCENTILES`). Sorted by ``meanMm``,
    ties by bone index.
    """
    anchors = []
    if not contact.any():
        return anchors
    touched = label[contact]
    coordinates = coordinates[contact]
    low_percentile, high_percentile = FOOTPRINT_PERCENTILES
    for bone in np.unique(touched):
        values = coordinates[touched == bone]
        if len(values) < min_contact:
            continue
        low, high = np.percentile(values, [low_percentile, high_percentile])
        anchors.append(
            {
                "bone": int(bone),
                "vertices": int(len(values)),
                "meanMm": float(values.mean()),
                "loMm": float(low),
                "hiMm": float(high),
            }
        )
    anchors.sort(key=lambda item: (item["meanMm"], item["bone"]))
    return anchors


def anchor_weights(
    vertices,
    bone_vertices,
    bone_labels,
    bone_count,
    fallback=(),
    reach_mm=REACH_MM,
    min_contact=MIN_CONTACT,
    belly=None,
    falloff_mm=FALLOFF_MM,
    trunk_rank=None,
):
    """``(weights, info)``: footprints pinned, the belly weighted by ``belly``.

    ``vertices`` are the part's own vertices, ``bone_vertices``/``bone_labels``
    the rest-pose bone cloud with the bone index each vertex rides, and
    ``bone_count`` how many columns the weights have. ``fallback`` is the
    binding map's ``blend`` pair resolved to bone indices: it supplies the far
    end when only one anchor exists, and the whole blend when none does.

    A vertex that touches a bone is one-hot on the bone it touches — rigid, so
    it cannot slide off, even when that bone is not an anchor.

    ``belly`` (one row per vertex, ``bone_count`` columns) is the binding's own
    blend for the free belly, the two-segment distance blend the caller hands
    in. Given it, every other vertex gets ``w = (1 - s) * belly_row + s *
    onehot(footprint bone)``, where the footprint is the nearest touching
    vertex of the same part, ``s = smoothstep(1 - d / falloff_mm)`` and a vertex
    no touching vertex comes within ``falloff_mm`` of keeps its belly row.
    Without it, every other vertex takes the anchor whose footprint holds its
    path coordinate, or a smoothstep between the two neighbouring anchors
    otherwise, or the first / last anchor beyond the outermost footprints.

    ``trunk_rank`` ranks the bones by distance from the trunk (smaller is
    nearer); it only decides the reported order of the two ends.

    ``info`` reports ``pathLengthMm``, ``contactVertices``, ``contactFraction``,
    the ``anchors`` sorted along the path, ``origin``/``insertion`` (the two end
    anchors in anatomical order: the trunk-nearer bone first), ``inferred`` for
    an inferred far end, ``fallbackUsed`` for a part with no anchor,
    ``unbound`` for one that had neither an anchor nor a fallback bone,
    ``falloffMm`` and ``mode`` ("pin-and-belly" or "path").
    """
    verts = _millimetres(vertices, "vertices")
    bones = _millimetres(bone_vertices, "bone_vertices")
    labels = _indices(bone_labels, "bone_labels", len(bones), "bone vertex")
    count = _bone_count(bone_count)
    if labels.size and (int(labels.min()) < 0 or int(labels.max()) >= count):
        raise ValueError(
            "bone_labels must name bones below bone_count (%d), got %s"
            % (count, sorted({int(item) for item in labels if item < 0 or item >= count}))
        )
    fallback_bones = _bone_indices(fallback, "fallback", count)
    contacts_needed = _minimum_contact(min_contact)
    belly_rows = _belly_matrix(belly, len(verts), count)
    pin_reach = _falloff_mm(falloff_mm)
    ranks = _trunk_rank(trunk_rank, count)

    total = len(verts)
    weights = np.zeros((total, count), dtype=np.float64)
    distance, label, _index = nearest_contact(verts, bones, labels, reach_mm)
    contact = np.isfinite(distance)
    centre, axis = path_axis(verts)
    coordinate = path_coordinate(verts, centre, axis)
    low_mm = float(coordinate.min()) if total else 0.0
    high_mm = float(coordinate.max()) if total else 0.0
    path_length = high_mm - low_mm
    span = max(path_length, MIN_GAP_MM)
    anchors = _footprints(coordinate, label, contact, contacts_needed)
    inferred = False
    fallback_used = False
    unbound = False
    rows = np.arange(total)

    if not anchors:
        fallback_used = True
        if len(fallback_bones) >= 2:
            origin, insertion = int(fallback_bones[0]), int(fallback_bones[1])
        elif len(fallback_bones) == 1:
            origin = insertion = int(fallback_bones[0])
        else:
            origin = insertion = 0
            unbound = True
    else:
        if len(anchors) == 1:
            anchor = anchors[0]
            partner = next(
                (int(bone) for bone in fallback_bones if int(bone) != anchor["bone"]), None
            )
            if partner is not None:
                # The far end of the path from the anchor, the last
                # INFERRED_FRACTION of it on that side.
                if anchor["meanMm"] <= low_mm + 0.5 * path_length:
                    low, high = high_mm - INFERRED_FRACTION * path_length, high_mm
                else:
                    low, high = low_mm, low_mm + INFERRED_FRACTION * path_length
                anchors.append(
                    {
                        "bone": partner,
                        "vertices": 0,
                        "meanMm": float(low + high) / 2.0,
                        "loMm": float(low),
                        "hiMm": float(high),
                    }
                )
                anchors.sort(key=lambda item: (item["meanMm"], item["bone"]))
                inferred = True
        origin, insertion = _anatomical_ends(anchors, ranks)

    if belly_rows is not None:
        _pin_and_belly(weights, verts, contact, label, belly_rows, pin_reach)
    elif not anchors:
        # Nothing touches a bone: the v2 behaviour, one smoothstep over the whole
        # path range between the binding map's two bones.
        if len(fallback_bones) >= 2:
            first, last = int(fallback_bones[0]), int(fallback_bones[1])
            step = smoothstep((coordinate - low_mm) / span)
            weights[rows, first] += 1.0 - step
            weights[rows, last] += step
        elif len(fallback_bones) == 1:
            weights[:, int(fallback_bones[0])] = 1.0
        else:
            # No anchor, no pair: the one bone there is, or bone 0.
            weights[:, 0] = 1.0
    else:
        _anchor_pattern(weights, coordinate, contact, label, rows, anchors)

    info = {
        "pathLengthMm": float(path_length),
        "contactVertices": int(np.count_nonzero(contact)),
        "contactFraction": float(np.count_nonzero(contact)) / float(total) if total else 0.0,
        "anchors": anchors,
        "origin": int(origin),
        "insertion": int(insertion),
        "inferred": bool(inferred),
        "fallbackUsed": bool(fallback_used),
        "unbound": bool(unbound),
        "falloffMm": float(pin_reach),
        "mode": "path" if belly_rows is None else "pin-and-belly",
    }
    return weights, info


def _anatomical_ends(anchors, rank):
    """``(origin, insertion)``: the trunk-nearer anchor's bone first.

    ``rank`` is the caller's per-bone trunk distance rank, smaller being nearer
    the trunk; without one the path order stands. The anchors are sorted along
    the path, so an equal rank keeps the end with the lower path coordinate as
    the origin.
    """
    origin = anchors[0]
    insertion = anchors[-1]
    if rank is not None and rank[int(insertion["bone"])] < rank[int(origin["bone"])]:
        origin, insertion = insertion, origin
    return int(origin["bone"]), int(insertion["bone"])


def _pin_and_belly(weights, vertices, contact, label, belly, falloff_mm):
    """Fill ``weights`` in place: contacts rigid, each free vertex pin-or-belly.

    A vertex that touches a bone is one-hot on the bone it touches. Every other
    vertex starts from its ``belly`` row and, within ``falloff_mm`` of a
    touching vertex of the same part, mixes towards the bone that vertex
    touches: ``(1 - s) * belly_row + s * onehot(bone)`` with ``s =
    smoothstep(1 - d / falloff_mm)``. The NEAREST touching vertex decides, so a
    vertex within reach of two footprints takes the nearer one; a vertex no
    touching vertex comes near keeps its belly row unchanged.
    """
    rows = np.arange(len(vertices))
    touching = rows[contact]
    weights[touching, label[contact]] = 1.0
    free = rows[~contact]
    weights[free] = belly[free]
    if touching.size == 0 or free.size == 0:
        return weights
    # The same 27-cell hash, one cell = falloff_mm wide: a touching vertex
    # nearer than falloff_mm is always in the probed cells, and one farther away
    # contributes a zero share anyway.
    distance, foot, _index = nearest_contact(
        vertices[free], vertices[touching], label[contact], falloff_mm
    )
    found = np.isfinite(distance)
    if not found.any():
        return weights
    share = smoothstep(1.0 - distance[found] / falloff_mm)
    held = free[found]
    weights[held] *= (1.0 - share)[:, None]
    weights[held, foot[found]] += share
    return weights


def _anchor_pattern(weights, coordinate, contact, label, rows, anchors):
    """Fill ``weights`` in place: contacts rigid, the belly blended by anchors."""
    bones_of = np.asarray([item["bone"] for item in anchors], dtype=np.int64)
    lows = np.asarray([item["loMm"] for item in anchors], dtype=np.float64)
    highs = np.asarray([item["hiMm"] for item in anchors], dtype=np.float64)
    means = np.asarray([item["meanMm"] for item in anchors], dtype=np.float64)

    if contact.any():
        touching = rows[contact]
        weights[touching, label[contact]] = 1.0

    free = rows[~contact]
    if free.size == 0:
        return
    free_mm = coordinate[free]
    inside = (free_mm[:, None] >= lows[None, :]) & (free_mm[:, None] <= highs[None, :])
    held = inside.any(axis=1)
    if held.any():
        # A vertex inside a footprint (two may overlap) takes the nearest mean.
        reach = np.where(inside, np.abs(free_mm[:, None] - means[None, :]), np.inf)
        nearest = np.argmin(reach, axis=1)
        weights[free[held], bones_of[nearest[held]]] = 1.0

    loose = free[~held]
    if loose.size == 0:
        return
    loose_mm = free_mm[~held]
    # How many footprints end before this coordinate; 0 means before the first
    # and len(anchors) means after the last.
    ahead = np.count_nonzero(loose_mm[:, None] > highs[None, :], axis=1)
    before = ahead == 0
    after = ahead >= len(anchors)
    weights[loose[before], bones_of[0]] = 1.0
    weights[loose[after], bones_of[-1]] = 1.0
    between = ~before & ~after
    if not between.any():
        return
    pair = ahead[between] - 1
    middle_mm = loose_mm[between]
    start = highs[pair]
    next_low = lows[pair + 1]
    gap = next_low - start
    overlap = gap <= 0.0
    # Overlapping footprints leave no gap to blend in: centre the transition on
    # the middle of the overlap and give it MIN_GAP_MM.
    begin = np.where(overlap, (start + next_low) / 2.0 - 0.5 * MIN_GAP_MM, start)
    width = np.where(overlap, MIN_GAP_MM, np.maximum(gap, MIN_GAP_MM))
    step = smoothstep((middle_mm - begin) / width)
    blending = loose[between]
    weights[blending, bones_of[pair]] += 1.0 - step
    weights[blending, bones_of[pair + 1]] += step


# -- drift ----------------------------------------------------------------


def attachment_drift(
    rest_vertices,
    posed_vertices,
    rest_bone_vertices,
    posed_bone_vertices,
    distance,
    bone_vertex_index,
):
    """``(max_mm, per_vertex)``: how far the contact vertices came off their bone.

    For every vertex that touched a bone (a finite ``distance``) this is the
    absolute difference between its rest distance to that bone vertex and its
    posed distance to the same bone vertex. A rigidly pinned vertex keeps the
    distance exactly, so the number is what the anchors exist to hold at zero;
    a vertex that touched nothing contributes 0.0, and the largest value is the
    first return value (0.0 when nothing touches).
    """
    rest = _millimetres(rest_vertices, "rest_vertices")
    posed = _millimetres(posed_vertices, "posed_vertices")
    if len(rest) != len(posed):
        raise ValueError(
            "posed_vertices must hold one vertex per rest_vertices (%d), got %d"
            % (len(rest), len(posed))
        )
    rest_bones = _millimetres(rest_bone_vertices, "rest_bone_vertices")
    posed_bones = _millimetres(posed_bone_vertices, "posed_bone_vertices")
    if len(rest_bones) != len(posed_bones):
        raise ValueError(
            "posed_bone_vertices must hold one vertex per rest_bone_vertices (%d), got %d"
            % (len(rest_bones), len(posed_bones))
        )
    near = np.asarray(distance, dtype=np.float64).reshape(-1)
    if len(near) != len(rest):
        raise ValueError(
            "distance must hold one entry per rest_vertices (%d), got %d" % (len(rest), len(near))
        )
    index = _indices(bone_vertex_index, "bone_vertex_index", len(rest), "rest_vertices")
    touched = np.isfinite(near) & (index >= 0)
    if touched.any() and int(index[touched].max()) >= len(rest_bones):
        raise ValueError(
            "bone_vertex_index names bone vertex %d, and there are %d"
            % (int(index[touched].max()), len(rest_bones))
        )
    per_vertex = np.zeros(len(rest), dtype=np.float64)
    if not touched.any():
        return 0.0, per_vertex
    rows = np.flatnonzero(touched)
    touched_bones = index[rows]
    off_rest = np.linalg.norm(rest[rows] - rest_bones[touched_bones], axis=1)
    off_posed = np.linalg.norm(posed[rows] - posed_bones[touched_bones], axis=1)
    per_vertex[rows] = np.abs(off_posed - off_rest)
    return float(per_vertex.max()), per_vertex