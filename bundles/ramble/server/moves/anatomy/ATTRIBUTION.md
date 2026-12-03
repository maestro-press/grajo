# Anatomy art: sources and licence

The anatomy drawings in this folder are derived from BodyParts3D.

- Source: BodyParts3D release 4.0 (the "partof" and "isa" OBJ archives),
  https://dbarchive.biosciencedbc.jp/data/bodyparts3d/LATEST/
- Licence: Creative Commons Attribution 4.0 International (CC BY 4.0),
  https://creativecommons.org/licenses/by/4.0/ , as stated on the licence page
  https://dbarchive.biosciencedbc.jp/en/bodyparts3d/lic.html
  (page "Last updated 2025/02/27", read 2026-11-17).
- Known difference, recorded on purpose: the header comment inside each of the
  3,492 OBJ files of release 4.0 names CC BY-SA 2.1 Japan. We follow the licence
  page, which is the licensor's current statement.
- Archives used (sha256):
  - partof: 9fbc713fffeee924a5a657d9813d84d7eb957bded63adb854931dd5e3eb61c97
  - isa:    40665852c49f218326590e204db91064a1ecfc3c6f8cbd7bbbcaac62c7cd409e
- Changes: the 3D parts were posed on Crow's own skeleton (its joint chain
  follows the moves figure, each bone at its native length) and redrawn as 2D
  side-view outlines in layers (skin, skeleton, muscles, nerves).
- The source models are not included in this repository.

Credit: Anatomy art based on BodyParts3D, © The Database Center for Life
Science, licensed under CC BY 4.0. Posed and redrawn as 2D outlines; changed
from the original. No endorsement by the licensor is implied.

The posing script (scripts/ramble-anatomy/pose/) is GPL-licensed because it
runs inside Blender; see its NOTICE.md. Everything else here is under the
repository's own licence.
