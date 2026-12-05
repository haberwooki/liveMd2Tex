'use strict';
// A stand-in converter bundle for the engine test of the converted and cached route (test/engine/figures.test.ts):
// it speaks the converter thread's protocol (src/engine-host/figures/protocol.ts) and answers every figure with a
// whole one-page PDF, 72 x 36 points, filled with a gray that depends on the source's length, so a changed source
// gives other bytes. The same source always gives the same bytes. Test input only; it never ships.

const { workerData } = require('node:worker_threads');

const { port, shared } = workerData;
const word = new Int32Array(shared);

function pdfFor(bytes) {
  const gray = ((bytes.length % 10) / 10).toFixed(1);
  const content = `q ${gray} g 0 0 72 36 re f Q`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 36] /Resources << >> /Contents 4 0 R >>',
    `<< /Length ${content.length}>>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, n) => {
    offsets.push(out.length);
    out += `${n + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

port.on('message', (request) => {
  const pdf = pdfFor(request.bytes);
  port.postMessage({ seq: request.seq, ok: true, pdf, width: 72, height: 36, warnings: [] }, [pdf.buffer]);
  Atomics.store(word, 0, request.seq);
  Atomics.notify(word, 0);
});

Atomics.store(word, 0, -1);
Atomics.notify(word, 0);
