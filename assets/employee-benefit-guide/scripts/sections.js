const fs = require('fs');
const L = require('./lib');
const B = require('./blocks');
const { D, C, W, P, body, small, spacer, pageStart, sub, h3, bullet, rich, NOB, NB, gutter, fill, cell, mkTable, dataTable, banner, callout, tiles, link, ext, img } = L;
const { Paragraph, TextRun, TableRow, TableCell, AlignmentType, BorderStyle, WidthType, VerticalAlign, HeightRule, TabStopType } = D;

const DEFAULT_BLURBS = {
  eligibility: 'Who can enroll, when coverage begins, how to enroll, and how to make changes.', glance: 'Every benefit on one page \u2014 what it offers and who pays.',
  medical: 'Your medical plan choices and how they compare.', hsa: 'Tax advantages, contribution limits, and how to activate your account.',
  dental: 'Dental coverage and what it pays.', vision: 'Vision coverage and allowances.', cost: 'What each benefit costs you.',
  life: 'Basic and voluntary life and AD&D coverage.', disability: 'Short-term and long-term income protection.', accident: 'Cash benefits for out-of-pocket costs after an accident.',
  critical_illness: 'A lump-sum benefit paid after a covered diagnosis.', hospital_indemnity: 'Payments to help cover the costs of a hospital stay.',
  eap: 'Counseling, work-life, legal, and financial resources.', contacts: 'Who to call for questions about your benefits.', notices: 'Federal notices about your group health plan.',
};
const DEFAULT_TITLES = { eligibility: 'Eligibility & Enrollment', glance: 'Benefits at a Glance', medical: 'Medical Insurance', hsa: 'Health Savings Account', dental: 'Dental Insurance', vision: 'Vision Insurance',
  cost: 'Your Weekly Cost', life: 'Life & AD&D Insurance', disability: 'Disability Insurance', accident: 'Voluntary Accident Insurance', critical_illness: 'Critical Illness Insurance',
  hospital_indemnity: 'Hospital Indemnity Insurance', eap: 'Employee Assistance Program', contacts: 'Important Contacts', notices: 'Required Notices' };
const NO_NUMBER = new Set(['notes']);

const startSection = (sec, ctx) => [pageStart(), banner(sec.title, sec.id === 'notes' ? 'NOTES' : `SECTION ${sec.num}`, 'sec_' + sec.id), spacer(140)];
// Boxwood tools app (Patrick, 2026-07-29: renewing benefits get "text indicating what has changed"):
// a section's `changes` lines render as a tinted callout right under its banner.
const changesCallout = (sec, ctx) => (Array.isArray(sec.changes) && sec.changes.length)
  ? [callout(`What\u2019s changed for ${ctx.cfg.plan_year.year_label}`, sec.changes.map(ctx.r), { fill: C.tint, bar: C.dk }), spacer(100)] : [];

// ---------------------------------------------------------------- front matter
function cover(ctx) {
  const { cfg, r } = ctx; const e = []; const emp = cfg.employer, py = cfg.plan_year, en = cfg.enrollment, cv = cfg.cover || {};
  const g = new TableCell({ width: { size: W, type: WidthType.DXA }, shading: fill(C.dk), borders: NOB, verticalAlign: VerticalAlign.TOP, margins: { top: 640, bottom: 560, left: 640, right: 640 }, children: [
    new Paragraph({ spacing: { before: 0, after: 1500 }, children: [new TextRun({ text: (cv.eyebrow || 'OPEN ENROLLMENT  |  EMPLOYEE BENEFITS'), font: 'Arial', bold: true, color: C.tint, size: 18, characterSpacing: 60 })] }),
    new Paragraph({ spacing: { before: 0, after: 80 }, children: [new TextRun({ text: py.year_label, font: 'Arial', bold: true, color: C.tint, size: 64 })] }),
    new Paragraph({ spacing: { before: 0, after: 0, line: 980, lineRule: 'exact' }, children: [new TextRun({ text: 'Employee Benefits', font: 'Arial', bold: true, color: C.white, size: 88 })] }),
    new Paragraph({ spacing: { before: 0, after: 360, line: 980, lineRule: 'exact' }, border: { bottom: { style: BorderStyle.SINGLE, size: 18, color: C.green, space: 14 } }, children: [new TextRun({ text: 'Guide', font: 'Arial', bold: true, color: C.white, size: 88 })] }),
    new Paragraph({ spacing: { before: 0, after: 260, line: 300 }, children: [new TextRun({ text: r(cv.subtitle || `Your guide to the coverage, costs, and resources available through ${emp.name}`), font: 'Arial', color: C.white, size: 26 })] }),
    new Paragraph({ spacing: { before: 0, after: 0 }, children: [new TextRun({ text: `Plan Year: ${py.label}`, font: 'Arial', bold: true, color: C.tint, size: 22 })] }),
  ] });
  e.push(mkTable([W], [new TableRow({ height: { value: 7000, rule: HeightRule.ATLEAST }, children: [g] })]), spacer(300));
  if (ctx.employerLogo) { const s = B.pngSize(ctx.employerLogo); const w = 235; e.push(new Paragraph({ spacing: { before: 0, after: 220 }, children: [img(ctx.employerLogo, w, Math.round(w * s.h / s.w), { title: `${emp.name} logo`, desc: `${emp.name} logo` })] })); }
  e.push(tiles([
    { eyebrow: 'OPEN ENROLLMENT BEGINS', big: en.opens, sub: 'Review your options in this guide' },
    { eyebrow: 'OPEN ENROLLMENT ENDS', big: en.closes, sub: `Make elections in ${(en.system && en.system.name) || 'the enrollment system'}` },
    { eyebrow: 'NEW ELECTIONS EFFECTIVE', big: en.effective, sub: `Your ${py.year_label} benefits begin` },
  ], { cols: 3, bigSize: 30, padV: 160, eyeAfter: 100 }), spacer(260));
  return e;
}
// "Presented by" sits in the cover's first-page footer so it stays at the bottom of the page however tall the cover runs
function coverFooter(ctx) {
  const bs = B.pngSize(ctx.agencyLogo);
  return [
    new Paragraph({ spacing: { before: 0, after: 60 }, children: [new TextRun({ text: 'PRESENTED BY', font: 'Arial', bold: true, color: C.mu, size: 15, characterSpacing: 60 })] }),
    new Paragraph({ spacing: { before: 0, after: 40 }, children: [img(ctx.agencyLogo, 200, Math.round(200 * bs.h / bs.w), { title: 'Agency logo', desc: 'Agency logo' })] }),
    small(ctx.cfg.agency.website, { after: 0 }),
  ];
}
function welcome(ctx) {
  const { cfg, r } = ctx; const w = cfg.welcome || {}, en = cfg.enrollment, emp = cfg.employer, py = cfg.plan_year;
  const e = [pageStart(), banner('Welcome to Open Enrollment', 'WELCOME', 'sec_welcome'), spacer(160)];
  e.push(P(w.headline || 'Pick the best benefits for you and your family', { after: 120, run: { size: 34, b: true, color: C.dk } }));
  const paras = w.paragraphs || [
    `${emp.name} strives to provide you and your family with a comprehensive and valuable benefits package. We want to make sure you\u2019re getting the most out of our benefits, which is why we\u2019ve put together this Employee Benefits Guide for Open Enrollment.`,
    `${emp.name} believes our benefits should make a difference to you, to your job, and to the life you lead outside of work. We are committed to supporting you both personally and professionally, and an important part of that is a benefits program that meets the needs of you and your family.`,
    'Benefits are more valuable than ever before and are a significant part of your total compensation package. We are continuously looking for ways to ensure our programs are meaningful to you. We want you to feel healthy each day, so you can continue to see yourself at your best.',
    `Whether you\u2019re enrolling for the first time as a new hire or taking a fresh look at your options for the new year, this guide has the details you need to make an informed decision about your healthcare needs for ${py.year_label}.`];
  paras.forEach(t => e.push(body(r(t), { line: 288, after: 130 })));
  e.push(spacer(80));
  e.push(tiles([
    { eyebrow: 'STEP ONE', big: en.opens_short || en.opens, label: 'Open enrollment begins', fill: C.tint },
    { eyebrow: 'STEP TWO', big: en.closes_short || en.closes, label: 'Open enrollment ends', fill: C.tint },
    { eyebrow: 'COVERAGE STARTS', big: en.effective_short || en.effective, label: 'New elections effective', fill: C.tint },
    { eyebrow: 'LIFE EVENTS', big: `${en.life_event_days || 30} days`, label: 'to notify HR of a qualifying event', fill: C.alt },
  ], { cols: 4, bigSize: 34, lsize: 17, padV: 150, eyeAfter: 100 }), spacer(160));
  e.push(callout(w.callout_title || 'Why open enrollment matters', (w.callout || [
    'Open enrollment allows employees to make changes to their benefits without experiencing a Qualified Life Event as defined by the IRS. The decisions you make during open enrollment can have a significant impact on your life and finances, so it is important to weigh your options carefully.',
    'If you have questions about any of the benefits mentioned in this guide, please don\u2019t hesitate to reach out to HR.']).map(r), { fill: C.alt }), spacer(160));
  e.push(sub('Your open enrollment checklist', { before: 60 }));
  const has = id => ctx.enabled.some(s => s.id === id);
  const sys = (en.system && en.system.name) || 'the enrollment system';
  const items = w.checklist || [
    'Read through the plan options and costs in this guide.',
    ...(has('medical') ? [`Check that your doctors and facilities are in the ${ctx.medicalCarrier || 'medical'} network \u2014 you will always maximize your benefits with in-network providers.`] : []),
    ...(has('hsa') ? ['If you choose an HSA plan, decide how much to contribute.'] : []),
    ...(has('life') ? ['Add or update your beneficiaries for life coverage.'] : []),
    `Log in to ${sys} and confirm your elections by **${en.closes}**.`];
  items.forEach(t => e.push(new Paragraph({ spacing: { before: 40, after: 40, line: 260 }, indent: { left: 420, hanging: 420 }, tabStops: [{ type: TabStopType.LEFT, position: 420 }],
    children: [new TextRun({ text: '\u2610', font: 'Segoe UI Symbol', color: C.green, size: 24 }), new TextRun({ text: '\t', font: 'Arial' }), ...rich(r(t), { size: 19 })] })));
  return e;
}
function contents(ctx) {
  const e = [pageStart(), banner('Inside This Guide', 'CONTENTS', 'sec_contents'), spacer(160)];
  const items = ctx.numbered.map(s => ({ eyebrow: `SECTION ${s.num}`, fill: C.alt, sub: [new Paragraph({ spacing: { before: 0, after: 40, line: 240 }, children: [link(s.title, 'sec_' + s.id, { size: 21 })] }), s.blurb || DEFAULT_BLURBS[s.id] || ''] }));
  e.push(tiles(items, { cols: 3, padV: 150, ssize: 17 }));
  const q = (ctx.cfg.contacts && ctx.cfg.contacts.quick) || [];
  if (q.length) {
    e.push(spacer(160), sub('Questions? Start here', { before: 80 }));
    e.push(tiles(q.slice(0, 4).map(c => ({ eyebrow: c.eyebrow, fill: C.tint, sub: c.lines })), { cols: Math.min(4, q.length), ssize: 16, padV: 130 }));
  }
  e.push(spacer(120), small('Tip: in Word or a PDF viewer, select any section title above to jump straight to it.', { run: { i: true } }));
  return e;
}

// ---------------------------------------------------------------- sections
function eligibility(sec, ctx) {
  const d = sec.data || sec, e = [...startSection(sec, ctx)], r = ctx.r;
  if (d.tiles) e.push(tiles(d.tiles, { cols: d.tiles.length, center: true, bigSize: 36, padV: 100 }));
  if (d.who) { e.push(sub('Who is eligible?', { before: 160 }), body(r(d.who.text))); if (d.who.inline) e.push(body(`**${d.who.inline}**`, { indent: { left: 240 } })); }
  if (d.waiting) e.push(sub('Waiting periods', { before: 160 }), body(r(d.waiting)));
  if (d.enroll) { e.push(sub('How to enroll', { before: 160 }), body(r(d.enroll.intro || ''))); if (d.enroll.steps) e.push(B.steps(d.enroll.steps.map(s => ({ t: r(s.t), d: Array.isArray(s.d) ? s.d.map(r) : r(s.d || '') })))); }
  if (d.changes) {
    e.push(sub('How to make changes', { before: 160 }), body(r(d.changes.intro), { keepNext: true }));
    const ev = d.changes.events || []; const h = Math.ceil(ev.length / 2);
    e.push(B.twoCol(ev.slice(0, h).map(t => bullet(t)), ev.slice(h).map(t => bullet(t))), spacer(100));
    if (d.changes.callout) e.push(callout(r(d.changes.callout.title), r(d.changes.callout.text), { fill: C.tint, bar: C.dk }));
  }
  return e;
}
function glance(sec, ctx) {
  const e = [...startSection(sec, ctx)];
  e.push(body(ctx.r(sec.intro || `Here is everything available to you for ${ctx.cfg.plan_year.year_label}. Select a section name to jump to the details.`), { after: 120 }));
  const rows = [];
  ctx.enabled.forEach(s => { if (!s.glance) return; const g = s.glance;
    rows.push([g.name || s.title, g.highlights, g.who_pays || '', new Paragraph({ spacing: { before: 0, after: 0 }, children: [link(`Section ${s.num}`, 'sec_' + s.id, { size: 17 })] })]); });
  e.push(dataTable([2150, 5150, 1750, 1390], ['Benefit', 'Highlights', 'Who pays', 'Details'], rows, { firstBold: true, size: 17 }));
  if (sec.note) e.push(spacer(120), small(ctx.r(sec.note), { run: { i: true } }));
  return e;
}
function planCards(sec) {
  const n = sec.plans.length, w = Math.floor(W / n), colors = [C.dk, C.green, C.mu, C.lt];
  const hdr = (p, i) => new TableCell({ width: { size: w, type: WidthType.DXA }, shading: fill(p.color ? B.colorOf(p.color) : colors[i % 4]), borders: gutter('FFFFFF', 30), margins: { top: 160, bottom: 140, left: 180, right: 140 },
    children: [new Paragraph({ spacing: { before: 0, after: 40 }, children: [new TextRun({ text: p.name, font: 'Arial', bold: true, color: C.white, size: 26 })] }), new Paragraph({ spacing: { before: 0, after: 0, line: 232 }, children: [new TextRun({ text: p.network || '', font: 'Arial', color: C.white, size: 16 })] })] });
  const m = (label, val) => [new Paragraph({ spacing: { before: 0, after: 60 }, children: [new TextRun({ text: label.toUpperCase(), font: 'Arial', bold: true, color: C.mu, size: 14, characterSpacing: 20 })] }), new Paragraph({ spacing: { before: 0, after: 0 }, children: [new TextRun({ text: val, font: 'Arial', bold: true, color: C.dk, size: 21 })] })];
  const mc = arr => new TableCell({ width: { size: w, type: WidthType.DXA }, shading: fill(C.alt), borders: gutter('FFFFFF', 30), margins: { top: 90, bottom: 90, left: 180, right: 140 }, children: arr });
  const rows = [new TableRow({ cantSplit: true, children: sec.plans.map(hdr) })];
  (sec.cards || []).filter(c => c.guide !== false).forEach(c => rows.push(new TableRow({ cantSplit: true, children: sec.plans.map((_, i) => mc(m(c.label, c.values[i] || ''))) })));
  const widths = Array(n).fill(w); widths[n - 1] += W - w * n;
  return mkTable(widths, rows);
}
function medical(sec, ctx) {
  const e = [...startSection(sec, ctx)], r = ctx.r;
  e.push(...changesCallout(sec, ctx));
  if (sec.intro) (Array.isArray(sec.intro) ? sec.intro : [sec.intro]).forEach(t => e.push(body(r(t), { line: 276 })));
  e.push(sub(sec.cards_title || 'Your plan options'), planCards(sec), spacer(100));
  (sec.callouts || []).forEach(c => e.push(callout(r(c.title), r(c.text), { fill: C.tint, bar: C.dk }), spacer(60)));
  if (sec.basics && sec.basics.length) {
    e.push(sub(sec.basics_title || 'Understanding your healthcare coverage', { before: 240 }));
    for (let i = 0; i < sec.basics.length; i += 2) e.push(tiles(sec.basics.slice(i, i + 2).map(b => ({ eyebrow: b.title.toUpperCase(), fill: C.alt, sub: b.text })), { cols: 2, ssize: 17, padV: 150 }));
  }
  if (sec.comparison) {
    const c = sec.comparison; e.push(pageStart(), sub(c.title || 'Medical plan comparison', { before: 0 }));
    if (c.intro) e.push(body(r(c.intro), { after: 100 }));
    const n = c.header.length; const w0 = 3600, rest = Math.floor((W - w0) / (n - 1)); const widths = [w0, ...Array(n - 1).fill(rest)]; widths[n - 1] += W - widths.reduce((a, b) => a + b, 0);
    e.push(dataTable(widths, c.header, c.rows, { aligns: ['l', ...Array(n - 1).fill('c')], firstBold: true, size: 18 }));
    if (c.footnote) e.push(spacer(80), small(c.footnote, { run: { b: true, color: C.body, i: false } }));
  }
  (sec.blocks || []).forEach(b => e.push(...B.renderBlock(b, ctx)));
  return e;
}
function generic(sec, ctx) {
  const e = sec.page_break === false ? [banner(sec.title, `SECTION ${sec.num}`, 'sec_' + sec.id), spacer(140)] : [...startSection(sec, ctx)], r = ctx.r;
  e.push(...changesCallout(sec, ctx));
  (Array.isArray(sec.intro) ? sec.intro : sec.intro ? [sec.intro] : []).forEach(t => e.push(body(r(t), { line: 276 })));
  if (sec.tiles) e.push(tiles(sec.tiles.items || sec.tiles, { cols: sec.tiles.cols || (sec.tiles.items || sec.tiles).length, center: sec.tiles.center !== false, bigSize: sec.tiles.bigSize || 32, ssize: 16, lsize: 16 }), spacer(60));
  e.push(...B.renderBlocks(JSON.parse(JSON.stringify(sec.blocks || []), (k, v) => typeof v === 'string' ? r(v) : v), ctx));
  return e;
}
const contribHeader = c => c.columns.map(col => (col.group && col.group !== col.label) ? [col.group, col.label] : col.label);
function contributionsTable(c) {
  const rows = c.tiers.map((t, i) => [t, ...c.columns.map(col => col.values[i])]);
  const n = c.columns.length + 1, w0 = 2440, rest = Math.floor((W - w0) / (n - 1)); const widths = [w0, ...Array(n - 1).fill(rest)]; widths[n - 1] += W - widths.reduce((a, b) => a + b, 0);
  return dataTable(widths, [c.tier_label || 'Coverage tier', ...contribHeader(c)], rows, { aligns: ['l', ...Array(n - 1).fill('c')], firstBold: true, size: 19 });
}
function cost(sec, ctx) {
  const c = ctx.cfg.contributions, e = [...startSection(sec, ctx)], r = ctx.r;
  e.push(...changesCallout(sec, ctx));
  (c.intro || []).forEach(t => e.push(body(r(t), { line: 276 })));
  e.push(sub(c.table_title || 'Employee cost by coverage tier'), contributionsTable(c));
  if (c.chart && c.chart.file) { e.push(sub(c.chart.title || 'Cost comparison'), B.fitImage(c.chart.file, 696, c.chart.title)); }
  (c.blocks || []).forEach(b => e.push(...B.renderBlock(b, ctx)));
  if (c.note) e.push(small(r(c.note), { before: 60, run: { i: true } }));
  return e;
}
function contacts(sec, ctx) {
  const e = [...startSection(sec, ctx)], c = ctx.cfg.contacts;
  e.push(body(ctx.r(sec.intro || 'Keep this page handy. Questions about plan details, claims, or your enrollment? These are the people and numbers to call.'), { after: 120 }));
  e.push(dataTable([2150, 2750, 1750, 3790], ['Carrier / organization', 'Contact', 'Phone', 'Website / email'], c.rows.map(x => [x.org, x.contact, x.phone, x.web]), { firstBold: true, size: 17 }));
  e.push(spacer(160), callout('Disclaimer', ctx.r(c.disclaimer || 'The information in this Enrollment Guide is presented for illustrative purposes and is based on information provided by the employer. The text contained in this guide was taken from various summary plan descriptions and benefit information. While every effort was taken to accurately report your benefits, discrepancies or errors are always possible. In case of discrepancy between the guide and actual plan documents, the actual plan documents will prevail. All information is confidential, pursuant to the Health Insurance Portability and Accountability Act of 1996. If you have any questions about the guide, please contact HR.'), { fill: C.alt, size: 16, tsize: 18, bar: C.lt, titleColor: C.mu }));
  return e;
}
function notes(sec, ctx) {
  const e = [pageStart(), banner(sec.title || 'Take Away Notes', 'NOTES', 'sec_notes'), spacer(200)];
  for (let i = 0; i < 22; i++) e.push(new Paragraph({ spacing: { before: 0, after: 0, line: 520, lineRule: 'exact' }, border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: C.bd, space: 1 } }, children: [] }));
  return e;
}
module.exports = { cover, coverFooter, welcome, contents, eligibility, glance, medical, generic, cost, contacts, notes, contributionsTable, DEFAULT_BLURBS, DEFAULT_TITLES, NO_NUMBER };
