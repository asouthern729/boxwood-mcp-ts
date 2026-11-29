// Renders notices from references/notices-library.json with {{tokens}} filled from config.notices.tokens
const fs = require('fs');
const path = require('path');
const L = require('./lib');
const { D, C, W, P, rich, sub, bullet, mkTable, cell } = L;
const { Paragraph, TextRun, TableRow, VerticalAlign } = D;
const LIB = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'references', 'notices-library.json'), 'utf8'));
const PB = new Set(['cobra', 'hipaa_privacy', 'medicare_partd', 'marketplace']);
const NS = 17;
const np = (t, o = {}) => P(t, { after: 70, line: 250, ...o, run: { size: NS, ...(o.run || {}) } });

function fillTokens(obj, tokens, missing) {
  const s = JSON.stringify(obj).replace(/\{\{(\w+)\}\}/g, (m, k) => {
    if (tokens[k] === undefined || tokens[k] === '') { missing.add(k); return '[' + k + ']'; }
    return String(tokens[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  });
  return JSON.parse(s);
}
const agency = () => {
  const w = [W / 2, W / 2];
  const mk = (a, wd) => cell([`**${a[0]}**`, a[1], a[2], a[3]], wd, { size: 17, fill: C.alt });
  return mkTable(w, [new TableRow({ cantSplit: true, children: [
    mk(['U.S. Department of Labor', 'Employee Benefits Security Administration', 'www.dol.gov/agencies/ebsa', '1-866-444-EBSA (3272)'], w[0]),
    mk(['U.S. Department of Health and Human Services', 'Centers for Medicare & Medicaid Services', 'www.cms.hhs.gov', '1-877-267-2323, Menu Option 4, Ext. 61565'], w[1])] })]);
};
function stateGrid(rows) {
  const w = [W / 2, W / 2], trs = [];
  for (let r = 0; r + 1 < rows.length; r += 2) {
    const head = rows[r], bd = rows[r + 1];
    trs.push(new TableRow({ cantSplit: true, children: w.map((_, k) => cell(head[k] && head[k].length ? head[k] : [''], w[k], { keepNext: true, fill: C.tint, b: true, color: C.dk, size: 16, margins: { top: 60, bottom: 60, left: 120, right: 120 } })) }));
    trs.push(new TableRow({ cantSplit: true, children: w.map((_, k) => cell((bd[k] && bd[k].length) ? bd[k] : [''], w[k], { fill: C.white, size: 15, va: VerticalAlign.TOP, after: 20, line: 228, margins: { top: 60, bottom: 70, left: 120, right: 120 } })) }));
  }
  return mkTable(w, trs);
}
function formTable(rows) {
  const g = 6, cw = W / g, w = Array(g).fill(cw), trs = [];
  for (let r = 0; r + 1 < rows.length; r += 2) {
    const head = rows[r], val = rows[r + 1], span = g / head.length;
    trs.push(new TableRow({ cantSplit: true, children: head.map(h => cell(h, cw * span, { span, keepNext: true, fill: C.tint, b: true, color: C.dk, size: 16, margins: { top: 50, bottom: 50, left: 120, right: 120 } })) }));
    trs.push(new TableRow({ cantSplit: true, children: head.map((_, k) => cell((val[k] && val[k].length) ? val[k] : [' '], cw * span, { span, keepNext: r + 2 < rows.length, fill: C.white, size: 19, b: true, margins: { top: 70, bottom: 80, left: 120, right: 120 } })) }));
  }
  return mkTable(w, trs);
}
function contactBox(t) {
  const rows = [['Date', t.notice_date], ['Sender', t.employer_name], ['Contact', t.benefits_contact_name], ['Address', t.plan_admin_address], ['Phone Number', t.plan_admin_phone]];
  const w = [2200, W - 2200];
  return mkTable(w, rows.map(r => new TableRow({ cantSplit: true, children: [cell(r[0], w[0], { fill: C.tint, b: true, color: C.dk, size: 17 }), cell(r[1] || '', w[1], { fill: C.white, size: 18 })] })));
}
// returns {elements, missing:Set, skipped:[...]}
function renderNotices(include, tokens, opts = {}) {
  const missing = new Set(), skipped = [], out = [];
  const ids = LIB.order.filter(id => include.includes(id));
  ids.forEach(id => {
    if (id === 'medicare_partd' && opts.creditable === false) { skipped.push('medicare_partd (non-creditable notice text is not in the library \u2014 add it manually)'); return; }
    const items = fillTokens(LIB.notices[id].items, tokens, missing); let first = true;
    items.forEach((it, idx) => {
      switch (it.k) {
        case 'title': { const pb = first && PB.has(id); first = false; out.push(sub(it.t, { pb, before: pb ? 0 : 260 })); break; }
        case 'h': out.push(new Paragraph({ keepNext: true, spacing: { before: 120, after: 40 }, children: [new TextRun({ text: it.t, font: 'Arial', bold: true, color: C.dk, size: 19 })] })); break;
        case 'bp': out.push(np(it.t, { run: { b: true } })); break;
        case 'p': out.push(np(it.t)); break;
        case 'li': out.push(bullet(it.t, { size: NS, level: Math.min(it.lvl || 0, 1) })); break;
        case 'agency': out.push(agency(), L.spacer(100)); break;
        case 'contactbox': out.push(L.spacer(60), contactBox(tokens), L.spacer(100)); break;
        case 'chk': out.push(new Paragraph({ spacing: { before: 30, after: 50, line: 250 }, indent: { left: 700, hanging: 340 }, tabStops: [{ type: D.TabStopType.LEFT, position: 700 }],
          children: [new TextRun({ text: '\u2612', font: 'Segoe UI Symbol', color: C.dk, size: 22 }), new TextRun({ text: '\t', font: 'Arial' }), ...rich(it.t, { size: NS })] })); break;
        case 'table':
          if (/ALABAMA|IOWA|OKLAHOMA/.test(it.rows[0][0].join(' '))) out.push(stateGrid(it.rows), L.spacer(60)); else out.push(formTable(it.rows), L.spacer(100));
          break;
      }
    });
  });
  return { elements: out, missing, skipped, available: LIB.order };
}
module.exports = { renderNotices, NOTICE_IDS: LIB.order };
