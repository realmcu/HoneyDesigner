/**
 * Glyph overlap removal for vector fonts.
 *
 * TrueType outlines are filled with the nonzero rule, so contours may overlap.
 * HoneyGUI fills vector glyphs with even-odd parity, which turns every overlap
 * into a hole. Unioning a glyph's flattened contours under the nonzero rule
 * yields simple, non-overlapping rings that render identically under both rules.
 */

import * as ClipperLib from 'clipper-lib';

export type Point = { x: number; y: number };

const clipper = new ClipperLib.Clipper();
// Clipper emits CCW outers for y-up input; reverse to keep the TrueType CW convention.
clipper.ReverseSolution = true;

/**
 * Merge a glyph's contours into non-overlapping closed rings.
 *
 * @param contours - Flattened contours in integer font units; closing point optional
 * @returns Rings whose last point equals the first, as font_ttf.c never closes
 *          a winding implicitly; returns the input unchanged if Clipper fails
 */
export function removeOverlaps(contours: Point[][]): Point[][] {
  if (contours.length === 0) {
    return contours;
  }

  clipper.Clear();
  clipper.AddPaths(
    contours.map((contour) => contour.map((p) => ({ X: p.x, Y: p.y }))),
    ClipperLib.PolyType.ptSubject,
    true
  );

  const solution: ClipperLib.Paths = [];
  const ok = clipper.Execute(
    ClipperLib.ClipType.ctUnion,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero
  );
  if (!ok) {
    return contours;
  }

  const rings: Point[][] = [];
  for (const path of solution) {
    if (path.length < 3) {
      continue;
    }
    const ring = path.map((p) => ({ x: p.X, y: p.Y }));
    ring.push({ x: ring[0].x, y: ring[0].y });
    rings.push(ring);
  }
  return rings;
}
