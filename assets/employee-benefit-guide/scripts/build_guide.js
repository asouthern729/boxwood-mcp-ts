#!/usr/bin/env node
/* Usage: node build_guide.js <config.json> [--out DIR] [--only guide|overview]
   Builds the full employee benefits guide and the 2-page overview from one config file. */
const fs = require('fs'), path = require('path');
const JSZip = require('jszip');
const L = require('./lib'), B = require('./blocks'), S = require('./sections'), N = require('./notices_render'), O = require('./overview');
const { D, C, W, img } = L;
const { Document, Packer, Paragraph, TextRun, Header, Footer, AlignmentType, BorderStyle, LevelFormat, PageNumber, TabStopType } = D;

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const cfgPath = path.resolve(args[0] || ''); if (!args[0] || !fs.existsSync(cfgPath)) { console.error('Usage: node build_guide.js <config.json> [--out DIR] [--only guide|overview]'); process.exit(1); }
const outDir = path.resolve(opt('--out', '.')); fs.mkdirSync(outDir, { recursive: true });
const only = opt('--only', 'both'); const cfgDir = path.dirname(cfgPath);
const ASSETS = path.join(__dirname, '..', 'assets');
const warnings = [];

// ---------- load + resolve {{dotted.tokens}}
let cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const lookup = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
const resolveStr = s => { for (let i = 0; i < 3; i++) s = s.replace(/\{\{([\w.]+)\}\}/g, (m, k) => { const v = lookup(cfg, k); return (v === undefined || typeof v === 'object') ? m : String(v); }); return s; };
const walk = o => Array.isArray(o) ? o.map(walk) : (o && typeof o === 'object') ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, walk(v)])) : typeof o === 'string' ? resolveStr(o) : o;
cfg = walk(cfg);
const rel = p => p && (path.isAbsolute(p) ? p : path.resolve(cfgDir, p));

// ---------- charts
// Boxwood tools app: the house standard has no charts and the server has no Python for make_chart.py,
// so chart blocks and contributions.chart are dropped (with a warning) instead of drawn.
(cfg.sections || []).forEach(s => { if (s.blocks) { const before = s.blocks.length; s.blocks = s.blocks.filter(b => b.type !== 'barchart' && b.type !== 'chart'); if (s.blocks.length < before) warnings.push(`chart removed from section ${s.id}`); } });
if (cfg.contributions && cfg.contributions.chart) { delete cfg.contributions.chart; warnings.push('contributions chart removed'); }

// ---------- sections
const SPECIAL = new Set(['eligibility', 'glance', 'medical', 'cost', 'contacts', 'notices', 'notes']);
let enabled = (cfg.sections || []).filter(s => s.enabled !== false).map(s => ({ ...s, type: s.type || (SPECIAL.has(s.id) ? s.id : 'generic') }));
enabled = enabled.filter(s => { if (s.type === 'cost' && !cfg.contributions) { warnings.push('cost section skipped: no "contributions" in config'); return false; } if (s.type === 'contacts' && !cfg.contacts) { warnings.push('contacts section skipped: no "contacts" in config'); return false; } return true; });
let n = 0; enabled.forEach(s => { s.title = s.title || S.DEFAULT_TITLES[s.id] || s.id; if (!S.NO_NUMBER.has(s.id)) s.num = String(++n).padStart(2, '0'); });
const numbered = enabled.filter(s => s.num && s.id !== 'glance_hidden');
const med = enabled.find(s => s.type === 'medical');
const ctx = { cfg, enabled, numbered, r: resolveStr, medicalCarrier: med && med.carrier,
  employerLogo: cfg.employer.logo ? rel(cfg.employer.logo) : null, agencyLogo: cfg.agency.logo ? rel(cfg.agency.logo) : path.join(ASSETS, 'boxwood-logo.png') };
if (ctx.employerLogo && !fs.existsSync(ctx.employerLogo)) { warnings.push('employer logo not found: ' + ctx.employerLogo); ctx.employerLogo = null; }

const body = [...S.cover(ctx), ...S.welcome(ctx), ...S.contents(ctx)];
enabled.forEach(s => {
  switch (s.type) {
    case 'eligibility': body.push(...S.eligibility(s, ctx)); break;
    case 'glance': body.push(...S.glance(s, ctx)); break;
    case 'medical': body.push(...S.medical(s, ctx)); break;
    case 'cost': body.push(...S.cost(s, ctx)); break;
    case 'contacts': body.push(...S.contacts(s, ctx)); break;
    case 'notes': body.push(...S.notes(s, ctx)); break;
    case 'notices': {
      const nc = cfg.notices || {}; const res = N.renderNotices(nc.include || N.NOTICE_IDS, nc.tokens || {}, { creditable: nc.medicare_creditable !== false });
      body.push(L.pageStart(), L.banner(s.title, `SECTION ${s.num}`, "sec_notices"), L.spacer(140));
      body.push(L.body('The notices on the following pages are provided to you as required by federal law. Please keep them with your other group health plan documents.', { after: 100 }), ...res.elements);
      res.missing.forEach(k => warnings.push(`notice token not provided: ${k}`)); res.skipped.forEach(k => warnings.push('notice skipped: ' + k)); break;
    }
    default: body.push(...S.generic(s, ctx));
  }
});

// ---------- document assembly
const ag = cfg.agency, agLogo = B.pngSize(ctx.agencyLogo);
const hdrRun = (t, o = {}) => new TextRun({ text: t, font: 'Arial', size: 15, color: C.mu, bold: o.b, characterSpacing: 20 });
const mkHeader = left => new Header({ children: [new Paragraph({ tabStops: [{ type: TabStopType.RIGHT, position: W }], spacing: { before: 0, after: 0 }, border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: C.green, space: 4 } },
  children: [hdrRun(left, { b: true }), new TextRun({ text: '\t', font: 'Arial' }), hdrRun(cfg.employer.name)] })] });
const mkFooter = (right) => new Footer({ children: [new Paragraph({ tabStops: [{ type: TabStopType.RIGHT, position: W }], spacing: { before: 0, after: 0 }, border: { top: { style: BorderStyle.SINGLE, size: 4, color: C.bd, space: 6 } },
  children: [img(ctx.agencyLogo, 82, Math.round(82 * agLogo.h / agLogo.w), { title: 'Agency logo', desc: 'Agency logo' }), new TextRun({ text: `   Presented by ${ag.name}  |  ${ag.website}`, font: 'Arial', size: 15, color: C.mu }), new TextRun({ text: '\t', font: 'Arial' }),
    ...(right ? [new TextRun({ text: right, font: 'Arial', size: 15, color: C.mu })] : [new TextRun({ text: 'Page ', font: 'Arial', size: 15, color: C.mu }), new TextRun({ children: [PageNumber.CURRENT], font: 'Arial', size: 15, color: C.mu, bold: true })])] })] });
const styles = { default: { document: { run: { font: 'Arial', size: 20, color: C.body } } }, paragraphStyles: [
  { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: 'Arial', size: 28, bold: true, color: C.white }, paragraph: { spacing: { before: 0, after: 0 }, outlineLevel: 0 } },
  { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: 'Arial', size: 24, bold: true, color: C.green }, paragraph: { spacing: { before: 220, after: 90 }, outlineLevel: 1 } },
  { id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: 'Arial', size: 21, bold: true, color: C.dk }, paragraph: { spacing: { before: 140, after: 50 }, outlineLevel: 2 } }] };
const numbering = { config: [{ reference: 'bul', levels: [
  { level: 0, format: LevelFormat.BULLET, text: '\u2022', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 400, hanging: 240 } }, run: { color: C.green, font: 'Arial' } } },
  { level: 1, format: LevelFormat.BULLET, text: '\u2013', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 800, hanging: 240 } }, run: { color: C.green, font: 'Arial' } } }] }] };
const slug = (cfg.employer.short || cfg.employer.name).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
const yr = cfg.plan_year.year_label.replace(/\u2013|-/g, '-');
const mkDoc = (title, children, o) => new Document({ creator: ag.name, title, compatibility: { version: 15 }, styles, numbering,
  sections: [{ properties: { titlePage: !!o.titlePage, page: { size: { width: 12240, height: 15840 }, margin: o.margin }, },
    headers: o.header ? { default: o.header, first: new Header({ children: [new Paragraph({ children: [] })] }) } : undefined,
    footers: { default: o.footer, first: o.titlePage ? new Footer({ children: o.firstFooter || [new Paragraph({ children: [] })] }) : undefined }, children }] });
// Boxwood tools app: bookmark renumbering (was fix_bookmarks.py) done here with jszip, since the
// server image has no Python. Same rule: each bookmarkStart gets the next id, its bookmarkEnd the same.
async function save(doc, name) {
  const zip = await JSZip.loadAsync(await Packer.toBuffer(doc));
  let n = 0;
  const xml = (await zip.file('word/document.xml').async('string'))
    .replace(/<w:bookmark(?:Start|End)\b[^>]*\/>/g, tok => { if (tok.startsWith('<w:bookmarkStart')) n++; return tok.replace(/w:id="\d+"/, `w:id="${n}"`); });
  zip.file('word/document.xml', xml);
  const out = path.join(outDir, name);
  fs.writeFileSync(out, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  console.log('wrote', out); return out; }

(async () => {
  if (only !== 'overview') await save(mkDoc(`${cfg.employer.name} ${yr} Employee Benefits Guide`, body, { titlePage: true, firstFooter: S.coverFooter(ctx), margin: { top: 1080, right: 900, bottom: 1000, left: 900, header: 450, footer: 420 }, header: mkHeader(`${yr} EMPLOYEE BENEFITS GUIDE`), footer: mkFooter() }), `${slug}_${yr}_Benefits_Guide.docx`);
  if (only !== 'guide') await save(mkDoc(`${cfg.employer.name} ${yr} Benefits at a Glance`, O.overviewElements(cfg, ctx), { margin: { top: 800, right: 900, bottom: 800, left: 900, header: 400, footer: 380 }, footer: mkFooter('Employee overview') }), `${slug}_${yr}_Benefits_Overview.docx`);
  if (warnings.length) { console.log('\nWARNINGS:'); warnings.forEach(w => console.log(' - ' + w)); }
})();
