# EPS test figures

Small EPS files for the converter's unit tests. Every file here is our own: each is a minimal program written
for these tests, with no prologue or other text from any producer. Each exercises the operators and idioms that
one kind of producer uses, so the tests cover them:

- `matplotlib-style.eps` (a Python plotting library): short `bind def` names, a clip box, a stroked line plot, a
  colour image read row by row with `readhexstring` from a procedure, and a Type 3 font whose glyphs are procedures.
- `gnuplot-style.eps` (a plotting program): a large dictionary of short procedures, line types that compute their
  dash arrays, point symbols, a font reencoded to ISO Latin-1, and text placed by its width.
- `r-style.eps` (a statistics package): one-letter procedures, a CIE-based colour space with decode procedures,
  clip regions set by going back to a saved state, shapes filled in a background colour then stroked, an even-odd
  fill, and rotated text in fonts reencoded to ISO Latin-1.
- `cairo-style.eps` (a 2D vector library): PDF-like operator names defined over PostScript ones, an even-odd fill
  with a hole, an image with a separate soft mask read through ASCII85 and Flate, a TrueType (Type 42) font placed
  with a text matrix, and a dashed line.
- `dvips-style.eps` (a DVI-to-PostScript driver): a 600 dpi y-down coordinate system set from the resolution, a
  Type 3 bitmap font painted with `imagemask`, a rule as a filled rectangle, and the page between save and restore.

The TrueType font and the image data in `cairo-style.eps`, and the glyph bitmaps in `dvips-style.eps`, were made
for these tests (the font and image by the test helpers in `test/unit/figures/eps/fontkit.ts` and Node's zlib).
The JPEG files and their raw reference pixels (the `.data` files) were made for these tests with Pillow.
