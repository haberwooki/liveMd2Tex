// Random TeX-like texts from a seed, the same on every run: comments, escaped percent signs, braces, verbatim
// environments (closed and not), \verb and \url with all kinds of delimiters, filecontents, \begin and \end of
// documents, and line breaks of both kinds. For tests that compare a text function's output with known output.

/** A small seeded generator (mulberry32), so that the texts never change. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'text ', 'x', '%', '% comment', '\\%', '\\\\%', '{', '}', '\\{', '\\}', '\n', '\r\n', ' ',
  '\\begin{verbatim}', '\\end{verbatim}', '\\begin{lstlisting}', '\\end{lstlisting}', '\\begin{comment}', '\\end{comment}',
  '\\begin{minted}{tex}', '\\end{minted}', '\\begin{pycode}', '\\end{pycode}', '\\begin{Verbatim*}', '\\end{Verbatim*}',
  '\\begin{filecontents}{a.tex}', '\\end{filecontents}', '\\begin{document}', '\\end{document}', '\\begin{itemize}',
  '\\verb|a%b|', '\\verb+x', '\\verb*!y!', '\\lstinline{z}', '\\mintinline{tex}|q|', '\\url{a%20b}', '\\href{h%}{t}',
  '\\path|p%|', '\\nolinkurl{n}', '\\string\\input', '\\input{f}', '\\usepackage{p}', '\\newcommand{\\x}{\\begin{verbatim}}',
  '\\def\\y{\\end{document}}', '|', '!', '+', 'é', '─',
];

/** `count` texts of up to `size` pieces each, from `seed`. */
export function texSamples(seed: number, count: number, size = 40): string[] {
  const next = random(seed);
  return Array.from({ length: count }, () => {
    const n = Math.floor(next() * size);
    let s = '';
    for (let i = 0; i < n; i++) {
      s += PIECES[Math.floor(next() * PIECES.length)];
    }
    return s;
  });
}
