// 2-page employee overview, assembled from the same config as the full guide.
const L = require('./lib');
const B = require('./blocks');
const S = require('./sections');
const { D, C, W, P, small, spacer, pageStart, sub, bullet, dataTable, banner, tiles, img } = L;
const { Paragraph, TextRun } = D;
const SZ = 17;

function overviewElements(cfg, ctx) {
  const e = [], ov = cfg.overview || {}, en = cfg.enrollment, r = ctx.r;
  e.push(banner(ov.title || `${cfg.plan_year.year_label} Benefits at a Glance`, (cfg.employer.short || cfg.employer.name).toUpperCase(), 'ov_top'), spacer(80));
  e.push(tiles([
    { eyebrow: 'ENROLLMENT OPENS', big: en.opens_short || en.opens, fill: C.tint }, { eyebrow: 'ENROLLMENT CLOSES', big: en.closes_short || en.closes, fill: C.tint },
    { eyebrow: 'COVERAGE STARTS', big: en.effective_short || en.effective, fill: C.tint }, { eyebrow: 'LIFE EVENT? TELL HR WITHIN', big: `${en.life_event_days || 30} days`, fill: C.alt },
  ], { cols: 4, bigSize: 28, padV: 90 }));
  if (ov.who_and_how && ov.who_and_how.length) { e.push(sub('Who can enroll and how', { before: 120 })); ov.who_and_how.forEach(t => e.push(bullet(r(t), { size: SZ }))); }
  const med = ctx.enabled.find(s => s.id === 'medical');
  if (med) {
    e.push(sub(`Medical \u2014 ${med.carrier || 'your plans'} (in-network)`, { before: 140 }));
    const n = med.plans.length, w0 = 2300, rest = Math.floor((W - w0) / n), widths = [w0, ...Array(n).fill(rest)]; widths[n] += W - widths.reduce((a, b) => a + b, 0);
    const rows = [['Network', ...med.plans.map(p => p.network_short || p.network || '')], ...(med.cards || []).filter(c => c.overview).map(c => [c.label, ...c.values])];
    e.push(dataTable(widths, [''].concat(med.plans.map(p => p.name)), rows, { aligns: ['l', ...Array(n).fill('c')], firstBold: true, size: SZ, hsize: 18 }));
  }
  if (cfg.contributions) {
    const c = cfg.contributions;
    e.push(sub(c.overview_title || 'Your weekly contribution', { before: 140 }), S.contributionsTable(c));
    const note = c.overview_note || c.note; if (note) e.push(small(r(note), { before: 50, run: { i: true } }));
  }
  const hsa = ctx.enabled.find(s => s.id === 'hsa');
  if (hsa && hsa.overview_bullets) { e.push(sub(hsa.overview_title || 'Health Savings Account (HSA plans only)', { before: 140 })); hsa.overview_bullets.forEach(t => e.push(bullet(r(t), { size: SZ }))); }
  const rows = ctx.enabled.filter(s => s.overview).map(s => [s.overview.name || s.glance && s.glance.name || s.title, s.overview.what, s.overview.cost || '']);
  if (rows.length) {
    e.push(pageStart(), banner(ov.page2_title || 'Your Other Benefits', 'OVERVIEW', 'ov_other'), spacer(80));
    e.push(dataTable([1900, 5500, 3040], ['Benefit', 'What you get', 'Your cost'], rows.map(x => x.map(v => Array.isArray(v) ? v.map(r) : r(v))), { firstBold: true, size: 16, hsize: 17 }));
  } else e.push(pageStart());
  const q = (cfg.contacts && cfg.contacts.quick) || [];
  if (q.length) { e.push(sub('Who to call', { before: 140 }), tiles(q.slice(0, 4).map(c => ({ eyebrow: c.eyebrow, fill: C.tint, sub: c.lines })), { cols: Math.min(4, q.length), ssize: 16, padV: 100 })); }
  e.push(small(r(ov.disclaimer || 'This overview is a summary. The full Employee Benefits Guide and your plan documents control; if anything differs, the plan documents prevail.'), { before: 100, run: { i: true } }));
  return e;
}
module.exports = { overviewElements };
