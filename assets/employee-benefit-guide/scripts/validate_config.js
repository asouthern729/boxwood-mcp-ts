#!/usr/bin/env node
/* Usage: node validate_config.js <config.json>  — checks a benefit-guide config before building. Exit 1 on errors. */
const fs = require('fs'), path = require('path');
const p = path.resolve(process.argv[2] || ''); if (!fs.existsSync(p)) { console.error('Usage: node validate_config.js <config.json>'); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(p, 'utf8')); const E = [], Wn = [];
const req = (o, k, label) => { if (!o || o[k] === undefined || o[k] === '' || /^TODO/i.test(String(o[k]))) E.push(`missing: ${label || k}`); };
req(cfg.employer, 'name', 'employer.name'); req(cfg.plan_year, 'label', 'plan_year.label'); req(cfg.plan_year, 'year_label', 'plan_year.year_label');
['opens', 'closes', 'effective'].forEach(k => req(cfg.enrollment, k, 'enrollment.' + k)); req(cfg.agency, 'name', 'agency.name'); req(cfg.agency, 'website', 'agency.website');
if (cfg.employer && cfg.employer.logo && !fs.existsSync(path.resolve(path.dirname(p), cfg.employer.logo))) Wn.push('employer logo file not found: ' + cfg.employer.logo);
if (!Array.isArray(cfg.sections) || !cfg.sections.length) E.push('sections[] is empty');
const enabled = (cfg.sections || []).filter(s => s.enabled !== false);
// walk every string
const look = (o, k) => k.split('.').reduce((a, x) => (a == null ? a : a[x]), o);
const strings = []; (function w(o, pth) { if (Array.isArray(o)) o.forEach((v, i) => w(v, pth + '[' + i + ']')); else if (o && typeof o === 'object') Object.entries(o).forEach(([k, v]) => w(v, pth + '.' + k)); else if (typeof o === 'string') strings.push([pth, o]); })(cfg, '');
let flagged = 0;
strings.forEach(([pth, s]) => {
  if (pth.startsWith('._readme')) return;
  if (/TODO/.test(s)) Wn.push(`TODO left at ${pth}`);
  (s.match(/\{\{[\w.]+\}\}/g) || []).forEach(t => { if (look(cfg, t.slice(2, -2)) === undefined && !/notices\.tokens/.test(pth)) Wn.push(`unresolved token at ${pth}: ${t}`); });
  if ((s.replace(/\\\*/g, '').match(/\*\*/g) || []).length % 2) Wn.push(`unbalanced ** at ${pth}`);
  if (/==[^=]+==/.test(s)) flagged++;
  if (/\$\d{1,3},\d{2}(?!\d)/.test(s)) Wn.push(`possible money typo at ${pth}: "${(s.match(/\$\d{1,3},\d{2}(?!\d)/) || [])[0]}"`);
});
if (flagged) Wn.push(`${flagged} value(s) flagged ==like this== need confirmation before distribution`);
// age-table monotonic check
const checkTable = (t, where) => { if (!t.rows) return; const age = t.rows.filter(r => Array.isArray(r) && /^(<?\d{2}(-\d{2})?)$/.test(String(r[0]).trim()));
  if (age.length < 3) return; const cols = Math.max(...age.map(r => r.length));
  for (let c = 1; c < cols; c++) { let prev = null; age.forEach(r => { const v = parseFloat(String(r[c] && r[c].t !== undefined ? r[c].t : r[c]).replace(/[$,]/g, '')); if (!isNaN(v)) { if (prev !== null && v < prev) Wn.push(`${where}: rate decreases with age at "${r[0]}" (${v} < ${prev}) \u2014 verify against carrier rate sheet`); prev = v; } }); } };
enabled.forEach(s => {
  const where = 'section ' + s.id;
  (s.blocks || []).forEach(b => { if (b.type === 'table') checkTable(b, where); });
  if (s.type === 'medical' || s.id === 'medical') {
    if (!s.plans || !s.plans.length) E.push(`${where}: plans[] empty`);
    (s.cards || []).forEach(c => { if (c.values.length !== (s.plans || []).length) E.push(`${where}: card "${c.label}" has ${c.values.length} values for ${s.plans.length} plans`); });
    if (s.comparison) s.comparison.rows.forEach(r => { if (Array.isArray(r) && r.length !== s.comparison.header.length) E.push(`${where}: comparison row "${r[0]}" has ${r.length} cells, header has ${s.comparison.header.length}`); });
  } else if (!['eligibility', 'glance', 'cost', 'contacts', 'notices', 'notes'].includes(s.id)) {
    if (!s.blocks && !s.intro && !s.tiles) Wn.push(`${where}: enabled but has no intro/tiles/blocks`);
    if (!s.glance) Wn.push(`${where}: no "glance" entry, so it will not appear in Benefits at a Glance`);
    if (!s.overview && s.id !== 'hsa') Wn.push(`${where}: no "overview" entry, so it will not appear in the 2-page overview`);
  }
});
if (cfg.contributions) cfg.contributions.columns.forEach(c => { if (c.values.length !== cfg.contributions.tiers.length) E.push(`contributions column "${c.label}" has ${c.values.length} values for ${cfg.contributions.tiers.length} tiers`); });
const ovRows = enabled.filter(s => s.overview).length; if (ovRows > 11) Wn.push(`overview has ${ovRows} benefit rows; page 2 may overflow \u2014 shorten text`);
if (cfg.notices) { const lib = require('./notices_render'); (cfg.notices.include || []).forEach(id => { if (!lib.NOTICE_IDS.includes(id)) E.push('unknown notice id: ' + id); });
  const need = ['employer_name', 'plan_admin_name', 'plan_admin_title', 'plan_admin_phone', 'plan_admin_address', 'benefits_contact_name', 'benefits_contact_email', 'ein', 'notice_date', 'medical_carrier', 'street', 'city', 'state_name', 'zip', 'eligible_employees_text', 'eligible_dependents_text'];
  need.forEach(k => { const v = (cfg.notices.tokens || {})[k]; if (!v || /TODO/.test(v)) Wn.push('notices.tokens.' + k + ' not filled'); }); }
console.log(E.length ? 'ERRORS:\n' + E.map(x => ' x ' + x).join('\n') : 'No errors.'); console.log(Wn.length ? '\nWARNINGS:\n' + Wn.map(x => ' - ' + x).join('\n') : '\nNo warnings.');
process.exit(E.length ? 1 : 0);
