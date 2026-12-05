// File operators (PLRM 8.2, "File Operators"), limited to reading the program itself (`currentfile`) and filters on
// it, on strings and on procedures. Nothing opens a file by name: `file`, `run` and `deletefile` are not defined.

import { jpegEnd } from '../codecs/jpeg';
import { BytesFile, ChunkFile, ProgramFile } from './files';
import {
  Ascii85Decode,
  type Decoder,
  AsciiHexDecode,
  BufferFile,
  EexecDecode,
  LazyFile,
  LzwDecode,
  RunLengthDecode,
  SubFileDecode,
  drain,
  flateDecode,
  unpredict,
} from './filters';
import { CAPS, type Interp, stringFile } from './interpreter';
import { FALSE, PSError, TRUE, type PSDict, type PSFile, type PSFileObj, type PSObject, type PSString, int, isNumber, strBytes, typeName } from './objects';

type Ops = Record<string, (ip: Interp) => void>;

/** A closed file, for `currentfile` when nothing is being read. */
const CLOSED: PSFile = {
  name: '%closed',
  read: () => -1,
  unread: () => undefined,
  line: () => 0,
  close: () => undefined,
  closed: true,
};

export function fileObj(f: PSFile): PSFileObj {
  return { t: 'file', f, exec: false };
}

/** A data source as a file: a file, a string (read once) or a procedure (called for each chunk). */
export function sourceFile(ip: Interp, src: PSObject): PSFile {
  if (src.t === 'file') return src.f;
  if (src.t === 'string') return new BytesFile(strBytes(src).slice());
  if (src.t === 'array' && src.exec) {
    return new ChunkFile(() => procChunk(ip, src));
  }
  throw new PSError('typecheck', `a data source cannot be ${typeName(src)}`);
}

/** Call a data-source procedure and take the string it leaves (an empty string ends the data). */
export function procChunk(ip: Interp, proc: PSObject): Uint8Array | null {
  const depth = ip.sp;
  ip.runNested(proc);
  if (ip.sp === depth) throw new PSError('typecheck', 'a data procedure left nothing on the stack');
  const r = ip.pop();
  if (r.t !== 'string') throw new PSError('typecheck', `a data procedure left ${typeName(r)}, not a string`);
  return strBytes(r).slice();
}

function readHex(f: PSFile, s: PSString): number {
  const data = s.s.data;
  let n = 0;
  let hi = -1;
  if (f instanceof ProgramFile) {
    // Fast path: straight over the program's bytes.
    const b = f.bytes;
    let p = f.pos;
    const end = f.end;
    while (n < s.len && p < end) {
      const c = b[p++];
      let v: number;
      if (c >= 48 && c <= 57) v = c - 48;
      else if (c >= 97 && c <= 102) v = c - 87;
      else if (c >= 65 && c <= 70) v = c - 55;
      else continue;
      if (hi < 0) hi = v;
      else {
        data[s.off + n++] = (hi << 4) | v;
        hi = -1;
      }
    }
    f.pos = p;
    return n;
  }
  while (n < s.len) {
    const c = f.read();
    if (c < 0) break;
    let v: number;
    if (c >= 48 && c <= 57) v = c - 48;
    else if (c >= 97 && c <= 102) v = c - 87;
    else if (c >= 65 && c <= 70) v = c - 55;
    else continue;
    if (hi < 0) hi = v;
    else {
      data[s.off + n++] = (hi << 4) | v;
      hi = -1;
    }
  }
  return n;
}

function readRaw(f: PSFile, s: PSString): number {
  if (f instanceof ProgramFile) {
    const block = f.readBlock(s.len);
    s.s.data.set(block, s.off);
    return block.length;
  }
  let n = 0;
  while (n < s.len) {
    const c = f.read();
    if (c < 0) break;
    s.s.data[s.off + n++] = c;
  }
  return n;
}

function paramNum(ip: Interp, d: PSDict | null, key: string, dflt: number): number {
  if (!d) return dflt;
  const v = ip.dictGet(d, key);
  return v && isNumber(v) ? v.v : dflt;
}

/** A decoding filter that checks the interpreter's clock as it works. */
function ticking<T extends Decoder>(ip: Interp, d: T): T {
  d.tick = () => ip.tick();
  return d;
}

function makeFilter(ip: Interp): PSFile {
  // Data held in memory (Flate, ReusableStream, DCT) is limited by what the budget has left and charged as it grows.
  const budgetCap = (): number => Math.min(CAPS.decodedStream, ip.remaining());
  const charge = (bytes: number): void => {
    ip.alloc(bytes);
    ip.tick();
  };
  const name = ip.popName();
  let params: PSDict | null = null;
  // SubFileDecode's Level 2 form takes EODCount and EODString as operands.
  if (name === 'SubFileDecode' && ip.peek().t !== 'dict') {
    const eod = ip.pop();
    const count = ip.popInt();
    const src = ip.pop();
    const s = eod.t === 'string' ? strBytes(eod).slice() : new Uint8Array(0);
    return ticking(ip, new SubFileDecode(sourceFile(ip, src), CAPS.decodedStream, count, s));
  }
  if (ip.peek().t === 'dict') params = ip.popDict();
  const src = ip.pop();
  const cap = CAPS.decodedStream;
  switch (name) {
    case 'ASCIIHexDecode':
      return ticking(ip, new AsciiHexDecode(sourceFile(ip, src), cap));
    case 'ASCII85Decode':
      return ticking(ip, new Ascii85Decode(sourceFile(ip, src), cap));
    case 'RunLengthDecode':
      return ticking(ip, new RunLengthDecode(sourceFile(ip, src), cap));
    case 'LZWDecode': {
      const early = paramNum(ip, params, 'EarlyChange', 1);
      const pred = predictorParams(ip, params);
      const f = ticking(ip, new LzwDecode(sourceFile(ip, src), cap, early));
      if (pred.predictor < 2) return f;
      return new LazyFile(() => {
        const data = drain(f, budgetCap(), 'LZWDecode', charge);
        ip.alloc(data.length);
        return new BufferFile(unpredict(data, pred), 'LZWDecode');
      }, 'LZWDecode');
    }
    case 'FlateDecode': {
      const source = sourceFile(ip, src);
      const pred = predictorParams(ip, params);
      return new LazyFile(() => {
        const f = flateDecode(source, budgetCap, pred, () => ip.tick(), charge);
        ip.alloc(f.data.length);
        return f;
      }, 'FlateDecode');
    }
    case 'SubFileDecode': {
      const count = paramNum(ip, params, 'EODCount', 0);
      const eod = params ? ip.dictGet(params, 'EODString') : undefined;
      const s = eod && eod.t === 'string' ? strBytes(eod).slice() : new Uint8Array(0);
      return ticking(ip, new SubFileDecode(sourceFile(ip, src), cap, count, s));
    }
    case 'ReusableStreamDecode': {
      const data = drain(sourceFile(ip, src), budgetCap(), 'ReusableStreamDecode', charge);
      return new BufferFile(data, 'ReusableStreamDecode', true);
    }
    case 'NullEncode':
    case 'ASCIIHexEncode':
    case 'ASCII85Encode':
    case 'RunLengthEncode':
    case 'LZWEncode':
    case 'FlateEncode':
    case 'DCTEncode':
    case 'CCITTFaxEncode':
      throw new PSError('unsupported', `the ${name} filter writes data, which a figure has no use for`);
    case 'DCTDecode': {
      // JPEG data: kept as bytes; the image operators recognise it and decode it (the shared codecs/jpeg.ts). On the
      // program file the JPEG's own end (its EOI marker) is where the program goes on, as with FlateDecode.
      const source = sourceFile(ip, src);
      return new LazyFile(() => {
        if (source instanceof ProgramFile) {
          const rest = source.remaining();
          const end = Math.min(rest.length, jpegEnd(rest) ?? rest.length);
          if (end > budgetCap()) throw new PSError('limitcheck', `DCTDecode: input over ${budgetCap()} bytes`);
          charge(end);
          source.pos += end;
          return new BufferFile(rest.slice(0, end), 'DCTDecode');
        }
        const data = drain(source, budgetCap(), 'DCTDecode', charge);
        return new BufferFile(data, 'DCTDecode');
      }, 'DCTDecode');
    }
    default:
      throw new PSError('unsupported', `the ${name} filter`);
  }
}

function predictorParams(ip: Interp, d: PSDict | null): { predictor: number; colors: number; bpc: number; columns: number } {
  return {
    predictor: paramNum(ip, d, 'Predictor', 1),
    colors: paramNum(ip, d, 'Colors', 1),
    bpc: paramNum(ip, d, 'BitsPerComponent', 8),
    columns: paramNum(ip, d, 'Columns', 1),
  };
}

export function fileOperators(): Ops {
  return {
    currentfile: (ip) => ip.push(fileObj(ip.currentFile() ?? CLOSED)),
    read: (ip) => {
      const f = ip.popFile();
      const c = f.f.read();
      if (c < 0) ip.push(FALSE);
      else {
        ip.push(int(c));
        ip.push(TRUE);
      }
    },
    readhexstring: (ip) => {
      const s = ip.popString();
      const f = ip.popFile();
      ip.touchString(s.s);
      const n = readHex(f.f, s);
      ip.push({ ...s, len: n });
      ip.push(n === s.len ? TRUE : FALSE);
    },
    readstring: (ip) => {
      const s = ip.popString();
      const f = ip.popFile();
      ip.touchString(s.s);
      const n = readRaw(f.f, s);
      ip.push({ ...s, len: n });
      ip.push(n === s.len ? TRUE : FALSE);
    },
    readline: (ip) => {
      const s = ip.popString();
      const f = ip.popFile().f;
      ip.touchString(s.s);
      let n = 0;
      for (;;) {
        const c = f.read();
        if (c < 0) {
          ip.push({ ...s, len: n });
          ip.push(FALSE);
          return;
        }
        if (c === 10) break;
        if (c === 13) {
          const d = f.read();
          if (d !== 10 && d >= 0) f.unread();
          break;
        }
        if (n >= s.len) throw new PSError('rangecheck', 'readline: the line is longer than the string');
        s.s.data[s.off + n++] = c;
      }
      ip.push({ ...s, len: n });
      ip.push(TRUE);
    },
    bytesavailable: (ip) => {
      const f = ip.popFile().f;
      ip.push(int(f instanceof ProgramFile ? f.end - f.pos : -1));
    },
    flushfile: (ip) => {
      const f = ip.popFile().f;
      if (!(f instanceof ProgramFile)) while (f.read() >= 0) ip.tick();
    },
    closefile: (ip) => {
      const f = ip.popFile().f;
      if (f instanceof ProgramFile && f === ip.program) {
        // Closing the program ends it.
        f.close();
        return;
      }
      f.close();
    },
    resetfile: (ip) => {
      const f = ip.popFile().f;
      if (f instanceof BufferFile && f.reusable) f.reset();
    },
    status: (ip) => {
      const o = ip.pop();
      if (o.t === 'file') ip.push(o.f.closed ? FALSE : TRUE);
      else if (o.t === 'string') ip.push(FALSE); // no file system
      else throw new PSError('typecheck', 'status');
    },
    filter: (ip) => ip.push(fileObj(makeFilter(ip))),
    eexec: (ip) => {
      const src = ip.pop();
      let f: PSFile;
      if (src.t === 'file') f = src.f;
      else if (src.t === 'string') f = stringFile(src);
      else throw new PSError('typecheck', 'eexec');
      ip.beginDict(ip.systemdict);
      const dec = ticking(ip, new EexecDecode(f, CAPS.decodedStream));
      const depth = ip.dstack.length;
      // When the decrypted part ends, take systemdict off the dictionary stack again (PLRM: eexec).
      ip.pushNative((ip2) => {
        if (ip2.dstack.length >= depth && ip2.dstack[depth - 1] === ip2.systemdict) ip2.dstack.splice(depth - 1, 1);
      });
      ip.pushFile(dec);
    },
    setfileposition: () => {
      throw new PSError('unsupported', 'setfileposition');
    },
  };
}

export { drain };
