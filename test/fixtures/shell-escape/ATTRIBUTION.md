# Shell-escape fixtures

Two small documents that load graphicx and hyperref, one with an .eps figure and one without. They test that
epstopdf's "Shell escape feature is not enabled" note is left out when the project has no .eps file, and when each
.eps figure goes through the figure step, which gives it a placeholder and a warning on its line
(`src/extension/diagnostics/errorHelp.ts`, `src/extension/project/figures.ts`). Written for
this project's tests and dedicated to the public domain (CC0 1.0). Test inputs only; none of these files ships in
the extension package.
