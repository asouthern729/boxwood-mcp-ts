const fs = require('fs');
const D = require('docx');
const {
  Paragraph, TextRun, Table, TableRow, TableCell, ImageRun, AlignmentType, BorderStyle, WidthType,
  ShadingType, HeadingLevel, Bookmark, InternalHyperlink, ExternalHyperlink, VerticalAlign,
  HeightRule, TableLayoutType, TabStopType,
} = D;

const C = { green: '458B61', dk: '2D6B47', tint: 'C8DED1', alt: 'F7F7F7', body: '1A1A1A', mu: '555555', lt: '999999', bd: 'CCCCCC', white: 'FFFFFF' };
const W = 10440; // content width (US Letter, 0.625" margins)

// ---------- text ----------
function run(text, o = {}) {
  return new TextRun({
    text, font: 'Arial', size: o.size || 20, bold: o.b, italics: o.i, color: o.color || C.body,
    characterSpacing: o.sp, allCaps: o.caps, superScript: o.sup, underline: o.u ? {} : undefined, break: o.br,
  });
}
// **bold** inline markup
function rich(str, o = {}) {
  // **bold**   ==yellow flag (needs confirmation)==
  const parts = String(str).replace(/\\\*/g, '\uE000').split(/(\*\*[^*\uE000]+\*\*|==[^=]+==)/g).filter(s => s !== '');
  return parts.map(s => {
    s = s; const un = x => x.replace(/\uE000/g, '*');
    if (s.startsWith('**')) return run(un(s.slice(2, -2)), { ...o, b: true });
    if (s.startsWith('==')) return new TextRun({ text: un(s.slice(2, -2)), font: 'Arial', size: o.size || 20, bold: true, color: C.body, shading: { type: ShadingType.CLEAR, fill: 'FFF200', color: 'auto' } });
    return run(un(s), o);
  });
}
function P(content, o = {}) {
  const children = typeof content === 'string' ? rich(content, o.run || {}) : (Array.isArray(content) ? content : [content]);
  return new Paragraph({
    children, alignment: o.align, keepNext: o.keepNext, keepLines: o.keepLines, pageBreakBefore: o.pb,
    heading: o.heading, border: o.border, shading: o.shading, indent: o.indent, tabStops: o.tabs,
    spacing: { before: o.before ?? 0, after: o.after ?? 100, line: o.line ?? 264, lineRule: o.lineRule },
    numbering: o.numbering,
  });
}
const body = (t, o = {}) => P(t, { after: 110, ...o, run: { size: o.size || 20, color: o.color, ...(o.run || {}) } });
const small = (t, o = {}) => P(t, { after: 60, line: 240, ...o, run: { size: 16, color: C.mu, ...(o.run || {}) } });
const spacer = (n = 120) => new Paragraph({ spacing: { before: 0, after: n, line: 20, lineRule: 'exact' }, children: [new TextRun({ text: '', size: 2 })] });
const pageStart = () => new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0, line: 20, lineRule: 'exact' }, children: [new TextRun({ text: '', size: 2 })] });

function sub(text, o = {}) { // Boxwood sub-header (H2 equivalent)
  return new Paragraph({
    heading: HeadingLevel.HEADING_2, keepNext: true, pageBreakBefore: o.pb,
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: C.green, space: 2 } },
    spacing: { before: o.before ?? 220, after: 90 },
    children: [new TextRun({ text, font: 'Arial', bold: true, color: C.green, size: 24 })],
  });
}
function h3(text, o = {}) {
  return new Paragraph({ heading: HeadingLevel.HEADING_3, keepNext: true, spacing: { before: o.before ?? 140, after: 50 },
    children: [new TextRun({ text, font: 'Arial', bold: true, color: C.dk, size: o.size || 21 })] });
}
function bullet(t, o = {}) {
  return new Paragraph({
    numbering: { reference: 'bul', level: o.level || 0 }, keepLines: true,
    spacing: { before: 25, after: o.after ?? 25, line: o.line ?? 252 },
    children: typeof t === 'string' ? rich(t, { size: o.size || 19, color: o.color }) : t,
  });
}

// ---------- tables ----------
const NB = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const NOB = { top: NB, bottom: NB, left: NB, right: NB };
const GB = { style: BorderStyle.SINGLE, size: 4, color: C.bd };
const GRID = { top: GB, bottom: GB, left: GB, right: GB };
const gutter = (c = 'FFFFFF', s = 24) => { const b = { style: BorderStyle.SINGLE, size: s, color: c }; return { top: b, bottom: b, left: b, right: b }; };
const fill = f => f ? { type: ShadingType.CLEAR, fill: f, color: 'auto' } : undefined;
const AL = { l: AlignmentType.LEFT, c: AlignmentType.CENTER, r: AlignmentType.RIGHT };

function toParas(content, o) {
  const arr = Array.isArray(content) ? content : [content];
  return arr.map(x => {
    if (x instanceof Paragraph) return x;
    return new Paragraph({
      alignment: AL[o.align] || undefined, keepNext: o.keepNext,
      spacing: { before: 0, after: o.after ?? 30, line: o.line ?? 240 },
      children: rich(x, { size: o.size || 18, color: o.color, b: o.b, i: o.i }),
    });
  });
}
function cell(content, w, o = {}) {
  return new TableCell({
    width: { size: w, type: WidthType.DXA }, columnSpan: o.span, shading: fill(o.fill),
    margins: o.margins || { top: 70, bottom: 70, left: 130, right: 130 },
    verticalAlign: o.va || VerticalAlign.CENTER, borders: o.borders || GRID, children: toParas(content, o),
  });
}
function mkTable(widths, rows, o = {}) {
  return new Table({
    width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA }, columnWidths: widths, layout: TableLayoutType.FIXED,
    rows, alignment: o.align,
  });
}
// Standard Boxwood data table. header: array of strings. rows: array of arrays | {group:'text'}.
// each cell: string | string[] | {t, b, align, fill, color, span, size}
function dataTable(widths, header, rows, o = {}) {
  const trs = [];
  const aligns = o.aligns || [];
  if (header) {
    trs.push(new TableRow({
      tableHeader: true, cantSplit: true,
      children: header.map((h, i) => cell(h, widths[i], { fill: C.tint, b: true, color: C.dk, size: o.hsize || 18, align: aligns[i], margins: { top: 80, bottom: 80, left: 130, right: 130 } })),
    }));
  }
  let n = 0;
  rows.forEach(r => {
    if (r.group) {
      trs.push(new TableRow({ cantSplit: true, children: [cell(r.group, widths.reduce((a, b) => a + b, 0), { span: widths.length, fill: C.white, b: true, color: C.dk, size: o.size || 18, align: 'l',
        borders: { ...GRID, top: { style: BorderStyle.SINGLE, size: 8, color: C.green } } })] }));
      n = 0; return;
    }
    const f = n % 2 === 0 ? C.white : C.alt; n++;
    let ci = 0;
    const cells = r.map(c => {
      const spec = (typeof c === 'object' && !Array.isArray(c) && !(c instanceof Paragraph)) ? c : { t: c };
      const span = spec.span || 1;
      const w = widths.slice(ci, ci + span).reduce((a, b) => a + b, 0);
      const al = spec.align || aligns[ci];
      const first = ci === 0 && o.firstBold;
      ci += span;
      return cell(spec.t, w, { fill: spec.fill || f, b: spec.b || first, color: spec.color || (first ? C.dk : undefined), size: spec.size || o.size || 18, align: al, span: span > 1 ? span : undefined });
    });
    trs.push(new TableRow({ cantSplit: true, children: cells }));
  });
  return mkTable(widths, trs);
}

// ---------- banner, callout, tiles ----------
function banner(title, label, anchor) {
  const wl = 8040, wr = W - wl;
  const left = new TableCell({
    width: { size: wl, type: WidthType.DXA }, shading: fill(C.green), borders: NOB, verticalAlign: VerticalAlign.CENTER,
    margins: { top: 130, bottom: 130, left: 240, right: 120 },
    children: [new Paragraph({ heading: HeadingLevel.HEADING_1, keepNext: true, spacing: { before: 0, after: 0 },
      children: [new Bookmark({ id: anchor, children: [new TextRun({ text: title.toUpperCase(), font: 'Arial', bold: true, color: C.white, size: 28 })] })] })],
  });
  const right = new TableCell({
    width: { size: wr, type: WidthType.DXA }, shading: fill(C.dk), borders: NOB, verticalAlign: VerticalAlign.CENTER,
    margins: { top: 130, bottom: 130, left: 120, right: 240 },
    children: [new Paragraph({ alignment: AlignmentType.RIGHT, keepNext: true, spacing: { before: 0, after: 0 },
      children: [new TextRun({ text: label, font: 'Arial', bold: true, color: C.tint, size: 16, characterSpacing: 40 })] })],
  });
  return mkTable([wl, wr], [new TableRow({ cantSplit: true, children: [left, right] })]);
}
function callout(title, text, o = {}) {
  const barc = o.bar || C.green;
  const kids = [];
  if (title) kids.push(new Paragraph({ keepNext: true, spacing: { before: 0, after: 50 }, children: [new TextRun({ text: title, font: 'Arial', bold: true, color: o.titleColor || C.dk, size: o.tsize || 20 })] }));
  (Array.isArray(text) ? text : [text]).forEach(t => kids.push(t instanceof Paragraph ? t : new Paragraph({ spacing: { before: 0, after: 50, line: 252 }, children: rich(t, { size: o.size || 19, color: o.color }) })));
  const w = o.width || W;
  const bd = { top: NB, bottom: NB, right: NB, left: { style: BorderStyle.SINGLE, size: 36, color: barc } };
  return mkTable([w], [new TableRow({ cantSplit: true, children: [new TableCell({
    width: { size: w, type: WidthType.DXA }, shading: fill(o.fill || C.alt), borders: bd, margins: { top: 130, bottom: 100, left: 230, right: 200 }, children: kids })] })]);
}
// tiles: items [{big,label,sub,fill,bigColor}]; cols count; returns table
function tiles(items, o = {}) {
  const cols = o.cols || items.length; const w = Math.floor(W / cols);
  const rows = []; 
  for (let i = 0; i < items.length; i += cols) {
    const slice = items.slice(i, i + cols);
    rows.push(new TableRow({ cantSplit: true, children: Array.from({ length: cols }, (_, k) => {
      const it = slice[k];
      if (!it) return new TableCell({ width: { size: w, type: WidthType.DXA }, borders: gutter(), children: [new Paragraph({ children: [] })] });
      const kids = [];
      if (it.eyebrow) kids.push(new Paragraph({ spacing: { before: 0, after: o.eyeAfter ?? 60 }, children: [new TextRun({ text: it.eyebrow, font: 'Arial', bold: true, color: it.eyeColor || C.green, size: 15, characterSpacing: 30 })] }));
      if (it.big) kids.push(new Paragraph({ alignment: o.center ? AlignmentType.CENTER : undefined, spacing: { before: it.eyebrow ? 0 : (o.bigBefore ?? 80), after: 20, line: 240 }, children: [new TextRun({ text: it.big, font: 'Arial', bold: true, color: it.bigColor || C.dk, size: it.bigSize || o.bigSize || 36 })] }));
      if (it.label) kids.push(new Paragraph({ alignment: o.center ? AlignmentType.CENTER : undefined, spacing: { before: 0, after: 20, line: 240 }, children: rich(it.label, { size: o.lsize || 18, color: it.lcolor || C.body, b: true }) }));
      if (it.sub) (Array.isArray(it.sub) ? it.sub : [it.sub]).forEach(s => kids.push(s instanceof Paragraph ? s : new Paragraph({ alignment: o.center ? AlignmentType.CENTER : undefined, spacing: { before: 0, after: 20, line: 236 }, children: rich(s, { size: o.ssize || 16, color: it.scolor || C.mu }) })));
      return new TableCell({ width: { size: w, type: WidthType.DXA }, shading: fill(it.fill || o.fill || C.tint), borders: gutter('FFFFFF', 30), verticalAlign: o.valign || VerticalAlign.TOP,
        margins: { top: o.padV ?? 140, bottom: o.padV ?? 140, left: 160, right: 140 }, children: kids });
    }) }));
  }
  return mkTable(Array(cols).fill(w), rows);
}
function link(text, anchor, o = {}) {
  return new InternalHyperlink({ anchor, children: [new TextRun({ text, font: 'Arial', bold: o.b ?? true, color: o.color || C.dk, size: o.size || 20 })] });
}
function ext(text, url, o = {}) {
  return new ExternalHyperlink({ link: url, children: [new TextRun({ text, font: 'Arial', color: C.dk, underline: {}, size: o.size || 18, bold: o.b })] });
}
const img = (file, wPx, hPx, o = {}) => { const data = fs.readFileSync(file); return new ImageRun({ type: data[0] === 0xff && data[1] === 0xd8 ? 'jpg' : 'png', data, transformation: { width: wPx, height: hPx }, altText: { title: o.title || 'image', description: o.desc || 'image', name: o.title || 'image' } }); };

module.exports = { D, C, W, run, rich, P, body, small, spacer, pageStart, sub, h3, bullet, NB, NOB, GB, GRID, gutter, fill, AL, cell, mkTable, dataTable, banner, callout, tiles, link, ext, img };
