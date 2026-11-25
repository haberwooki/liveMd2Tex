// No file of the repository points at the private planning folder or its files (the plans, the gate reviews and
// their finding IDs, the reports): the public repository does not hold them, so such a reference points at nothing.
// A reason that needs a source names a public doc (docs/DEVELOPING.md, docs/DESIGN.md, THIRD_PARTY_NOTICES.md) or
// the upstream file, or is stated in place. The same holds for the plans' milestone names and for the IDs of review
// findings: a reader outside the project cannot look them up, so the text says the reason itself.

import * as assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { root } from '../support/helpers';

// The patterns are built from pieces, so this file does not match them itself. "(?<![A-Za-z0-9])" instead of "\b",
// so an ID after "_" is found too.
const j = (...parts: string[]) => parts.join('');
const edge = '(?<![A-Za-z0-9])';
// For a short label that real text also holds (a byte pair, a base64 run, a name with a hyphen): no letter, digit,
// "+", "/", "=" or "-" before it, and none of those or "_" after it.
const strict = '(?<![A-Za-z0-9+/=-])';
const after = '(?![A-Za-z0-9_+/=])';
export const PATTERNS: [string, RegExp][] = [
  ['the planning folder', new RegExp(j('plan', 'ning[\\\\/]'))],
  ['a private plan', new RegExp(j('PLAN', '_[A-Za-z0-9]'))],
  ['a gate review', new RegExp(j('GATE', '_|FINAL', '_GATE'))],
  ['a report or summary', new RegExp(j('[A-Z0-9]+_', 'REPORT|', 'STAGE[0-9]+_|', 'SUMM', 'ARY_|', 'REVI', 'EW_'))],
  ['a gate finding', new RegExp(j(edge, '(S[0-9]+[A-Z]?', '-[SE]-N?[0-9]|S[0-9]+', '-[SE] N(OTE )?[0-9]|S[0-9]+', '-[0-9]{2}(?![0-9])|SP2?', '-[SE]-[0-9]|EP', '-?S2?-[0-9]|EP', '-S NOTE|EPE', '2?-[0-9N])'))],
  ['a stage of the private plan', new RegExp(j(edge, 'B', '0(?![A-Za-z0-9])'))],
  // A numbered stage of a private plan; not the "--stage" option, nor "stage1".
  ['a numbered stage of a private plan', new RegExp(j('(?<![-A-Za-z0-9])[Ss]tage', ' [0-9](?![0-9])'))],
  // The plans' other working names: a track named by a letter (and a digit), a revision of a plan named by its
  // number before "'s", "of the" or "ran" (TeX Live's own revision numbers stay), and the findings of later gates,
  // with two letters, or a letter and a digit, before the reviewer's S or E. The test below spells each out.
  ['a track of the private plan', new RegExp(j(edge, '[Tt]ra', 'ck [A-Z][0-9]?(?![A-Za-z0-9])'))],
  ['a revision of a private plan', new RegExp(j(edge, '[Rr]evi', "sion [0-9]+(\\.[0-9]+)?('s| of the| ran)"))],
  ['a gate finding of a later gate', new RegExp(j(edge, '([A-Z]{2}|[A-Z][0-9])', '-[SE]-N?[0-9]'))],
  // A gate of the private plan, named by its reviewer's letter (the test below spells it out).
  ['a gate of the private plan', new RegExp(j(edge, '[Gg]a', "te [SE](?![A-Za-z0-9])"))],
  // The IDs of review findings (the test below spells out each form). A gate letter and number, with the reviewer's
  // E, S or R before the hyphen (the extra B of a re-check may stand before or after the number); the same with a
  // second hyphen; a task letter and number; the licence reviews' two forms; the sync's two-letter form; the reviews
  // of a later round; and the gate of a packing format named by its number.
  ['a review finding', new RegExp(j(edge, '(G[0-9B]{1,3}[ESR]', '-R?[0-9]{1,2}|G[0-9B]{1,3}', '-[SE]-[0-9]{2}|T[0-9]S', '-[0-9]{2}|F[0-9]', '-[SM][0-9]|L[0-9]', '-[0-9]{2}|L', '-[0-9]{2}|GS', '-[0-9]{2}|V[0-9]-R[0-9]', '-[0-9]{2})(?![0-9A-Za-z])'))],
  ['a gate of a packing format', new RegExp(j('[Gg]a', 'te, S-[0-9]'))],
  // The plans' milestone names (a milestone, or the half of one) and gate names.
  // Not a chip or a part ("Apple M1", "M1 Max", "M3 screw") and not a version ("V0.1"); "M2A_" and the like are
  // variable names.
  ['a milestone of the private plans', new RegExp(j('(?<!Apple )(?<!Mac )', strict, '(M[0-9](-[AB]|[AB])?|C0[ab]|V', '0|G', '0)', after, '(?! (?:Pro|Max|Ultra|chip|Mac|screw|bolt|nut)\\b)(?!\\.[0-9])'))],
  // The plans' first two spikes, S and a number. Figure and table numbers of a paper ("Figure S1", "S1, S2") stay.
  ['a spike of the private plans', new RegExp(j('(?<!(?:[Ff]igures?|Fig\\.|[Tt]ables?|[Ss]ections?|numbered|and|or|S[0-9],) )', strict, 'S[13]', after, '(?!, (?:and )?S[0-9]| (?:and|or) S[0-9])', "(?!['\"](?!s))"))],
  // The bundle builder's stage name: only in the forms the plans used (in parentheses, or with "'s"), as a byte pair
  // or a vitamin has the same two characters.
  ['a stage of the bundle builder', new RegExp(j('[(]B', '1[;:,)]|', strict, "B", "1's |", strict, 'B', '1(: | bundle| builder)'))],
  ['a build gate', new RegExp(j(edge, '([Bb]uild ga', 'te [0-9B]|re-ga', 'te)'))],
  // The plans' two review agents: not "user agent".
  ['a review agent', new RegExp(j('(?<!user )(?<![A-Za-z])[Aa]gen', 't [A-D](?![A-Za-z0-9])'))],
];

/** Folders that git does not track here (.gitignore) or that are not the project's own text. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'out', 'dist', '.vscode-test', 'coverage']);
/** Binary formats, by name; any other file is read as text, even one with a NUL byte (which is itself reported). */
const BINARY = /\.(png|jpe?g|gif|ico|pdf|vsix|wasm|data|zip|gz|xz|tar|ttf|otf|pfb|woff2?|fmt)$/i;

function files(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    if (SKIP_DIRS.has(name) && !rel) continue;
    if (name.startsWith('.private-') && name !== '.private-fixtures.example.json') continue;
    if (statSync(path.join(dir, r)).isDirectory()) out.push(...files(dir, r));
    else if (!BINARY.test(name)) out.push(r);
  }
  return out;
}

function hitsOf(text: string): string[] {
  const out: string[] = [];
  for (const [what, re] of PATTERNS) if (re.test(text)) out.push(what);
  return out;
}

describe('no reference to the private plans', () => {
  it('the patterns find every form a private reference has taken, and not the public forms', () => {
    const p = (...parts: string[]) => parts.join('');
    const found = [
      p('see plan', 'ning/reviews'), p('plan', 'ning\\reviews'), p('PLAN', '_engine.md'), p('PLAN', '_v4.md'), p('GA', 'TE_ST', 'AGE1_E.md'),
      p('BUILD_GA', 'TE_2_E.md'), p('FINAL_GA', 'TE_v4.md'), p('FINAL_GA', 'TE.md'), p('ST', 'AGE1_REP', 'ORT.md'), p('B', '0_REP', 'ORT.md'),
      p('SUMM', 'ARY_engine.md'), p('REVI', 'EW_LOG.md'), p('S1', '-S-03'), p('S1', '-E-N3'), p('S2', '-E-01'), p('x_S2', '-S-05'),
      p('S1', '-S NOTE 5'), p('S2', '-02'), p('SP', '-S-03'), p('SP2', '-E-11'), p('EP', '-S-02'), p('EP', '-S NOTE 13'), p('EPE', '-16'),
      p('EPE2', '-04'), p('EPE', '-N4'), p('the B', '0 images'), p('(B', '0)'), p('S3', 'A-S-01'), p('(S3', 'B-E-08)'),
      p('St', 'age 4: the releases'), p('(st', 'age 4)'), p('st', 'age 3a'), p('tr', 'ack P: a format'), p('(Tr', 'ack F)'),
      p('tra', 'ck N'), p('Tra', 'ck P'), p('(tra', 'ck W2)'), p('revi', "sion 2's runs"), p('Revi', 'sion 6 of the plan'), p('revi', 'sion 6.1 ran'),
      p('SN', '-S-01'), p('SN', '-E-21'), p('F2', '-E-05'), p('(SP', '-E-09)'), p('Ga', "te E's tests"), p('ga', 'te S'),
      // Review-finding IDs: a gate and its reviewer's letter, the re-check's extra B, the second hyphen, a task, the
      // licence reviews, the sync's, and a later round's.
      p('G1', 'E-01'), p('(G2', 'S-02)'), p('GB1', 'E-08'), p('G1B', 'E-03'), p('G2', 'E-R1'), p('G2', 'R-01'), p('G', '0S-04'), p('G3', 'E-06'),
      p('x_G1', 'E-01'), p('T1', 'S-06'), p('(G1B', '-S-01)'), p('GS', '-02'), p('F2', '-S1'), p('F2', '-M1'), p('L2', '-01'), p('L5', '-01'),
      p('V4', '-R2-09'), p('the t1c ga', 'te, S-3'),
      // Milestone names, the two halves of one, the bundle builder's name in the plans' forms, gates and agents.
      p('M', '2-A'), p('(M', '2-B)'), p('M', '0'), p('the M', '6 tests'), p('(M', '1)'), p('C0', 'a'), p('C0', 'b'), p('V', '0 tests'), p('G', '0 preparation'),
      p('(B', '1; docs/DESIGN.md)'), p('(B', '1)'), p('B', "1's builder"), p('build ga', 'te 1'), p('Build ga', 'te 2 at engine level'), p('re-ga', 'te'),
      p('age', 'nt B'), p('Age', 'nt A'),
      p('the S', '1 tests'), p('(S', '3 spike; docs)'), p('S', "1's warm pass"), p('S', '3 measured'), p('M', '2B-multiroot'), p('M', '2A tests'), p('B', '1: the builder'), p('B', '1 bundle builder'),
    ];
    for (const s of found) assert.ok(hitsOf(s).length > 0, s);
    const publicForms = [
      'b0, b1', '0xB0', 'B00', 'AB0', 'S2', 'page 2-02', 'the planned order', 'PLANS', 'S3A', 'S3B-01',
      p('rebuild ga', 'te'), p('--st', 'age pin'), p('--st', 'age 2'), p('st', 'age1'), p('st', 'ages 4'), p('backtr', 'ack P'), p('tr', 'ack record'), p('tr', 'ack 2'), p('tr', 'ack PDF'),
      'revision 61937', 'revision 1', 'track changes', 'the track list', 'UTF-8', 'X-Y-1', 'gate 1', 'the gate reviewer', 'Gates',
      // Names and numbers that look like the forms above: CMap and standard names, hex bytes, code points, a user agent.
      'Adobe-GB1-4', 'Adobe-CNS1-3', 'CC0-1.0', 'ISO-8859-1', 'GPL-2.0', 'SHA-256', 'TLS-1.3', 'M10', 'm1', 'Apple M1', 'Apple M2 Pro', 'M1 Max', 'M2 chip', 'M3 screw', 'V0.1', 'M2A_NEXT_PASS', 'S1, S2', 'numbered S1, S2, and so on', 'Figure S1', 'Table S3', 'figures S1 and S2', 'Section S1', 'XM2', 'M1x', 'M2Atext', 'C0 controls', 'C0A', 'v0.1.0', 'V8',
      '0xB1', 'C3 B1 A9', 'B1 and B2', 'Vitamin B1', 'B1 is a byte', 'U+00B1', 'the user agent A', 'a user agent B', 'agents', 'G2', 'GB1', 'L2', 'F2', 'T1S', 'S-1', 'page L2-1', 'G2-INDIRECT',
    ];
    for (const s of publicForms) assert.deepEqual(hitsOf(s), [], s);
  });

  it('no file names the planning folder, a private plan, a gate review, a report or a gate finding', () => {
    const hits: string[] = [];
    for (const f of files(root)) {
      const bytes = readFileSync(path.join(root, f));
      // A NUL byte in a file named as text is reported, not skipped: it would hide the file from this check.
      if (bytes.includes(0)) hits.push(`${f}: a NUL byte in a text file`);
      const lines = bytes.toString('utf8').split('\n');
      lines.forEach((line, i) => {
        for (const what of hitsOf(line)) hits.push(`${f}:${i + 1}: ${what}: ${line.trim().slice(0, 120)}`);
      });
    }
    assert.deepEqual(hits, []);
  });
});
