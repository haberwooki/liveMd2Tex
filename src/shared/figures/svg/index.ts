// The SVG converter: SVG bytes to a Figure (displayList.ts), written here from the SVG 1.1 and 2 specifications
// with no outside program or converter library.
//
//   svgConverter.convert(bytes, limits)      the Converter for `.svg` files: the page is the SVG's own size and text
//                                            is drawn as outlines from limits.fonts (left out with a warning
//                                            when no font is supplied).
//   convertSvg(bytes, limits, options)       the same with options: the page area (`page` or `drawing`, as
//                                            svg.sty's inkscapearea), text as outlines or set aside, and a reader
//                                            for image files beside the SVG.
//   convertSvgForLatex(bytes, limits, opts)  svg.sty's default mode (inkscapelatex=true): the Figure without its
//                                            text, and the .pdf_tex file that places the text with LaTeX.
//
// Bad or hostile input gives a ConvertFailure, never an exception. Work and memory are counted against
// limits.timeMs and limits.memoryBytes (budget.ts).

import type { ConvertFailure, ConvertLimits, Converter, Figure } from '../displayList';
import { Budget, InputError, LimitError } from './budget';
import { fontOutliner } from './fonts/outliner';
import { writePdfTex } from './pdfTex';
import { renderSvg, type RenderOptions } from './render';

export interface SvgOptions {
  /** `page` (default for convertSvg): the SVG's width and height. `drawing`: the box of what is drawn. */
  area?: 'page' | 'drawing';
  /** `outline` (default): text as glyph outlines. `latex`: text left out (convertSvgForLatex uses this). */
  text?: 'outline' | 'latex';
  /**
   * Reads a file an <image> names, given as written in the SVG (a relative path, URL escapes decoded). The caller
   * confines it to the project folder; URLs and absolute paths never reach it.
   */
  resolveFile?: (href: string) => Uint8Array | undefined;
  /** For tests: the clock the time limit is measured with. */
  clock?: () => number;
}

export interface LatexSvgOptions {
  /** The PDF's name for \includegraphics in the .pdf_tex (svg.sty ignores it). */
  pdfName: string;
  sourceName?: string;
  /** svg.sty's inkscapearea: `drawing` (its default) or `page`. */
  area?: 'page' | 'drawing';
  resolveFile?: (href: string) => Uint8Array | undefined;
  clock?: () => number;
}

export interface LatexSvgResult {
  /** The drawing without its text: page 1 of the PDF the .pdf_tex includes. */
  figure: Figure;
  /** The .pdf_tex file's text. */
  pdfTex: string;
  /**
   * Whether the SVG has any text element (shown, hidden or in a clip path, nested SVG images included). Without one,
   * the outline mode's drawing in the same area is this drawing, so a caller that wants both can reuse it.
   */
  hasText: boolean;
}

function failure(e: unknown): ConvertFailure {
  if (e instanceof InputError || e instanceof LimitError) {
    return e.line === undefined ? { failed: true, message: e.message } : { failed: true, message: e.message, line: e.line };
  }
  if (e instanceof RangeError && /call stack/i.test(e.message)) {
    return { failed: true, message: 'the SVG converter ran out of stack space on this file' };
  }
  return { failed: true, message: `the SVG converter stopped on an internal error (${e instanceof Error ? e.message : String(e)})` };
}

function renderOptions(limits: ConvertLimits, o: SvgOptions): RenderOptions {
  return {
    area: o.area ?? 'page',
    text: o.text ?? 'outline',
    resolveFile: o.resolveFile,
    outliner: o.text === 'latex' ? undefined : fontOutliner(limits.fonts),
  };
}

export function convertSvg(input: Uint8Array, limits: ConvertLimits, options: SvgOptions = {}): Figure | ConvertFailure {
  try {
    const budget = new Budget(limits, options.clock);
    const r = renderSvg(input, budget, renderOptions(limits, options));
    budget.checkTime();
    return r.figure;
  } catch (e) {
    return failure(e);
  }
}

export function convertSvgForLatex(input: Uint8Array, limits: ConvertLimits, options: LatexSvgOptions): LatexSvgResult | ConvertFailure {
  try {
    const budget = new Budget(limits, options.clock);
    // Text goes to LaTeX, but an SVG image inside is always drawn with its text as outlines: it gets the fonts.
    const r = renderSvg(input, budget, { area: options.area ?? 'drawing', text: 'latex', resolveFile: options.resolveFile, outliner: fontOutliner(limits.fonts) });
    budget.checkTime();
    const [x0, y0, x1, y1] = r.figure.box;
    const warnings = r.figure.warnings;
    const pdfTex = writePdfTex(x1 - x0, y1 - y0, r.texts, {
      pdfName: options.pdfName,
      sourceName: options.sourceName,
      warn: (message, line) => warnings.push(line === undefined ? { message } : { message, line }),
    });
    return { figure: r.figure, pdfTex, hasText: r.textElements > 0 };
  } catch (e) {
    return failure(e);
  }
}

export const svgConverter: Converter = {
  kind: 'svg',
  convert(input: Uint8Array, limits: ConvertLimits): Figure | ConvertFailure {
    return convertSvg(input, limits);
  },
};
