// The drawing a figure converter produces and the PDF writer consumes (docs/DESIGN.md, figures). A converter
// (SVG or EPS) turns its input into one Figure; the writer turns a Figure into a one-page PDF. Everything is in
// PDF's own model, so the writer is a direct translation: coordinates are PDF points (1/72 in), y upwards, origin
// at the lower left of the page; a converter applies its own transforms (SVG's y-down user space, PostScript's
// CTM) or emits them as `transform` operations. Text is drawn as outlines (paths), so there is no text operation.

/** A colour: gray, RGB or CMYK, each component 0..1. */
export type Color = { space: 'gray'; v: [number] } | { space: 'rgb'; v: [number, number, number] } | { space: 'cmyk'; v: [number, number, number, number] };

/** An affine matrix [a b c d e f], as PDF's cm operator takes it. */
export type Matrix = [number, number, number, number, number, number];

/** One path segment, in the current user space. */
export type Segment =
  | { op: 'M'; x: number; y: number }
  | { op: 'L'; x: number; y: number }
  | { op: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { op: 'Z' };

export interface StrokeStyle {
  width: number;
  cap: 0 | 1 | 2; // butt, round, square (PDF J)
  join: 0 | 1 | 2; // miter, round, bevel (PDF j)
  miterLimit: number;
  dash: number[]; // empty: solid
  dashPhase: number;
}

/** A gradient stop: offset 0..1 and colour (all stops of one gradient in the same space). */
export interface Stop {
  offset: number;
  color: Color;
  alpha?: number; // 0..1, default 1
}

export type Paint =
  | { kind: 'color'; color: Color }
  | {
      kind: 'axial';
      coords: [number, number, number, number]; // x0 y0 x1 y1, in the gradient's space
      matrix: Matrix; // gradient space to current user space
      stops: Stop[];
      extend: [boolean, boolean];
    }
  | {
      kind: 'radial';
      coords: [number, number, number, number, number, number]; // x0 y0 r0 x1 y1 r1
      matrix: Matrix;
      stops: Stop[];
      extend: [boolean, boolean];
    };

/** A raster image, drawn into the unit square of the current user space (as PDF's Do of an image XObject). */
export interface Image {
  width: number;
  height: number;
  bitsPerComponent: 1 | 2 | 4 | 8 | 16;
  space: 'gray' | 'rgb' | 'cmyk';
  data: Uint8Array; // raw samples, rows top to bottom, each row padded to a whole byte
  /** Optional soft mask, 8-bit gray, same width and height. */
  alpha?: Uint8Array;
  /** Optional stencil: a 1-bit mask painted with the fill colour (PostScript imagemask); data then holds the mask. */
  stencil?: { color: Color; invert: boolean };
  interpolate?: boolean;
}

/** One drawing operation, in order. save/restore bracket the graphics state (CTM, clip, alphas), as PDF q/Q. */
export type Op =
  | { op: 'save' }
  | { op: 'restore' }
  | { op: 'transform'; m: Matrix }
  | { op: 'clip'; path: Segment[]; rule: 'nonzero' | 'evenodd' }
  | { op: 'fill'; path: Segment[]; rule: 'nonzero' | 'evenodd'; paint: Paint; alpha?: number }
  | { op: 'stroke'; path: Segment[]; style: StrokeStyle; paint: Paint; alpha?: number }
  | { op: 'image'; image: Image; alpha?: number }
  /** A group drawn with one opacity (SVG group opacity); its ops are composited together. */
  | { op: 'group'; ops: Op[]; alpha: number };

export interface Figure {
  /** The page box in points: [x0, y0, x1, y1]; the PDF's MediaBox. */
  box: [number, number, number, number];
  ops: Op[];
  /** Non-fatal notes for the user (an element or operator skipped), each with a source line when known. */
  warnings: { message: string; line?: number }[];
}

/** A converter: input bytes to a Figure, or a failure the caller turns into a placeholder and a warning. */
export interface Converter {
  readonly kind: 'svg' | 'eps';
  convert(input: Uint8Array, limits: ConvertLimits): Figure | ConvertFailure;
}

export interface ConvertFailure {
  failed: true;
  message: string; // plain, names the unsupported element or operator
  line?: number;
}

export interface ConvertLimits {
  /** Wall-clock budget in milliseconds; the converter checks it and gives up with a ConvertFailure. */
  timeMs: number;
  /** Rough memory budget in bytes for the converter's own data (stacks, strings, decoded images). */
  memoryBytes: number;
  /** Fonts the converter may outline text with: name -> font file bytes (Type 1 .pfb/.pfa or OpenType), when supplied. */
  fonts?: ReadonlyMap<string, Uint8Array>;
}
