// The figure converters (docs/DESIGN.md, "Figures"). Each converter implements the Converter interface of
// src/shared/figures/displayList.ts and is added here with one import and one register() line, in its own slot
// below. A kind with no converter gets a placeholder and a warning that names the kind.
//
// A converter may also give the registry two more ways in (ConverterExtras): one that reads files beside the figure
// (an SVG's <image> elements), and one for svg.sty's default mode, which sets the text with LaTeX in a .pdf_tex file.

import type { FigureKind } from '../../shared/engineJobs';
import type { ConvertFailure, ConvertLimits, Converter, Figure } from '../../shared/figures/displayList';
import { epsConverter } from '../../shared/figures/eps';
import { convertSvg, convertSvgForLatex, svgConverter } from '../../shared/figures/svg';

/** What a converter is given besides the bytes and the limits. */
export interface ConvertContext {
  /** Reads a file the figure names, relative to the figure (confined to the project by the caller), or undefined. */
  resolveFile?: (href: string) => Uint8Array | undefined;
  /** The source's file name, for comments in the outputs. */
  sourceName?: string;
}

/** The drawing without its text, the .pdf_tex text that sets the text with LaTeX, and whether there was any text. */
export interface LatexFigure {
  figure: Figure;
  pdfTex: string;
  hasText: boolean;
}

export interface ConverterExtras {
  /** The PDF's drawing, with files beside the figure read through `context` (else Converter.convert is used). */
  plain?: (input: Uint8Array, limits: ConvertLimits, context: ConvertContext) => Figure | ConvertFailure;
  /** svg.sty's default mode: the drawing without its text, and the .pdf_tex that names `pdfName`. */
  latex?: (input: Uint8Array, limits: ConvertLimits, context: ConvertContext & { pdfName: string }) => LatexFigure | ConvertFailure;
}

export type Registered = { converter: Converter } & ConverterExtras;

const converters = new Map<FigureKind, Registered>();

/** Adds a converter for its kind (a later one for the same kind replaces it). */
export function register(converter: Converter, extras: ConverterExtras = {}): void {
  converters.set(converter.kind, { converter, ...extras });
}

/** Removes a kind's converter (the tests register stand-ins and take them away again). */
export function unregister(kind: FigureKind): void {
  converters.delete(kind);
}

/** The converter for a kind, or undefined. */
export function converterFor(kind: FigureKind): Registered | undefined {
  return converters.get(kind);
}

// SVG: its import and its register() line go here. svg.sty's default area is the drawing's own box
// (inkscapearea=drawing), for both of its modes.
register(svgConverter, {
  plain: (input, limits, context) => convertSvg(input, limits, { area: 'drawing', text: 'outline', resolveFile: context.resolveFile }),
  latex: (input, limits, context) => {
    const r = convertSvgForLatex(input, limits, { pdfName: context.pdfName, sourceName: context.sourceName, area: 'drawing', resolveFile: context.resolveFile });
    return 'failed' in r ? r : { figure: r.figure, pdfTex: r.pdfTex, hasText: r.hasText };
  },
});

// EPS: its import and its register() line go here. The page box is %%BoundingBox, as epstopdf's default (and the
// placeholder's); %%HiResBoundingBox is not used.
register(epsConverter);
