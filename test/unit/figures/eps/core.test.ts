// The PostScript interpreter core: scanner, stacks, operators by group, control, errors, VM save/restore.

import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { eps, run, st } from './helpers';

describe('EPS interpreter: scanner', () => {
  it('reads numbers, radix numbers, names and strings', () => {
    assert.equal(st('1 -2 +3 4.5 -.5 1e2 16#FF 2#101 8#777 /abc'), '1 -2 3 4.5 -0.5 100.0 255 5 511 /abc');
    assert.equal(st('(a\\(b\\)c) (x\\ny) (\\101\\102)'), '(a(b)c) (x\ny) (AB)');
    assert.equal(st('(nested (parens) ok)'), '(nested (parens) ok)');
    assert.equal(st('<48 65 6c6C 6f> <414>'), '(Hello) (A@)');
    assert.equal(st('<~87cURD]i,"Ebo80~>'), '(Hello World!)');
    assert.equal(st('(line\\\ncontinued)'), '(linecontinued)');
  });

  it('builds procedures without running them, and // names at once', () => {
    assert.equal(st('{ 1 2 add } { { nested } }'), '{1 2 add} {{nested}}');
    assert.equal(st('/x 5 def { //x x }'), '{5 x}');
  });

  it('skips comments, keeps % inside strings', () => {
    assert.equal(st('1 % comment ) (\n2 (a%b)'), '1 2 (a%b)');
  });

  it('reports a syntax error with its line', () => {
    const r = eps('newpath\n(unclosed');
    assert.ok('failed' in r);
    assert.match(r.message, /syntaxerror/);
  });
});

describe('EPS interpreter: stack and arithmetic', () => {
  it('stack operators', () => {
    assert.equal(st('1 2 exch'), '2 1');
    assert.equal(st('1 2 3 2 copy'), '1 2 3 2 3');
    assert.equal(st('1 2 3 1 index'), '1 2 3 2');
    assert.equal(st('1 2 3 4 4 1 roll'), '4 1 2 3');
    assert.equal(st('1 2 3 4 4 -1 roll'), '2 3 4 1');
    assert.equal(st('1 mark 2 3 counttomark'), '1 -mark- 2 3 2');
    assert.equal(st('1 mark 2 3 cleartomark'), '1');
    assert.equal(st('1 2 3 count'), '1 2 3 3');
    assert.equal(st('1 2 clear'), '');
  });

  it('arithmetic keeps integers and turns to reals as PostScript does', () => {
    assert.equal(st('3 4 add 3 4.0 add 7 2 div 7 2 idiv -7 2 idiv -7 2 mod 7 -2 mod'), '7 7.0 3.5 3 -3 -1 1');
    assert.equal(st('2147483647 1 add 0.00001 1.5e10'), '2.14748e+09 1.0e-05 1.5e+10');
    assert.equal(st('-3 abs 3 neg 2.5 ceiling -2.5 floor 2.5 round -2.5 round 2.7 truncate'), '3 -3 3.0 -3.0 3.0 -2.0 2.0');
    assert.equal(st('16 sqrt 0 1 atan 1 0 atan -1 0 atan 90 sin 0 cos 2 10 exp 100 log'), '4.0 0.0 90.0 270.0 1.0 1.0 1024.0 2.0');
  });

  it('relational, boolean and bitwise', () => {
    assert.equal(st('1 1.0 eq (a) /a eq (a) (b) lt 2 1 gt 1 2 ne'), 'true true true true true');
    assert.equal(st('true false and true false or true true xor true not 12 10 and 12 10 or 12 10 xor 0 not'), 'false true false false 8 14 6 -1');
    assert.equal(st('1 3 bitshift 16 -2 bitshift'), '8 4');
  });

  it('rand is deterministic', () => {
    assert.equal(st('5 srand rand rand'), st('5 srand rand rand'));
  });
});

describe('EPS interpreter: control', () => {
  it('if, ifelse, for, repeat, loop/exit, forall', () => {
    assert.equal(st('true {1} if false {2} if true {3} {4} ifelse false {5} {6} ifelse'), '1 3 6');
    assert.equal(st('0 1 1 5 {add} for'), '15');
    assert.equal(st('0 0.5 1.0 {} for'), '0.0 0.5 1.0');
    assert.equal(st('10 -2 6 {} for'), '10 8 6');
    assert.equal(st('0 3 {1 add} repeat'), '3');
    assert.equal(st('0 {1 add dup 4 eq {exit} if} loop'), '4');
    assert.equal(st('0 [1 2 3] {add} forall'), '6');
    assert.equal(st('(ab) {} forall'), '97 98');
    assert.equal(st('0 << /a 1 /b 2 >> {exch pop add} forall'), '3');
  });

  it('exit leaves only the innermost loop', () => {
    assert.equal(st('0 1 1 3 { 1 1 10 { pop exit } for add } for'), '6');
  });

  it('stopped catches errors and stop; $error names the error', () => {
    assert.equal(st('{ 1 0 idiv } stopped'), '1 0 idiv true');
    assert.equal(st('{ nosuchname } stopped $error /errorname get'), 'nosuchname true /undefined');
    assert.equal(st('{ 1 stop 2 } stopped'), '1 true');
    assert.equal(st('{ 1 } stopped'), '1 false');
  });

  it('a failed operator leaves its operands on the stack', () => {
    assert.equal(st('{ (a) 1 add } stopped pop pop'), '(a) 1');
  });

  it('a handler in errordict replaces the default', () => {
    assert.equal(st('errordict /undefined { pop 42 } put nosuch 1'), '42 1');
  });

  it('exec runs procedures, names and strings', () => {
    assert.equal(st('{1 2} exec /add load exec (3 4 add) cvx exec'), '3 7');
  });

  it('countexecstack and tail calls do not grow the stack in a loop of procedures', () => {
    const ip = run('/f { 1 sub dup 0 gt { f } if } def 100000 f');
    assert.equal(ip.sp, 1);
  });
});

describe('EPS interpreter: composite objects', () => {
  it('arrays: [ ], get, put, getinterval shares storage, putinterval, aload, astore, copy', () => {
    assert.equal(st('[1 2 3] dup 1 get'), '[1 2 3] 2');
    assert.equal(st('[1 2 3] dup 1 9 put'), '[1 9 3]');
    assert.equal(st('[1 2 3 4] dup 1 2 getinterval 0 7 put'), '[1 7 3 4]');
    assert.equal(st('[1 2 3 4] dup 1 [8 9] putinterval'), '[1 8 9 4]');
    assert.equal(st('[1 2] aload pop'), '1 2');
    assert.equal(st('1 2 3 3 array astore'), '[1 2 3]');
    assert.equal(st('[1 2] [0 0 0] copy'), '[1 2]');
    assert.equal(st('3 array length [1 2] length (abc) length << /a 1 >> length /name length'), '3 2 3 1 4');
  });

  it('strings: string, search, anchorsearch, token, cvs, cvn, cvi, cvr, cvrs', () => {
    assert.equal(st('(hello world) (o w) search'), '(orld) (o w) (hell) true');
    assert.equal(st('(hello) (he) anchorsearch'), '(llo) (he) true');
    assert.equal(st('( 12 /ab {x} rest) token'), '(/ab {x} rest) 12 true');
    assert.equal(st('3.5 10 string cvs 42 10 string cvs /nm 5 string cvs'), '(3.5) (42) (nm)');
    assert.equal(st('(abc) cvn (12.7) cvi (3) cvr 255 16 5 string cvrs'), '/abc 12 3.0 (FF)');
    assert.equal(st('3 string'), '(\0\0\0)');
  });

  it('dictionaries: def, load, store, known, where, undef, begin/end, << >>, maxlength', () => {
    assert.equal(st('/a 1 def a /a load'), '1 1');
    assert.equal(st('/d 2 dict def d /k 5 put d /k known d /z known d /k get'), 'true false 5');
    assert.equal(st('/a 1 def 5 dict begin /a 2 store end a'), '2');
    assert.equal(st('/q 1 def /q where { pop true } { false } ifelse /none where'), 'true false');
    assert.equal(st('/d << /x 1 /y 2 >> def d /x undef d /x known d length'), 'false 1');
    assert.equal(st('<< 1 (one) 1.0 (uno) >> length'), '1');
    assert.equal(st('2 dict begin currentdict /zz 3 put zz end'), '3');
  });

  it('type and attributes', () => {
    assert.equal(st('1 type 1.0 type (s) type /n type [1] type {1} type << >> type null type mark type /add load type'),
      'integertype realtype stringtype nametype arraytype arraytype dicttype nulltype marktype operatortype');
    assert.equal(st('{1} xcheck [1] xcheck [1] cvx xcheck /a cvx xcheck'), 'true false true true');
    assert.equal(st('(a) readonly wcheck (a) wcheck'), 'false true');
  });

  it('bind replaces operator names, also in nested procedures', () => {
    assert.equal(st('{ add { mul } myname } bind 0 get type'), 'operatortype');
    assert.equal(st('{ add { mul } myname } bind 1 get 0 get type'), 'operatortype');
    assert.equal(st('/myname {} def { myname } bind 0 get type'), 'nametype');
  });

  it('packedarray, setpacking', () => {
    assert.equal(st('1 2 3 3 packedarray type true setpacking currentpacking'), 'packedarraytype true');
  });
});

describe('EPS interpreter: VM save and restore', () => {
  it('restores dictionary, array and string contents changed after the save', () => {
    const src = `
      /a [1 2 3] def /s (abc) def /d 4 dict def d /k 1 put
      save
        a 0 99 put s 0 88 put d /k 2 put d /new 3 put /x 7 def
      restore
      a 0 get s 0 get d /k get d /new known /x where`;
    assert.equal(st(src), '1 97 1 false false');
  });

  it('nested saves and restoring the outer one undo both', () => {
    assert.equal(st('/a [0] def save a 0 1 put save a 0 2 put exch restore a 0 get exch pop'), '0');
    assert.equal(st('/a [0] def save a 0 1 put save a 0 2 put restore a 0 get exch pop'), '1');
  });

  it('global VM is not restored', () => {
    assert.equal(st('true setglobal /g [0] def false setglobal save g 0 5 put restore g 0 get'), '5');
  });

  it('restore brings back the graphics state of the save', () => {
    assert.equal(st('3 setlinewidth save 7 setlinewidth restore currentlinewidth'), '3.0');
  });

  it('a stale save object is an error', () => {
    assert.equal(st('save dup restore { restore } stopped'), '--nostringval-- restore true');
  });
});

describe('EPS interpreter: files and filters', () => {
  it('reads hex data from the current file', () => {
    assert.equal(st('currentfile 3 string readhexstring\n414243 pop'), '(ABC)');
  });

  it('readstring and readline', () => {
    assert.equal(st('currentfile 3 string readstring XYZ pop'), '(XYZ)');
    assert.equal(st('currentfile 20 string readline\nthe line\npop'), '(the line)');
  });

  it('ASCII85, ASCIIHex, RunLength and Flate filters on the current file', () => {
    assert.equal(st('currentfile /ASCII85Decode filter 11 string readstring\n87cURD]i,"Ebo80~>\npop'), '(Hello World)');
    assert.equal(st('currentfile /ASCIIHexDecode filter 2 string readstring\n4142>\npop'), '(AB)');
    assert.equal(st('(\\002abc\\375z\\200) /RunLengthDecode filter 10 string readstring pop'), '(abczzzz)');
    const z = Buffer.from(zlib.deflateSync(Buffer.from('flate data'))).toString('hex');
    assert.equal(st(`currentfile /ASCIIHexDecode filter /FlateDecode filter 10 string readstring\n${z}>\npop 1`), '(flate data) 1');
  });

  it('Flate straight on the current file leaves the program after the stream', () => {
    const data = zlib.deflateSync(Buffer.from('xyz'));
    const src = Buffer.concat([Buffer.from('currentfile /FlateDecode filter 3 string readstring\n'), data, Buffer.from('\npop 77')]).toString('latin1');
    assert.equal(st(src), '(xyz) 77');
  });

  it('LZW', () => {
    // "ABABABA": codes 65 66 258 260 then EOD, 9-bit (PLRM's LZW example scheme).
    const codes = [256, 65, 66, 258, 260, 257];
    let bits = '';
    for (const c of codes) bits += c.toString(2).padStart(9, '0');
    while (bits.length % 8) bits += '0';
    const bytes: number[] = [];
    for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    const hex = Buffer.from(bytes).toString('hex');
    assert.equal(st(`<${hex}> /LZWDecode filter 7 string readstring pop`), '(ABABABA)');
  });

  it('SubFileDecode stops at the end string', () => {
    assert.equal(st('currentfile 0 (%%End) /SubFileDecode filter 20 string readstring\nabc%%End\npop pop 5'), '5');
    assert.equal(st('currentfile 0 (%%End) /SubFileDecode filter 20 string readstring\nabc%%End\npop'), '(abc)');
  });

  it('a procedure as a filter source', () => {
    assert.equal(st('/n 0 def { n 2 lt { /n n 1 add def (ab) } { () } ifelse } /ASCIIHexDecode filter 4 string readstring pop'), '(\xab\xab)');
  });

  it('eexec decrypts and runs the encrypted part', () => {
    const plain = Buffer.from('0000/secret 42 def currentfile closefile ');
    let r = 55665;
    const enc = Buffer.alloc(plain.length);
    for (let i = 0; i < plain.length; i++) {
      const c = plain[i] ^ (r >> 8);
      enc[i] = c;
      r = ((c + r) * 52845 + 22719) & 0xffff;
    }
    assert.equal(st(`currentfile eexec ${enc.toString('hex')}\nsecret`), '42');
  });
});

describe('EPS interpreter: limits and hostile input', () => {
  it('an endless loop runs out of time', () => {
    const r = eps('{ } loop', '0 0 10 10', { timeMs: 200, memoryBytes: 64 << 20 });
    assert.ok('failed' in r);
    assert.match(r.message, /longer than/);
  });

  it('endless recursion hits the execution stack cap', () => {
    const r = eps('/f { f 1 } def f');
    assert.ok('failed' in r);
    assert.match(r.message, /execstackoverflow/);
  });

  it('pushing without end hits the operand stack cap', () => {
    const r = eps('{ 1 } loop');
    assert.ok('failed' in r);
    assert.match(r.message, /stackoverflow/);
  });

  it('allocating without end runs out of memory', () => {
    const r = eps('/l [] def { 1000000 array pop } loop', '0 0 10 10', { timeMs: 10000, memoryBytes: 32 << 20 });
    assert.ok('failed' in r);
    assert.match(r.message, /memory/);
  });

  it('a huge string or array is refused', () => {
    const r = eps('2000000000 string');
    assert.ok('failed' in r);
    assert.match(r.message, /limitcheck/);
  });

  it('deeply nested procedures do not break the scanner', () => {
    const r = eps(`${'{'.repeat(50000)}${'}'.repeat(50000)} pop`);
    assert.ok(!('failed' in r), JSON.stringify(r));
  });

  it('dictionary stack overflow', () => {
    const r = eps('{ 1 dict begin } loop');
    assert.ok('failed' in r);
    assert.match(r.message, /dictstackoverflow/);
  });

  it('an operator the converter does not support is named, with its line', () => {
    const r = eps('newpath\n\n(x) (r) file');
    assert.ok('failed' in r);
    assert.match(r.message, /`file` is not supported/);
    assert.equal(r.line, 6);
  });

  it('an undefined name is named', () => {
    const r = eps('1 2 frobnicate');
    assert.ok('failed' in r);
    assert.match(r.message, /`frobnicate`/);
  });

  it('stop outside stopped ends the program quietly', () => {
    const r = eps('0 0 moveto 10 10 lineto stroke stop 1 0 div');
    assert.ok(!('failed' in r));
  });
});

describe('EPS interpreter: more hostile input', () => {
  it('an image data procedure that draws an image inside itself stops at the nesting cap', () => {
    const r = eps('/p { 1 1 8 [1 0 0 1 0 0] /p load image (x) } def 1 1 8 [1 0 0 1 0 0] /p load image');
    assert.ok('failed' in r);
    assert.match(r.message, /nested too deeply|limitcheck/);
  });

  it('a Type 3 glyph that shows itself stops', () => {
    const r = eps(`/T 8 dict begin /FontType 3 def /FontMatrix [1 0 0 1 0 0] def /FontBBox [0 0 1 1] def /Encoding 256 array def
      Encoding 65 /a put /BuildChar { pop pop 1 0 setcharwidth 0 0 moveto (A) show } def currentdict end definefont pop
      /T findfont setfont 0 0 moveto (A) show`);
    assert.ok('failed' in r);
  });

  it('a string grown in a loop runs into the memory budget, not the machine', () => {
    const r = eps('/s () def { /s s length 1000 add string def } loop', '0 0 10 10', { timeMs: 20000, memoryBytes: 8 << 20 });
    assert.ok('failed' in r);
    assert.match(r.message, /memory/);
  });

  it('save and restore give memory back, so a loop of save/allocate/restore runs to the end', () => {
    const r = eps('1 1 200 { pop save 100000 string pop restore } for', '0 0 10 10', { timeMs: 20000, memoryBytes: 4 << 20 });
    assert.ok(!('failed' in r), JSON.stringify(r));
  });
});

describe('EPS interpreter: what Illustrator prologues read', () => {
  it('languagelevel is an integer in systemdict; currenthalftone has a HalftoneType', () => {
    assert.equal(st('systemdict /languagelevel get 2 ge languagelevel'), 'true 3');
    assert.equal(st('currenthalftone /HalftoneType get'), '1');
  });
});

describe('EPS interpreter: resources', () => {
  it('categories are instances of Category; ProcSets are defined and found', () => {
    assert.equal(st('/Generic /Category findresource type /ProcSet /Category findresource /Category get'), 'dicttype /ProcSet');
    assert.equal(st('/P << /x 7 >> /ProcSet defineresource pop /P /ProcSet findresource /x get /P /ProcSet resourcestatus'), '7 1 0 true');
    assert.equal(st('/Nope /ProcSet resourcestatus { /Nope /ProcSet findresource } stopped exch pop'), 'false /Nope /ProcSet true');
    assert.equal(st('/ISOLatin1Encoding /Encoding findresource 233 get'), '/eacute');
  });
});
