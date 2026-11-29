// Generic block renderer: every benefit section is built from these block types.
const fs = require('fs');
const L = require('./lib');
const { D, C, W, P, body, small, spacer, pageStart, sub, h3, bullet, rich, NOB, gutter, fill, cell, mkTable, dataTable, callout, tiles, img } = L;
const { Paragraph, TextRun, TableRow, TableCell, AlignmentType, WidthType, VerticalAlign } = D;

// Boxwood tools app: also reads JPEG sizes (from the first SOF marker), so an employer logo can be a JPEG.
function pngSize(file) {
  const b = fs.readFileSync(file);
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
    throw new Error('unreadable JPEG: ' + file);
  }
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
function fitImage(file, widthPx, alt) { const s = pngSize(file); return new Paragraph({ spacing: { before: 0, after: 60 }, children: [img(file, widthPx, Math.round(widthPx * s.h / s.w), { title: alt || 'Chart', desc: alt || 'Chart' })] }); }
const colorOf = k => ({ dk: C.dk, green: C.green, mu: C.mu, tint: C.tint, alt: C.alt }[k] || k || C.dk);

function steps(items) {
  const wn = 760, wt = W - wn;
  return mkTable([wn, wt], items.map((s, i) => new TableRow({ cantSplit: true, children: [
    new TableCell({ width: { size: wn, type: WidthType.DXA }, shading: fill(C.dk), borders: gutter('FFFFFF', 18), verticalAlign: VerticalAlign.CENTER, margins: { top: 50, bottom: 50, left: 80, right: 80 },
      children: [new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 0, after: 0 }, children: [new TextRun({ text: String(i + 1), font: 'Arial', bold: true, color: C.white, size: 36 })] })] }),
    new TableCell({ width: { size: wt, type: WidthType.DXA }, shading: fill(C.alt), borders: gutter('FFFFFF', 18), verticalAlign: VerticalAlign.CENTER, margins: { top: 70, bottom: 70, left: 200, right: 160 },
      children: [new Paragraph({ spacing: { before: 0, after: 20 }, children: [new TextRun({ text: s.t, font: 'Arial', bold: true, color: C.dk, size: 21 })] }),
        ...(Array.isArray(s.d) ? s.d : [s.d || '']).filter(x => x !== '').map(x => new Paragraph({ spacing: { before: 0, after: 30, line: 250 }, children: rich(x, { size: 18 }) }))] }),
  ] })));
}
function twoCol(left, right, wl = W / 2) {
  const mk = (kids, w, m) => new TableCell({ width: { size: w, type: WidthType.DXA }, borders: gutter('FFFFFF', 4), margins: m, children: kids.length ? kids : [new Paragraph({ children: [] })] });
  return mkTable([wl, W - wl], [new TableRow({ children: [mk(left, wl, { top: 0, bottom: 0, left: 0, right: 160 }), mk(right, W - wl, { top: 0, bottom: 0, left: 160, right: 0 })] })]);
}
function timeline(items) {
  const n = items.length, w = Math.floor(W / n);
  return mkTable(Array(n).fill(w), [new TableRow({ cantSplit: true, children: items.map(it => new TableCell({
    width: { size: w, type: WidthType.DXA }, shading: fill(colorOf(it.color)), borders: gutter('FFFFFF', 30), margins: { top: 140, bottom: 140, left: 180, right: 140 },
    children: [new Paragraph({ spacing: { before: 0, after: 30 }, children: [new TextRun({ text: it.label || '', font: 'Arial', bold: true, color: C.tint, size: 15, characterSpacing: 30 })] }),
      new Paragraph({ spacing: { before: 0, after: 30 }, children: [new TextRun({ text: it.title || '', font: 'Arial', bold: true, color: C.white, size: 26 })] }),
      new Paragraph({ spacing: { before: 0, after: 0, line: 236 }, children: [new TextRun({ text: it.text || '', font: 'Arial', color: C.white, size: 17 })] })] })) })]);
}
function normWidths(widths, ncols) {
  let w = widths && widths.length === ncols ? widths.slice() : [Math.round(W * 0.3), ...Array(ncols - 1).fill(Math.round(W * 0.7 / (ncols - 1)))];
  const sum = w.reduce((a, b) => a + b, 0); w = w.map(x => Math.round(x * W / sum)); w[w.length - 1] += W - w.reduce((a, b) => a + b, 0); return w;
}
function pairsTable(b) {
  const items = b.items, half = Math.ceil(items.length / 2), rows = [];
  const val = v => ({ t: v, b: true, color: C.dk });
  for (let i = 0; i < half; i++) { const l = items[i], r = items[i + half]; rows.push([l[0], val(l[1]), r ? r[0] : '', r ? val(r[1]) : '']); }
  const h = b.header || ['Benefit', 'Coverage', 'Benefit', 'Coverage'];
  return dataTable([3300, 1920, 3300, 1920], h, rows, { aligns: ['l', 'c', 'l', 'c'], size: 17, hsize: 17 });
}
function renderBlock(b, ctx) {
  switch (b.type) {
    case 'sub': return [sub(b.text, { before: b.before })];
    case 'h3': return [h3(b.text, { before: b.before })];
    case 'p': return [body(b.text, { line: 276, keepNext: b.keepNext })];
    case 'small': return [small(b.text, { before: b.before ?? 40, ...(b.line ? { line: b.line } : {}), run: { i: b.italic !== false, ...(b.size ? { size: b.size } : {}), ...(b.bold ? { b: true, color: C.dk } : {}) } })];
    case 'spacer': return [spacer(b.size || 120)];
    case 'pagebreak': return [pageStart()];
    case 'bullets': return b.items.map(t => bullet(t, { size: b.size || 19, line: b.line, after: b.after }));
    case 'tiles': return [tiles(b.items, { cols: b.cols || b.items.length, center: b.center, bigSize: b.bigSize, lsize: b.lsize, ssize: b.ssize, padV: b.padV, fill: b.fill }), spacer(60)];
    case 'table': {
      const n = b.header ? b.header.length : (b.rows.find(r => Array.isArray(r)) || []).length;
      return [dataTable(normWidths(b.widths, n), b.header, b.rows, { aligns: b.aligns, firstBold: b.firstBold !== false, size: b.size, hsize: b.hsize }), spacer(60)];
    }
    case 'pairs': return [pairsTable(b), spacer(60)];
    case 'callout': return [callout(b.title, b.text || '', { fill: b.style === 'important' ? C.tint : C.alt, bar: b.style === 'important' ? C.dk : C.green, size: b.size, width: b.width }), spacer(80)];
    case 'steps': return [steps(b.items), spacer(80)];
    case 'timeline': return [timeline(b.items), spacer(60)];
    case 'columns': { const fx = a => (a || []).map(x => x.type === 'callout' ? { ...x, width: W / 2 - 160 } : x); return [twoCol(renderBlocks(fx(b.left), ctx), renderBlocks(fx(b.right), ctx)), spacer(60)]; }
    case 'chart': case 'barchart': { if (!b.file) return []; return [fitImage(b.file, b.width || 696, b.alt)]; }
    default: throw new Error('Unknown block type: ' + b.type);
  }
}
function renderBlocks(blocks, ctx) { const out = []; (blocks || []).forEach(b => out.push(...renderBlock(b, ctx))); return out; }
module.exports = { renderBlocks, renderBlock, steps, twoCol, timeline, fitImage, pngSize, colorOf, normWidths };
