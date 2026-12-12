# Material texture sets

Six tileable PBR texture sets used by the material layer. Every set is a
re-encoded 1k derivative of a [Poly Haven](https://polyhaven.com) asset, which
Poly Haven publishes under CC0 1.0 (public domain). `manifest.json` lists the
sets in load order with their source id, authors, URL and physical tile size.

## Layout

    <slug>/color.jpg    1024x1024  sRGB base colour
    <slug>/normal.jpg   1024x1024  tangent-space normal, OpenGL convention (+Y up), linear
    <slug>/arm.jpg      1024x1024  packed, linear: R = ambient occlusion, G = roughness, B = metalness
    <slug>/height.jpg   1024x1024  greyscale displacement, linear, 8-bit
    manifest.json       { "sets": [ { slug, id, name, authors, url, license, sizeMeters, maps } ] }

Conventions:

- `color.jpg` is the only sRGB image; the other three hold linear data.
- `height.jpg` is normalised per image: narrow source ranges are stretched to
  the full 0..255, so heights are relative, not absolute. Scale them per
  material.
- `sizeMeters` is the real-world edge length of one tile, taken from the
  `dimensions` field (millimetres) of the Poly Haven API.
- Encoding: baseline JPEG, quality 82 (normal maps 88); `normal.jpg` and
  `arm.jpg` use 4:4:4 chroma (no subsampling) so channels do not bleed.

## Sources

| slug | asset | author(s) | tile size | URL |
| --- | --- | --- | --- | --- |
| `cast_iron` | Metal Plate 02 | Rob Tuytel | 2.0 m | https://polyhaven.com/a/metal_plate_02 |
| `painted_metal` | Blue Metal Plate | Rob Tuytel | 2.5 m | https://polyhaven.com/a/blue_metal_plate |
| `corrugated_steel` | Corrugated Iron 02 | Jenelle van Heerden, Sergej Majboroda | 2.7 m | https://polyhaven.com/a/corrugated_iron_02 |
| `concrete` | Concrete Floor Worn 001 | Dimitrios Savva, Rico Cilliers | 3.0 m | https://polyhaven.com/a/concrete_floor_worn_001 |
| `sand` | Dense Sand | Dimitrios Savva | 1.8 m | https://polyhaven.com/a/dense_sand |
| `rubber` | Rubber Tiles | Amal Kumar | 2.0 m | https://polyhaven.com/a/rubber_tiles |

Notes: `corrugated_steel` is bare galvanised corrugated sheet (the closest bare
steel in the library); its source metalness is low (about 0.2 on average).
`painted_metal`, `concrete`, `sand` and `rubber` have no source metal map, so
their metalness channel is effectively zero. The `painted_metal` height source
is nearly flat (128..156 of 255) and has been stretched.

## Adding a set

1. Pick an asset from `https://api.polyhaven.com/assets?t=textures` and read
   `https://api.polyhaven.com/info/<id>` for its name, authors and
   `dimensions`.
2. From `https://api.polyhaven.com/files/<id>` download the `1k` JPG (PNG if
   there is no JPG) of `Diffuse`, `nor_gl`, `arm` and `Displacement` into a
   scratch directory outside the repository. If there is no `arm`, pack one
   from `AO`, `Rough` and `Metal` (R = AO, G = roughness, B = metalness;
   missing AO -> 255, missing metal -> 0).
3. Re-encode with Pillow at 1024x1024 as baseline JPEG: `color.jpg` (RGB,
   quality 82), `normal.jpg` (RGB, quality 88, `subsampling=0`), `arm.jpg`
   (RGB, quality 82, `subsampling=0`), `height.jpg` (converted to 8-bit `L`,
   min/max stretched to 0..255, quality 82).
4. Write them to `<slug>/` here and append an entry to `manifest.json`
   (`sizeMeters` = `dimensions[0] / 1000`).
5. Add the asset to the table above and to the Poly Haven section of the
   repository `NOTICE` file.

## Size

24 images plus the manifest: about 3.1 MB in total (3,106,970 bytes excluding
this file).
