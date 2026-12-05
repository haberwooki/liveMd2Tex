// Which SVG text may reach LaTeX as LaTeX.
//
// In svg.sty's default mode the SVG's text goes into the .pdf_tex file, and LaTeX reads it as LaTeX: that is what
// lets a label say $\alpha_1$. With TeX Live this file only exists after the user ran Inkscape. Here every
// \includesvg of a downloaded SVG would make its text TeX code with no step from the user, and TeX code can read
// other project files into the PDF, add PDF actions, redefine commands for the rest of the document, or loop until
// the compile is stopped. So a text run is passed through only when every command in it is on the list below and
// its braces and math shifts balance; any other run is set as plain text (its special characters escaped), with
// one warning per figure. The list is an allow-list, not a deny-list, so \csname, \scantokens and ^^5c cannot
// get past it. To pass more commands through, add them to ALLOWED.

/** Control words a label may use: formatting, math, Greek, accents and symbols. Nothing that reads, writes,
 * defines, or reaches the PDF. */
const ALLOWED_WORDS = [
  // Text formatting.
  'textbf textit textsl textsc textup textmd textrm textsf texttt textnormal emph underline textsuperscript',
  'textsubscript mbox text tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge',
  // Math alphabets and structures.
  'mathrm mathbf mathit mathsf mathtt mathcal mathbb mathfrak boldsymbol operatorname frac dfrac tfrac sqrt',
  'left right big Big bigg Bigg overline underline widehat widetilde overrightarrow overleftarrow',
  'hat bar vec dot ddot tilde check breve acute grave mathring',
  // Operators, relations, arrows, dots.
  'cdot times div pm mp ast star circ bullet oplus otimes leq geq le ge neq ne approx sim simeq equiv propto',
  'll gg subset supset subseteq supseteq in notin ni cup cap setminus forall exists nexists neg land lor wedge vee',
  'to gets rightarrow leftarrow Rightarrow Leftarrow leftrightarrow Leftrightarrow mapsto uparrow downarrow',
  'longrightarrow longleftarrow implies iff ldots cdots vdots ddots dots infty partial nabla prime hbar ell',
  'Re Im wp aleph emptyset varnothing angle perp parallel mid langle rangle lfloor rfloor lceil rceil',
  'sum prod int iint oint lim limsup liminf sup inf max min log ln exp sin cos tan sinh cosh tanh arcsin',
  'arccos arctan det dim deg mod bmod pmod gcd',
  // Greek.
  'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho',
  'varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi',
  'Psi Omega',
  // Spacing and text symbols.
  'quad qquad enspace thinspace hspace vspace',
  'ldots textendash textemdash textbullet textdegree textmu textperthousand texttimes textpm',
  'dag ddag S P copyright pounds euro checkmark',
  // Letters and accents in text.
  'o O aa AA ae AE oe OE ss l L i j c v u H r k b d t',
].join(' ');

/** Control symbols (a backslash and one non-letter) a label may use. */
const ALLOWED_SYMBOLS = "%&#_${}\\,;:! '`^\"~=.|";

const ALLOWED = new Set(ALLOWED_WORDS.split(/\s+/).filter(Boolean));

export interface LatexCheck {
  /** Text to write: the run itself, or its escaped plain form. */
  text: string;
  /** Set when the run could not pass: what stopped it. */
  stopped?: string;
}

/** Removes C0 control characters (^^L is \par, ^^? is invalid in TeX). */
function stripControls(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    out += c < 0x20 || c === 0x7f ? ' ' : ch;
  }
  return out;
}

/** The run as plain text: every character LaTeX treats specially is escaped. */
export function escapeLatex(s: string): string {
  const map: Record<string, string> = {
    '\\': '\\textbackslash{}',
    '{': '\\{',
    '}': '\\}',
    $: '\\$',
    '&': '\\&',
    '#': '\\#',
    '%': '\\%',
    _: '\\_',
    '^': '\\textasciicircum{}',
    '~': '\\textasciitilde{}',
  };
  return stripControls(s).replace(/[\\{}$&#%_^~]/g, (c) => map[c]);
}

/** Checks one text run against the allow-list. */
export function checkLatex(raw: string): LatexCheck {
  const s = stripControls(raw);
  if (s.includes('^^')) return { text: escapeLatex(s), stopped: '^^' };
  let depth = 0;
  let inMath = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const word = /^[A-Za-z]+/.exec(s.slice(i + 1, i + 40));
      if (word) {
        if (!ALLOWED.has(word[0])) return { text: escapeLatex(s), stopped: `\\${word[0]}` };
        i += word[0].length;
      } else {
        const next = s[i + 1];
        if (next === undefined || !ALLOWED_SYMBOLS.includes(next)) return { text: escapeLatex(s), stopped: `\\${next ?? ''}` };
        i++;
      }
    } else if (c === '{') depth++;
    else if (c === '}') {
      if (--depth < 0) return { text: escapeLatex(s), stopped: 'an unbalanced }' };
    } else if (c === '$') inMath = !inMath;
    else if (c === '%' || c === '#' || c === '&') return { text: escapeLatex(s), stopped: `a bare ${c}` };
    else if ((c === '^' || c === '_') && !inMath) return { text: escapeLatex(s), stopped: `${c} outside math` };
  }
  if (depth !== 0) return { text: escapeLatex(s), stopped: 'an unbalanced {' };
  if (inMath) return { text: escapeLatex(s), stopped: 'an unclosed $' };
  return { text: s };
}
