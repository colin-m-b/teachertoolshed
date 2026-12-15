'use strict';
/* ══════════════════════════════════════════════════════════
   Stack Splitter

   Two halves of one workflow:
     1. print a QR coversheet per student — or stamp every page of the
        teacher's own worksheet with a small per-page code (1b)
     2. read those QRs back out of a scan of the collected stack and
        cut it into one PDF per student

   Everything runs locally. The scan is read with FileReader, split with
   pdf-lib, and written straight back to disk — there is no upload path
   in this file.
   ══════════════════════════════════════════════════════════ */

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function showToast(msg, dur) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('is-hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.add('is-hidden'), dur || 2600);
}

/* ── filename preferences ──────────────────────────────────
   Which fields go into each split file's name, and in what order.
   Different teachers file these differently (by class, by ID, by name
   only), so this is a per-browser preference rather than a fixed
   convention. Persisted the same way PureWrite keeps its prefs. */
const FN_PREFS_KEY = 'stackSplitter:filenameFields';
const FN_FIELDS = [
  { id: 'fn-class',      key: 'className'   },
  { id: 'fn-name',       key: 'studentName' },
  { id: 'fn-sid',        key: 'studentId'   },
  { id: 'fn-assignment', key: 'assignment'  }
];
const FN_DEFAULTS = { className: true, studentName: true, studentId: true, assignment: true };

function loadFnPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(FN_PREFS_KEY));
    if (saved && typeof saved === 'object') return Object.assign({}, FN_DEFAULTS, saved);
  } catch (e) { /* fall through to defaults */ }
  return Object.assign({}, FN_DEFAULTS);
}

function saveFnPrefs(prefs) {
  try { localStorage.setItem(FN_PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* ignore */ }
}

function readFnPrefs() {
  const prefs = {};
  FN_FIELDS.forEach(f => { prefs[f.key] = $(f.id).getAttribute('aria-checked') === 'true'; });
  return prefs;
}

function applyFnPrefs(prefs) {
  FN_FIELDS.forEach(f => $(f.id).setAttribute('aria-checked', prefs[f.key] ? 'true' : 'false'));
}

function initFilenameSettings() {
  applyFnPrefs(loadFnPrefs());
  FN_FIELDS.forEach(f => {
    $(f.id).addEventListener('click', () => {
      const el = $(f.id);
      el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      let prefs = readFnPrefs();
      if (!FN_FIELDS.some(x => prefs[x.key])) {
        // At least one field has to survive, or every file is named "student".
        el.setAttribute('aria-checked', 'true');
        prefs = readFnPrefs();
        showToast('File names need at least one field on');
      }
      saveFnPrefs(prefs);
      updateFilenamePreview();
    });
  });
  updateFilenamePreview();
}

function updateFilenamePreview() {
  const el = $('filename-preview');
  if (!el) return;
  const real = scan ? exportGroups() : [];
  const sample = real[0] ||
    { owner: { name: 'Jamie Rivera', sid: '10245' }, className: '8 Athens', assignment: 'Narrative Task' };
  el.innerHTML = 'Example: <strong>' + esc(buildNames([sample])[0]) + '</strong>';
}

/* ── lazy library loading ─────────────────────────────────
   The split half pulls ~2.3MB of pdf.js/pdf-lib/jsQR. A teacher who
   only wants coversheets should never pay for it, so nothing below is
   fetched until the work that needs it actually starts. */
const loaded = {};
function loadScript(src) {
  if (loaded[src]) return loaded[src];
  loaded[src] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => { delete loaded[src]; reject(new Error('Could not load ' + src)); };
    document.head.appendChild(s);
  });
  return loaded[src];
}
async function needJsPDF() {
  await loadScript('vendor/jspdf.umd.min.js');
  return window.jspdf.jsPDF;
}
let pdfjsLib = null;
async function needPdfJs() {
  if (!pdfjsLib) {
    pdfjsLib = await import('./vendor/pdf.min.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.mjs';
  }
  return pdfjsLib;
}
async function needPdfLib() {
  await loadScript('vendor/pdf-lib.min.js');
  return window.PDFLib;
}
async function needJsQR() {
  await loadScript('vendor/jsQR.js');
  return window.jsQR;
}

/* ══════════════════════════════════════════════════════════
   PAYLOAD

   TT1|<batch>|<pos>|<class>|<assignment>|<sid>|<name>

   batch  4-char tag for one print run, so a coversheet from a
          different assignment that wanders into the stack is caught
          rather than silently trusted
   pos    "3/28" for a student, "S1/3" for a spare
   sid    school student number, may be empty
   name   may be empty (spares). Last field, so it is rejoined rather
          than split, in case a name ever contains the separator.

   Kept short on purpose: 45-odd characters is a 33x33 QR, which at
   2.5in printed is ~1.9mm per module — about fifteen pixels per module
   in a 200 DPI scan, with room to spare for a staple hole.
   ══════════════════════════════════════════════════════════ */
const PAYLOAD_V = 'TT1';

function cleanField(s) {
  // The separator cannot appear inside a field.
  return String(s == null ? '' : s).replace(/\|/g, '/').trim();
}
function buildPayload(batch, pos, className, assignment, sid, name) {
  return [PAYLOAD_V, batch, pos, cleanField(className), cleanField(assignment),
          cleanField(sid), cleanField(name)].join('|');
}
function parsePayload(raw) {
  if (typeof raw !== 'string') return null;
  const p = raw.split('|');
  if (p.length < 7 || p[0] !== PAYLOAD_V) return null;
  const pos = p[2] || '';
  const m = pos.match(/^(S?)(\d+)\/(\d+)$/);
  if (!m) return null;
  return {
    batch: p[1],
    spare: m[1] === 'S',
    index: parseInt(m[2], 10),
    total: parseInt(m[3], 10),
    className: p[3],
    assignment: p[4],
    sid: p[5],
    name: p.slice(6).join('|'),
    raw: raw
  };
}

/* ── stamped-page payload ──────────────────────────────────

   TT2|<batch>|<sid>|<page>/<pages>

   Printed in the top strip of every page of a stamped worksheet. It
   carries the student's number and the page, and deliberately not the
   name: the name is printed beside it for people to read, and the two
   are joined back together in this browser from the class list. Short
   enough to be a 25x25 code, which stays readable at 0.62in. */
const STAMP_V = 'TT2';

function buildStampPayload(batch, sid, page, pages) {
  return [STAMP_V, batch, cleanField(sid), page + '/' + pages].join('|');
}
function parseStampPayload(raw) {
  if (typeof raw !== 'string') return null;
  const p = raw.split('|');
  if (p.length !== 4 || p[0] !== STAMP_V) return null;
  const m = p[3].match(/^(\d+)\/(\d+)$/);
  if (!m || !p[2]) return null;
  return { batch: p[1], sid: p[2], page: parseInt(m[1], 10), pages: parseInt(m[2], 10), raw: raw };
}

function newBatchTag() {
  return Math.random().toString(36).slice(2, 6);
}

/* ══════════════════════════════════════════════════════════
   1 · COVERSHEETS
   ══════════════════════════════════════════════════════════ */
let rosters = [];

async function initCovers() {
  await ToolshedStore.ready();
  rosters = await ToolshedStore.listRosters();
  fillRosterSelect($('stamp-roster'));
  $('stamp-roster').addEventListener('change', checkStampRoster);
  const sel = $('cov-roster');
  if (!rosters.length) {
    sel.innerHTML = '<option value="">No class lists yet</option>';
    $('cov-warnings').innerHTML =
      '<div class="notice notice--caution">You have no class lists yet. Make one in ' +
      '<a href="rosters.html">My class lists</a> first.</div>';
    return;
  }
  sel.innerHTML = '<option value="">Choose a class…</option>' +
    rosters.map(r => `<option value="${esc(r.id)}">${esc(r.name)} — ${r.studentCount} students</option>`).join('');
  sel.addEventListener('change', checkRosterWarnings);
}

async function checkRosterWarnings() {
  const box = $('cov-warnings');
  box.innerHTML = '';
  const id = $('cov-roster').value;
  if (!id) return;
  const roster = await ToolshedStore.getRoster(id);
  if (!roster) return;

  const noId = roster.students.filter(s => !s.sid);
  const seen = {}, dupes = {};
  roster.students.forEach(s => {
    const k = s.name.toLowerCase();
    if (seen[k]) dupes[k] = s.name; else seen[k] = true;
  });
  const dupeNames = Object.keys(dupes).map(k => dupes[k]);

  /* Duplicate names with no ID to tell them apart is the one combination
     that cannot be resolved later: two coversheets would carry identical
     QR payloads, and two output files would want the same filename. */
  if (dupeNames.length && noId.length) {
    box.innerHTML =
      '<div class="notice notice--error"><strong>These students share a name and have no ID number:</strong>' +
      '<ul>' + dupeNames.map(n => '<li>' + esc(n) + '</li>').join('') + '</ul>' +
      'Their coversheets would be identical and their files would overwrite each other. ' +
      'Add ID numbers in <a href="rosters.html">My class lists</a> first.</div>';
  } else if (noId.length) {
    box.innerHTML =
      '<div class="notice notice--caution">' + noId.length + ' of ' + roster.students.length +
      ' students have no ID number. That works — names alone are enough here — but adding IDs ' +
      'in <a href="rosters.html">My class lists</a> makes the split safer if a class ' +
      'ever gains two students with the same name.</div>';
  }
}

/* Draws a QR as vector rectangles rather than an embedded bitmap, with
   horizontal runs merged into single rects. Vector means the printer
   renders it at its own full resolution instead of resampling a raster,
   which is exactly what a code that has to survive print-then-scan
   wants. */
function drawQr(doc, text, x, y, size) {
  qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];   // diacritics
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const m = size / n;
  doc.setFillColor(0, 0, 0);
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.isDark(r, c)) { c++; continue; }
      const from = c;
      while (c < n && qr.isDark(r, c)) c++;
      doc.rect(x + from * m, y + r * m, (c - from) * m, m, 'F');
    }
  }
  return n;
}

/* The printed name is not decoration: when a QR fails to scan it is what
   lets a teacher identify the sheet from a thumbnail and fix the split by
   hand. So anything a teacher typed or a roster supplied is drawn in the
   embedded font — jsPDF's built-in faces are WinAnsi and would turn
   "Nguyễn" into "NguyÅn". Fixed ASCII chrome can stay on helvetica. */
function coverPage(doc, payload, opts) {
  const PW = 8.5, QR = 2.5, x = (PW - QR) / 2, QB = 1.5 + QR;   // QB: QR's bottom edge
  const FONT = ToolshedPdfFont.register(doc);
  drawQr(doc, payload, x, 1.5, QR);

  // Sized to be read at arm's length off a pile, and shrunk only when a
  // long name or title would otherwise run off the page.
  const fit = (text, size, y) => {
    doc.setFontSize(size);
    while (size > 10 && doc.getTextWidth(text) > PW - 1.5) doc.setFontSize(--size);
    doc.text(text, PW / 2, y, { align: 'center' });
  };

  doc.setFont(FONT, 'bold');
  doc.setTextColor(70, 70, 70);
  fit(opts.assignment, 18, 1.15);

  doc.setTextColor(20, 20, 20);
  fit(opts.name || 'Name:', opts.name ? 34 : 24, QB + 0.7);

  if (opts.sid) {
    doc.setTextColor(50, 50, 50);
    fit('ID ' + opts.sid, 22, QB + 1.15);
  }

  doc.setTextColor(70, 70, 70);
  fit(opts.className, 18, QB + 1.6);

  if (!opts.name) {
    // A spare is useless without somewhere to actually write.
    doc.setDrawColor(120, 120, 120);
    doc.setLineWidth(0.015);
    doc.line(1.75, QB + 2.4, 6.75, QB + 2.4);
    doc.line(1.75, QB + 3.2, 6.75, QB + 3.2);
    doc.setFontSize(13);
    doc.setTextColor(100, 100, 100);
    doc.text('name', 1.75, QB + 2.65);
    doc.text('ID number', 1.75, QB + 3.45);
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.setTextColor(50, 50, 50);
  doc.text('Put this sheet on top of your work.', PW / 2, 10.2, { align: 'center' });
}

async function generateCovers() {
  const rosterId = $('cov-roster').value;
  const assignment = $('cov-assignment').value.trim();
  if (!rosterId) { showToast('Choose a class list'); return; }
  if (!assignment) { showToast('Name the assignment'); $('cov-assignment').focus(); return; }

  const roster = await ToolshedStore.getRoster(rosterId);
  if (!roster || !roster.students.length) { showToast('That class list is empty'); return; }

  const spares = Math.max(0, Math.min(20, parseInt($('cov-spares').value, 10) || 0));
  const btn = $('cov-generate');
  btn.disabled = true;
  btn.textContent = 'Building…';

  try {
    const jsPDF = await needJsPDF();
    const doc = new jsPDF({ unit: 'in', format: 'letter' });
    const batch = newBatchTag();
    const n = roster.students.length;

    roster.students.forEach((s, i) => {
      if (i) doc.addPage();
      coverPage(doc, buildPayload(batch, (i + 1) + '/' + n, roster.name, assignment,
                                  s.sid || '', s.name), {
        assignment: assignment, name: s.name, sid: s.sid || '', className: roster.name
      });
    });
    for (let i = 0; i < spares; i++) {
      doc.addPage();
      coverPage(doc, buildPayload(batch, 'S' + (i + 1) + '/' + spares, roster.name,
                                  assignment, '', ''), {
        assignment: assignment, name: '', sid: '', className: roster.name
      });
    }

    doc.save(safePart(roster.name) + '_' + safePart(assignment) + '_coversheets.pdf');
    showToast('Coversheets ready — ' + n + ' students' + (spares ? ' + ' + spares + ' spare' : ''), 3600);
  } catch (e) {
    showToast('Could not build the PDF: ' + e.message, 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate coversheet PDF';
  }
}

/* ══════════════════════════════════════════════════════════
   1b · STAMPED WORKSHEETS

   The teacher's own worksheet, one personal copy per student, with a
   strip across the top of every page: name, number, page n of N, and a
   small QR. No coversheet to lose or shuffle — every page identifies
   itself, so the split works whatever order the stack comes back in.

   Built in two passes so names with diacritics survive: jsPDF draws the
   strips (it already has the embedded Vietnamese-capable font), then
   pdf-lib lays each strip over the teacher's page. The template is
   embedded once and referenced from every copy, so thirty copies of a
   four-page worksheet do not cost thirty times the file size.
   ══════════════════════════════════════════════════════════ */
const STRIP_IN = 1.0;           // the top inch belongs to the stamp
const BATCHES_KEY = 'stackSplitter:stampBatches';
let stampTemplate = null;       // { name, bytes, sizes:[{w,h}], inked:[pageNo] }

/* A print run is remembered in this browser so a scan can be matched to
   its class list later without the names ever being in the code. Only
   ID numbers are kept here; names are looked up from the class list. */
function loadBatches() {
  try { return JSON.parse(localStorage.getItem(BATCHES_KEY)) || {}; } catch (e) { return {}; }
}
function saveBatch(tag, rec) {
  const all = loadBatches();
  all[tag] = rec;
  const tags = Object.keys(all).sort((a, b) => (all[b].createdAt || '').localeCompare(all[a].createdAt || ''));
  tags.slice(300).forEach(t => delete all[t]);
  try { localStorage.setItem(BATCHES_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
}

function fillRosterSelect(sel) {
  sel.innerHTML = rosters.length
    ? '<option value="">Choose a class…</option>' +
      rosters.map(r => `<option value="${esc(r.id)}">${esc(r.name)} — ${r.studentCount} students</option>`).join('')
    : '<option value="">No class lists yet</option>';
}

function sidProblems(students) {
  const missing = students.filter(s => !s.sid);
  const seen = {}, dupes = [];
  students.forEach(s => {
    if (!s.sid) return;
    const k = s.sid.toLowerCase();
    if (seen[k] && dupes.indexOf(s.sid) < 0) dupes.push(s.sid);
    seen[k] = true;
  });
  return { missing, dupes };
}

async function checkStampRoster() {
  const box = $('stamp-warnings');
  box.innerHTML = '';
  const id = $('stamp-roster').value;
  if (!id) { renderTemplateWarnings(); return; }
  const roster = await ToolshedStore.getRoster(id);
  if (!roster) return;
  const { missing, dupes } = sidProblems(roster.students);
  let html = '';
  if (dupes.length) {
    html += '<div class="notice notice--error"><strong>Two or more students share an ID number:</strong> ' +
      dupes.map(esc).join(', ') + '. Their pages could not be told apart. Fix the numbers in ' +
      '<a href="rosters.html">My class lists</a> first.</div>';
  }
  if (missing.length) {
    html += '<div class="notice notice--caution"><p style="margin:0 0 10px"><strong>' + missing.length +
      ' of ' + roster.students.length + ' students have no ID number.</strong> Each needs one. ' +
      'Numbering them gives each the next unused number and saves it to the class list — keep using ' +
      'that list, and a student\'s number never changes.</p>' +
      '<button class="btn btn--secondary btn--sm" id="stamp-number-btn">Give them numbers</button></div>';
  }
  box.innerHTML = html;
  const b = $('stamp-number-btn');
  if (b) b.addEventListener('click', numberStudents);
  renderTemplateWarnings();
}

/* Numbers are handed out once and kept: the next free integer above the
   highest number already in use, in class-list order. Nobody already
   numbered is ever renumbered, so last month's scans still line up. */
async function numberStudents() {
  const id = $('stamp-roster').value;
  const roster = await ToolshedStore.getRoster(id);
  if (!roster) return;
  const used = {};
  let max = 0;
  roster.students.forEach(s => {
    if (!s.sid) return;
    used[s.sid.toLowerCase()] = true;
    if (/^\d+$/.test(s.sid)) max = Math.max(max, parseInt(s.sid, 10));
  });
  let next = max + 1, count = 0;
  roster.students.forEach(s => {
    if (s.sid) return;
    while (used[String(next)]) next++;
    s.sid = String(next);
    used[s.sid] = true;
    next++; count++;
  });
  await ToolshedStore.saveRoster(roster);
  showToast('Numbered ' + count + ' student' + (count === 1 ? '' : 's'));
  await checkStampRoster();
}

async function handleTemplate(file) {
  if (!file) return;
  if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
    showToast('That is not a PDF'); return;
  }
  // Drop the old template straight away, so a quick click on Generate
  // cannot stamp the previous file while this one is still being read.
  stampTemplate = null;
  $('stamp-generate').disabled = true;
  $('stamp-file-info').innerHTML = '<p class="hint">Reading ' + esc(file.name) + '…</p>';
  try {
    const pdfjs = await needPdfJs();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const task = pdfjs.getDocument({ data: bytes.slice(), wasmUrl: 'vendor/wasm/' });
    const doc = await task.promise;
    const sizes = [], inked = [];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      sizes.push({ w: vp1.width, h: vp1.height });
      /* Anything already printed in the top inch would sit under the
         stamp. Render just that strip and look for ink. */
      const sc = 1.5, vp = page.getViewport({ scale: sc });
      canvas.width = vp.width;
      canvas.height = Math.round(STRIP_IN * 72 * sc);
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let dark = 0;
      for (let k = 0; k < d.length; k += 4) if (d[k] + d[k + 1] + d[k + 2] < 480) dark++;
      if (dark / (d.length / 4) > 0.002) inked.push(i);
      page.cleanup();
    }
    task.destroy().catch(() => {});
    if (!doc.numPages) throw new Error('it has no pages');
    stampTemplate = { name: file.name, bytes: bytes, sizes: sizes, inked: inked };
    renderTemplateWarnings();
  } catch (e) {
    stampTemplate = null;
    $('stamp-file-info').innerHTML = '';
    showToast('Could not read that PDF: ' + e.message, 6000);
  } finally {
    $('stamp-generate').disabled = false;
    $('stamp-file').value = '';
  }
}

function renderTemplateWarnings() {
  const info = $('stamp-file-info');
  if (!stampTemplate) { info.innerHTML = ''; return; }
  const t = stampTemplate, n = t.sizes.length;
  let html = '<p class="hint"><strong>' + esc(t.name) + '</strong> — ' + n + ' page' + (n === 1 ? '' : 's') +
    ' per student.</p>';
  if (t.inked.length) {
    html += '<div class="notice notice--caution">Something is already printed in the top inch of ' +
      (t.inked.length === n ? 'every page' : 'page' + (t.inked.length > 1 ? 's ' : ' ') + t.inked.join(', ')) +
      '. The stamp will print over it. Move it down, or remove any "Name:" line, and drop the PDF in again.</div>';
  }
  info.innerHTML = html;
}

/* One strip, drawn in points on a jsPDF page the same size as the
   template page it will sit on. */
function stampStrip(doc, font, o) {
  const IN = 72, w = o.w;
  const QR = 0.62 * IN, qx = w - 0.45 * IN - QR, qy = 0.24 * IN;
  drawQr(doc, o.payload, qx, qy, QR);

  const left = 0.5 * IN, maxW = qx - left - 0.25 * IN;
  const fit = (text, size) => {
    doc.setFontSize(size);
    while (size > 7 && doc.getTextWidth(text) > maxW) doc.setFontSize(--size);
  };
  doc.setFont(font, 'bold');
  doc.setTextColor(15, 15, 15);
  fit(o.name, 15);
  doc.text(o.name, left, 0.52 * IN);

  const meta = 'No. ' + o.sid + '  ·  ' + o.className + '  ·  ' + o.assignment +
    '  ·  page ' + o.page + ' of ' + o.pages;
  doc.setTextColor(80, 80, 80);
  fit(meta, 9.5);
  doc.text(meta, left, 0.74 * IN);

  doc.setDrawColor(150, 150, 150);
  doc.setLineWidth(0.6);
  doc.line(left, 0.93 * IN, w - 0.45 * IN, 0.93 * IN);
}

async function generateStamped() {
  const rosterId = $('stamp-roster').value;
  const assignment = $('stamp-assignment').value.trim();
  if (!rosterId) { showToast('Choose a class list'); return; }
  if (!assignment) { showToast('Name the assignment'); $('stamp-assignment').focus(); return; }
  if (!stampTemplate) { showToast('Add the worksheet PDF'); return; }
  const roster = await ToolshedStore.getRoster(rosterId);
  if (!roster || !roster.students.length) { showToast('That class list is empty'); return; }
  const { missing, dupes } = sidProblems(roster.students);
  if (missing.length) { showToast('Number the students without an ID first'); return; }
  if (dupes.length) { showToast('Two students share an ID number — fix that first'); return; }

  const btn = $('stamp-generate');
  btn.disabled = true;
  btn.textContent = 'Building…';
  try {
    const [jsPDF, PDFLib] = await Promise.all([needJsPDF(), needPdfLib()]);
    const t = stampTemplate, n = t.sizes.length, students = roster.students;
    const batch = newBatchTag();

    // Pass 1: every strip, one jsPDF page per (student, page).
    const s0 = t.sizes[0];
    const ov = new jsPDF({ unit: 'pt', format: [s0.w, s0.h], orientation: s0.w > s0.h ? 'l' : 'p' });
    const font = ToolshedPdfFont.register(ov);
    let first = true;
    students.forEach((s, si) => {
      for (let p = 0; p < n; p++) {
        const sz = t.sizes[p];
        if (!first) ov.addPage([sz.w, sz.h], sz.w > sz.h ? 'l' : 'p');
        first = false;
        stampStrip(ov, font, {
          w: sz.w, payload: buildStampPayload(batch, s.sid, p + 1, n),
          name: s.name, sid: s.sid, className: roster.name, assignment: assignment,
          page: p + 1, pages: n
        });
      }
      btn.textContent = 'Stamping ' + (si + 1) + '/' + students.length + '…';
    });
    const ovBytes = ov.output('arraybuffer');

    // Pass 2: template underneath, strip on top.
    btn.textContent = 'Assembling…';
    const out = await PDFLib.PDFDocument.create();
    const tmpl = await PDFLib.PDFDocument.load(t.bytes, { ignoreEncryption: true });
    const tIdx = [];
    for (let p = 0; p < n; p++) tIdx.push(p);
    const tEmb = await out.embedPdf(tmpl, tIdx);
    const ovDoc = await PDFLib.PDFDocument.load(ovBytes);
    const oIdx = [];
    for (let k = 0; k < students.length * n; k++) oIdx.push(k);
    const oEmb = await out.embedPdf(ovDoc, oIdx);
    for (let si = 0; si < students.length; si++) {
      for (let p = 0; p < n; p++) {
        const sz = t.sizes[p];
        const page = out.addPage([sz.w, sz.h]);
        page.drawPage(tEmb[p], { x: 0, y: 0, width: sz.w, height: sz.h });
        page.drawPage(oEmb[si * n + p], { x: 0, y: 0, width: sz.w, height: sz.h });
      }
    }
    out.setTitle(roster.name + ' — ' + assignment);
    const bytes = await out.save();

    saveBatch(batch, {
      rosterId: roster.id, className: roster.name, assignment: assignment, pages: n,
      sids: students.map(s => s.sid), createdAt: new Date().toISOString()
    });

    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    a.download = safePart(roster.name) + '_' + safePart(assignment) + '_stamped.pdf';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    showToast('Stamped worksheets ready — ' + students.length + ' students × ' + n + ' page' +
      (n === 1 ? '' : 's'), 4200);
  } catch (e) {
    showToast('Could not build the PDF: ' + e.message, 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate stamped worksheets';
  }
}

/* ══════════════════════════════════════════════════════════
   2 · SPLIT

   scan.pages[i] = { thumb, qr, boundary, owner }

     qr        parsed payload found on this page, or null
     boundary  true if a student's work starts here
     owner     {sid, name, spare} for a boundary page

   Pages inherit the owner of the nearest boundary at or above them, so
   moving one boundary re-groups everything after it without touching
   any other page.
   ══════════════════════════════════════════════════════════ */
let scan = null;
let cancelRequested = false;

function resetSplit() {
  scan = null;
  cancelRequested = false;
  $('split-upload').style.display = '';
  $('split-progress').style.display = 'none';
  $('split-review').style.display = 'none';
  $('export-success').classList.remove('is-visible');
  $('class-pick-card').style.display = 'none';
  $('file-input').value = '';
}

function setProgress(frac, label) {
  $('prog-bar').style.width = Math.round(frac * 100) + '%';
  $('prog-label').textContent = label;
}

async function handleFile(file) {
  if (!file) return;
  if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
    showToast('That is not a PDF'); return;
  }
  $('split-upload').style.display = 'none';
  $('split-progress').style.display = '';
  cancelRequested = false;
  setProgress(0, 'Loading libraries…');

  try {
    const [pdfjs, jsQR] = await Promise.all([needPdfJs(), needJsQR()]);
    setProgress(0.02, 'Opening the PDF…');

    const bytes = new Uint8Array(await file.arrayBuffer());
    // pdf.js takes ownership of the buffer it is given, so the copy kept
    // for pdf-lib at export time has to be a separate one.
    // Teardown lives on the loading task in pdf.js v6 — PDFDocumentProxy
    // has no destroy() — so the task reference has to be kept.
    // wasmUrl points pdf.js at its JBIG2/OpenJPEG codec assets. pdf.js v6
    // routes CCITT G4 fax decoding — the format most photocopier "scan to
    // PDF (black & white)" modes actually produce — through the same
    // module as JBIG2, so this is needed even for a plain CCITT scan with
    // no JBIG2 content anywhere in it. Without it every page silently
    // renders blank (no thrown error, just nothing drawn) and detection
    // finds zero coversheets on an otherwise perfectly good scan.
    const task = pdfjs.getDocument({ data: bytes.slice(), wasmUrl: 'vendor/wasm/' });
    const doc = await task.promise;
    const total = doc.numPages;

    scan = { fileName: file.name, bytes: bytes, numPages: total, pages: [], batches: {}, mode: 'cover' };

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const thumbCanvas = document.createElement('canvas');
    const thumbCtx = thumbCanvas.getContext('2d');
    const stripCanvas = document.createElement('canvas');
    const stripCtx = stripCanvas.getContext('2d', { willReadFrequently: true });

    let detector = null;
    if ('BarcodeDetector' in window) {
      try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { detector = null; }
    }

    for (let i = 1; i <= total; i++) {
      if (cancelRequested) { resetSplit(); showToast('Cancelled'); return; }
      setProgress(0.02 + 0.93 * (i - 1) / total, 'Reading page ' + i + ' of ' + total + '…');

      const page = await doc.getPage(i);
      // Scale 2 puts a 2.5in QR at roughly 11px per module — plenty for
      // detection, and cheap enough to repeat a few hundred times.
      const vp = page.getViewport({ scale: 2 });
      canvas.width = vp.width; canvas.height = vp.height;
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      let found = null, stamp = null, flip = false;
      // A coversheet code (TT1) or a stamped-page code (TT2). For TT2 the
      // code's height on the page says whether the sheet went through
      // the scanner upside down.
      const take = (raw, cy, h) => {
        if (!found) { const c = parsePayload(raw); if (c) { found = c; return; } }
        if (!stamp) { const t = parseStampPayload(raw); if (t) { stamp = t; flip = cy > h / 2; } }
      };
      if (detector) {
        // Native detection handles rotation itself, so a sheet fed
        // upside down needs no extra pass here.
        try {
          const hits = await detector.detect(canvas);
          for (const h of hits) take(h.rawValue, h.boundingBox.y + h.boundingBox.height / 2, canvas.height);
        } catch (e) { /* fall through to jsQR */ }
      }
      if (!found && !stamp) {
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const res = jsQR(img.data, img.width, img.height);
        if (res) take(res.data, (res.location.topLeftCorner.y + res.location.bottomRightCorner.y) / 2, img.height);
      }
      if (!found && !stamp) {
        /* A stamped page's code is small (0.62in), so at the full-page
           scale it can sit right at the edge of readable. Look again,
           closer, at just the top strip — then the bottom one, in case
           the sheet went in upside down. */
        for (const where of ['top', 'bottom']) {
          const hit = await readStrip(page, where, stripCanvas, stripCtx, detector, jsQR);
          if (hit) { stamp = hit; flip = where === 'bottom'; break; }
        }
      }

      const tw = 148, th = Math.round(tw * canvas.height / canvas.width);
      thumbCanvas.width = tw; thumbCanvas.height = th;
      drawUpright(thumbCtx, canvas, tw, th, flip);
      const thumb = thumbCanvas.toDataURL('image/jpeg', 0.6);
      /* A page nobody could read gets a bigger preview, so the teacher
         can make out the printed name in its strip when assigning it. */
      let big = null;
      if (!found && !stamp) {
        const bw = 520, bh = Math.round(bw * canvas.height / canvas.width);
        thumbCanvas.width = bw; thumbCanvas.height = bh;
        drawUpright(thumbCtx, canvas, bw, bh, false);
        big = thumbCanvas.toDataURL('image/jpeg', 0.7);
      }

      scan.pages.push({
        thumb: thumb,
        big: big,
        qr: found,
        stamp: stamp,
        flip: !!stamp && flip,
        assign: stamp ? { sid: stamp.sid, page: stamp.page } : null,
        boundary: !!found,
        owner: found ? { sid: found.sid, name: found.name, spare: found.spare } : null
      });
      if (found) scan.batches[found.batch] = (scan.batches[found.batch] || 0) + 1;

      page.cleanup();
      await new Promise(r => setTimeout(r, 0));   // let the progress bar paint
    }

    canvas.width = canvas.height = 0;             // release the big buffer
    stripCanvas.width = stripCanvas.height = 0;
    if (scan.pages.some(p => p.stamp)) scan.mode = 'stamp';
    // Fire-and-forget: everything needed is already extracted, and there
    // is no reason to hold the review screen behind worker cleanup.
    task.destroy().catch(() => {});
    setProgress(1, 'Done');
    await showReview();
  } catch (e) {
    resetSplit();
    showToast('Could not read that PDF: ' + e.message, 6000);
  }
}

/* Renders only the top or bottom 1.4in of a page at 4x and looks for a
   stamped-page code there. */
async function readStrip(page, where, cv, cx, detector, jsQR) {
  const SC = 4, H = 1.4 * 72 * SC;
  const full = page.getViewport({ scale: SC });
  const vp = where === 'top' ? full : page.getViewport({ scale: SC, offsetY: -(full.height - H) });
  cv.width = full.width; cv.height = H;
  cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvasContext: cx, viewport: vp }).promise;
  if (detector) {
    try {
      const hits = await detector.detect(cv);
      for (const h of hits) { const t = parseStampPayload(h.rawValue); if (t) return t; }
    } catch (e) { /* fall through */ }
  }
  const img = cx.getImageData(0, 0, cv.width, cv.height);
  const res = jsQR(img.data, img.width, img.height);
  return res ? parseStampPayload(res.data) : null;
}

function drawUpright(c2d, src, w, h, flip) {
  c2d.save();
  if (flip) { c2d.translate(w, h); c2d.rotate(Math.PI); }
  c2d.drawImage(src, 0, 0, w, h);
  c2d.restore();
}

/* Groups are derived, never stored — every edit changes a page's
   boundary/owner and the whole grouping is recomputed from that. */
function groupsOf() {
  const out = [];
  let cur = null;
  scan.pages.forEach((p, i) => {
    if (p.boundary) {
      cur = { owner: p.owner, start: i, end: i, source: p.qr ? 'qr' : 'manual' };
      out.push(cur);
    } else if (cur) {
      cur.end = i;
    } else {
      if (!out.length || out[0].orphan !== true) {
        out.unshift({ orphan: true, owner: null, start: 0, end: i, source: 'none' });
      } else {
        out[0].end = i;
      }
    }
  });
  return out;
}

/* The batch tag is what catches a coversheet from another assignment
   sitting in the stack: the majority batch wins and the strays are
   flagged rather than quietly trusted. */
function majorityBatch() {
  let best = null, n = 0;
  Object.keys(scan.batches).forEach(b => { if (scan.batches[b] > n) { n = scan.batches[b]; best = b; } });
  return best;
}

/* ── review ─────────────────────────────────────────────── */
async function showReview() {
  $('split-progress').style.display = 'none';
  $('split-review').style.display = '';
  if (scan.mode === 'stamp') await prepareStampReview();
  else scan.rosterStudents = await loadRosterStudents();
  renderReview();
}

const HINT_COVER = 'Check the groups below before exporting. Click any page to move a boundary or ' +
  'reassign it. A navy border marks the page a student\'s work starts on.';
const HINT_STAMP = 'Check the groups below before exporting. Pages are sorted by the code on each one, ' +
  'whatever order they were scanned in, and upside-down pages are turned the right way up. Click any ' +
  'page to reassign it; a navy border marks a page you placed by hand.';

function renderReview() {
  $('review-hint').textContent = scan.mode === 'stamp' ? HINT_STAMP : HINT_COVER;
  if (scan.mode === 'stamp') { renderStampReview(); return; }
  const groups = groupsOf();
  const real = groups.filter(g => !g.orphan);
  const named = real.filter(g => g.owner && g.owner.name);

  $('stat-found').textContent = named.length;
  $('stat-pages').textContent = scan.numPages;

  // Expected roll-call comes from the QR itself, so it works months
  // later without needing the original class list to still exist.
  const withTotal = scan.pages.find(p => p.qr && !p.qr.spare);
  const expected = withTotal ? withTotal.qr.total : null;
  const missing = expected ? Math.max(0, expected - named.filter(g => !g.owner.spare).length) : 0;
  $('stat-missing').textContent = missing;

  const warn = [];
  const orphan = groups.find(g => g.orphan);
  if (orphan) {
    warn.push('<strong>' + (orphan.end + 1) + ' page' + (orphan.end ? 's' : '') +
      ' before the first coversheet.</strong> They are not in any student\'s file yet — ' +
      'click one to say whose work it is.');
  }
  if (missing > 0) {
    warn.push('<strong>' + missing + ' of ' + expected + ' coversheets were not found.</strong> ' +
      'Either those students did not hand in, or a QR did not scan. Check for a group with ' +
      'more pages than it should have — a missed coversheet lands that student\'s work on the end ' +
      'of the student before them.');
  }
  const mb = majorityBatch();
  const strays = real.filter(g => g.source === 'qr' && scan.pages[g.start].qr.batch !== mb);
  if (strays.length) {
    warn.push('<strong>' + strays.length + ' coversheet' + (strays.length > 1 ? 's are' : ' is') +
      ' from a different assignment.</strong> They are marked below — check they belong in this stack.');
  }
  const unnamed = real.filter(g => !g.owner || !g.owner.name);
  if (unnamed.length) {
    warn.push('<strong>' + unnamed.length + ' group' + (unnamed.length > 1 ? 's have' : ' has') +
      ' no name yet</strong> (spare coversheets). Click the group to assign a student, ' +
      'or it will be left out of the export.');
  }
  $('review-warnings').innerHTML = warn.length
    ? '<div class="notice ' + (missing > 0 || orphan ? 'notice--error' : 'notice--caution') + '">' +
      warn.map(w => '<p style="margin:0 0 6px">' + w + '</p>').join('') + '</div>'
    : '';

  $('groups').innerHTML = groups.map(g => {
    const count = g.end - g.start + 1;
    const isFlagged = g.orphan || !g.owner || !g.owner.name;
    const nameHtml = g.orphan
      ? '<span class="row__name" style="color:var(--flag)">Not assigned</span>'
      : (g.owner && g.owner.name
          ? '<span class="row__name">' + esc(g.owner.name) + '</span>'
          : '<span class="row__name" style="color:var(--flag)">Spare — needs a name</span>');
    const sid = g.owner && g.owner.sid ? '<div class="row__meta">ID ' + esc(g.owner.sid) + '</div>' : '';
    const stray = !g.orphan && g.source === 'qr' && scan.pages[g.start].qr.batch !== mb;

    const thumbs = [];
    for (let i = g.start; i <= g.end; i++) {
      const p = scan.pages[i];
      thumbs.push(
        '<div class="thumb' + (p.boundary ? ' boundary' : '') + '" data-page="' + i + '">' +
        '<img src="' + p.thumb + '" alt="Page ' + (i + 1) + '"/>' +
        (p.boundary ? '<span class="tag tag--ok thumb-flag">' + (p.qr ? 'QR' : 'SET') + '</span>' : '') +
        '<span class="thumb-num t-meta">' + (i + 1) + '</span></div>');
    }
    return '<div class="row' + (isFlagged ? ' row--flagged' : '') + '">' +
      '<div class="row__main">' + nameHtml + sid + '</div>' +
      (stray ? '<span class="tag tag--flag">other assignment</span>' : '') +
      '<span class="tag' + (g.source === 'qr' ? ' tag--ok' : g.source === 'manual' ? ' tag--accent' : ' tag--flag') + '">' +
        (g.source === 'qr' ? 'QR' : g.source === 'manual' ? 'BY HAND' : 'UNASSIGNED') + '</span>' +
      '<span class="tag">' + count + ' page' + (count === 1 ? '' : 's') + '</span>' +
      '<div class="thumbs">' + thumbs.join('') + '</div></div>';
  }).join('');

  $('groups').querySelectorAll('.thumb').forEach(el => {
    el.addEventListener('click', () => openInspector(parseInt(el.dataset.page, 10)));
  });

  updateFilenamePreview();
}

/* ── page inspector ─────────────────────────────────────── */
let inspPage = null;

/* The pick list has to include students whose coversheet never scanned —
   they are precisely the ones needing reassignment, and they appear in no
   QR. So the scan's own QRs are merged with the matching class list,
   looked up by the class name carried in the payload. The QR half alone
   works months later with no class list; the roster half covers the
   failed-coversheet case. */
async function loadRosterStudents() {
  const cls = scanClassName();
  if (!cls) return [];
  try {
    await ToolshedStore.ready();
    const list = await ToolshedStore.listRosters();
    const hit = list.find(r => r.name.toLowerCase() === cls.toLowerCase());
    if (!hit) return [];
    const full = await ToolshedStore.getRoster(hit.id);
    return full ? full.students.map(s => ({ sid: s.sid || '', name: s.name })) : [];
  } catch (e) { return []; }
}

function knownStudents() {
  const seen = {}, out = [];
  const add = s => {
    const k = (s.sid || '') + '|' + s.name;
    if (s.name && !seen[k]) { seen[k] = true; out.push({ sid: s.sid || '', name: s.name }); }
  };
  scan.pages.forEach(p => { if (p.qr) add({ sid: p.qr.sid, name: p.qr.name }); });
  (scan.rosterStudents || []).forEach(add);
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function openInspector(i) {
  inspPage = i;
  const p = scan.pages[i];
  $('insp-title').textContent = 'Page ' + (i + 1) + ' of ' + scan.numPages;
  if (scan.mode === 'stamp') {
    openStampInspector(i);
    syncInspector();
    $('insp').classList.add('is-open');
    return;
  }
  $('insp-role-field').style.display = '';
  $('insp-pno-field').style.display = 'none';
  $('insp-img').src = p.big || p.thumb;
  $('insp-role').value = p.boundary ? 'boundary' : 'continue';

  const students = knownStudents();
  $('insp-who').innerHTML =
    '<option value="">— choose a student —</option>' +
    students.map(s => '<option value="' + esc(s.sid + '|' + s.name) + '">' +
      esc(s.name) + (s.sid ? ' (ID ' + esc(s.sid) + ')' : '') + '</option>').join('');
  $('insp-who').innerHTML += '<option value="__other">Someone else…</option>';
  if (p.owner && p.owner.name) $('insp-who').value = p.owner.sid + '|' + p.owner.name;
  $('insp-other').value = '';
  $('insp-other-field').style.display = 'none';

  $('insp-detected').textContent = p.qr
    ? 'A QR was read on this page: ' + (p.qr.name || 'spare coversheet') +
      (p.qr.sid ? ' (ID ' + p.qr.sid + ')' : '') + '.'
    : 'No QR was found on this page.';

  syncInspector();
  $('insp').classList.add('is-open');
}
function syncInspector() {
  if (scan && scan.mode === 'stamp') {
    $('insp-who-field').style.display = '';
    $('insp-other-field').style.display = 'none';
    $('insp-pno-field').style.display = $('insp-who').value === '__skip' ? 'none' : '';
    return;
  }
  const isBoundary = $('insp-role').value === 'boundary';
  $('insp-who-field').style.display = isBoundary ? '' : 'none';
  $('insp-other-field').style.display =
    isBoundary && $('insp-who').value === '__other' ? '' : 'none';
}
function applyInspector() {
  if (scan.mode === 'stamp') { applyStampInspector(); return; }
  const p = scan.pages[inspPage];
  if ($('insp-role').value === 'boundary') {
    const v = $('insp-who').value;
    if (!v) { showToast('Choose whose work this is'); return; }
    if (v === '__other') {
      const typed = $('insp-other').value.trim();
      if (!typed) { showToast('Type the student\'s name'); $('insp-other').focus(); return; }
      p.boundary = true;
      p.owner = { sid: '', name: typed, spare: false };
    } else {
      const cut = v.indexOf('|');
      p.boundary = true;
      p.owner = { sid: v.slice(0, cut), name: v.slice(cut + 1), spare: false };
    }
  } else {
    if (inspPage === 0) { showToast('The first page has to start a student'); return; }
    p.boundary = false;
    p.owner = null;
  }
  $('insp').classList.remove('is-open');
  renderReview();
}

/* ── export ─────────────────────────────────────────────── */
/* Letters that are their own character rather than a base letter plus
   a mark, so NFD leaves them whole and the ASCII filter would drop them:
   Đinh would become "inh". */
const FN_LETTERS = {
  'Đ': 'D', 'đ': 'd', 'Ð': 'D', 'ð': 'd', 'Ł': 'L', 'ł': 'l',
  'Ø': 'O', 'ø': 'o', 'Ħ': 'H', 'ħ': 'h', 'ı': 'i', 'Þ': 'Th', 'þ': 'th',
  'Æ': 'AE', 'æ': 'ae', 'Œ': 'OE', 'œ': 'oe', 'ß': 'ss'
};

function safePart(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // Nguyễn → Nguyen, not Nguyn
    .replace(/[ĐđÐðŁłØøĦħıÞþÆæŒœß]/g, ch => FN_LETTERS[ch])
    .replace(/[^A-Za-z0-9]+/g, '');
}

function scanAssignment() {
  // A hand-placed boundary has no QR of its own, so the assignment name
  // comes from the rest of the batch rather than a generic placeholder.
  const p = scan.pages.find(p => p.qr && p.qr.assignment);
  return p ? p.qr.assignment : 'Work';
}

function scanClassName() {
  const p = scan.pages.find(p => p.qr && p.qr.className);
  return p ? p.qr.className : '';
}

function buildNames(groups) {
  /* Which fields land in the name, and in what order, is a per-teacher
     preference (see "filename preferences" above) — not everyone files by
     class, and some want the student's name and ID together rather than one
     or the other. De-duplicates rather than letting one file overwrite
     another. */
  const prefs = loadFnPrefs();
  const used = {};
  return groups.map(g => {
    const parts = [];
    if (prefs.className) parts.push(safePart(g.className));
    // A stamped page whose number is not on any class list has no name;
    // its number stands in so the file is still identifiable.
    if (prefs.studentName) parts.push(safePart(g.owner.name || (prefs.studentId ? '' : 'No' + g.owner.sid)));
    if (prefs.studentId)   parts.push(safePart(g.owner.sid));
    if (prefs.assignment)  parts.push(safePart(g.assignment || 'Work'));
    let base = parts.filter(Boolean).join('_');
    if (!base) base = 'student';
    let name = base, n = 2;
    while (used[name.toLowerCase()]) name = base + '-' + (n++);
    used[name.toLowerCase()] = true;
    return name + '.pdf';
  });
}

/* Shows a confirmation that stays on screen rather than a toast that
   fades in a few seconds. The "save to a folder" path has no browser-level
   download indicator at all — no download bar, no notification, nothing
   outside this app — so a transient toast is the ONLY feedback a teacher
   gets, and it is very easy to miss right after dismissing the native
   folder picker. A persistent, named confirmation is the fix. */
function showExportSuccess(text) {
  $('export-success-text').textContent = text;
  $('export-success').classList.add('is-visible');
}
function hideExportSuccess() {
  $('export-success').classList.remove('is-visible');
}

/* Everything that will become a file, in the order the files should
   appear: one entry per student, each with the scan pages that are
   theirs. Both modes land here, so export has one path. */
function exportGroups() {
  if (scan.mode === 'stamp') {
    return groupsStamped().groups.map(g => ({
      owner: g.owner, pages: g.pages.map(x => x.idx),
      className: scan.className, assignment: scan.assignment
    }));
  }
  return groupsOf().filter(g => !g.orphan && g.owner && g.owner.name).map(g => {
    const idx = [];
    for (let i = g.start; i <= g.end; i++) idx.push(i);
    const page = scan.pages[g.start];
    return {
      owner: g.owner, pages: idx,
      className: page.qr ? page.qr.className : scanClassName(),
      assignment: (page.qr && page.qr.assignment) || scanAssignment()
    };
  });
}

function exportButtons(disabled) {
  ['export-btn', 'export-zip-btn', 'export-combined-btn'].forEach(id => { $(id).disabled = disabled; });
}

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* how: 'folder' | 'zip' | 'combined' */
async function exportSplit(how) {
  const groups = exportGroups();
  if (!groups.length) { showToast('Nothing to export yet — assign at least one group'); return; }

  hideExportSuccess();
  const btn = how === 'zip' ? $('export-zip-btn') : how === 'combined' ? $('export-combined-btn') : $('export-btn');
  const label = btn.textContent;
  exportButtons(true);
  btn.textContent = 'Splitting…';

  try {
    const PDFLib = await needPdfLib();
    const src = await PDFLib.PDFDocument.load(scan.bytes);
    const names = buildNames(groups);
    const files = [];
    const combined = how === 'combined' ? await PDFLib.PDFDocument.create() : null;

    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      btn.textContent = 'Splitting ' + (gi + 1) + '/' + groups.length + '…';
      const out = combined || await PDFLib.PDFDocument.create();
      // copyPages carries the original page streams across, so a 300 DPI
      // scan is moved rather than re-encoded.
      const copied = await out.copyPages(src, g.pages);
      copied.forEach((pg, k) => {
        if (scan.pages[g.pages[k]].flip) {
          pg.setRotation(PDFLib.degrees((pg.getRotation().angle + 180) % 360));
        }
        out.addPage(pg);
      });
      if (!combined) files.push({ name: names[gi], bytes: await out.save() });
      await new Promise(r => setTimeout(r, 0));
    }

    const base = (safePart(groups[0].className) || 'split') +
      (groups[0].assignment ? '_' + safePart(groups[0].assignment) : '');

    if (combined) {
      const name = base + '_combined.pdf';
      downloadBlob(new Blob([await combined.save()], { type: 'application/pdf' }), name);
      showExportSuccess('Downloaded one PDF with ' + groups.length + ' student' +
        (groups.length === 1 ? '' : 's') + ' in class-list order, as "' + name + '".');
      return;
    }

    if (scan.mode === 'stamp') {
      files.push({ name: '_report_' + base + '.csv', bytes: new TextEncoder().encode(stampReportCsv()) });
    }
    const nPdf = groups.length;

    /* Writing into a folder the teacher picks avoids holding a whole
       second copy of the scan in memory as one Blob. Browsers without
       the picker get a zip instead. */
    if (window.showDirectoryPicker && how === 'folder') {
      let dir = null;
      try {
        dir = await window.showDirectoryPicker({ mode: 'readwrite' });
      } catch (e) {
        if (e.name === 'AbortError') { showToast('Export cancelled'); return; }
        // Anything else (permission denied, a locked/removable drive that
        // vanished, etc.) used to fall through to a silent zip download —
        // which looks identical to this bug report if the teacher didn't
        // notice a second download appear. Say what happened instead.
        showToast('Could not save to that folder (' + e.message + ') — downloading a zip instead', 5000);
      }
      if (dir) {
        for (const f of files) {
          const fh = await dir.getFileHandle(f.name, { create: true });
          const w = await fh.createWritable();
          await w.write(f.bytes);
          await w.close();
        }
        showExportSuccess('Wrote ' + nPdf + ' file' + (nPdf === 1 ? '' : 's') +
          (scan.mode === 'stamp' ? ' and a report' : '') + ' to "' + dir.name + '".');
        showToast('Wrote ' + nPdf + ' files to "' + dir.name + '"', 4200);
        return;
      }
    }

    const zip = ToolshedZip.makeZip(files);
    const zipName = base + '_split.zip';
    downloadBlob(new Blob([zip], { type: 'application/zip' }), zipName);
    showExportSuccess('Downloaded ' + nPdf + ' file' + (nPdf === 1 ? '' : 's') +
      (scan.mode === 'stamp' ? ' and a report' : '') + ' as "' + zipName + '".');
    showToast('Downloaded ' + nPdf + ' files as a zip', 4200);
  } catch (e) {
    showToast('Export failed: ' + e.message, 6000);
  } finally {
    exportButtons(false);
    btn.textContent = label;
  }
}

/* ══════════════════════════════════════════════════════════
   2b · SPLIT — stamped pages

   Here every page carries its own owner and page number, so there are
   no boundaries to find: pages are grouped by student and put in page
   order, whatever order the stack was scanned in. A page whose code did
   not read lands in an "unreadable" group for the teacher to assign.

   scan.pages[i].assign = { sid, page } | null      (from the code, or by hand)
   scan.pages[i].skip   = true  → left out of every file
   ══════════════════════════════════════════════════════════ */
async function prepareStampReview() {
  const counts = {};
  scan.pages.forEach(p => { if (p.stamp) counts[p.stamp.batch] = (counts[p.stamp.batch] || 0) + 1; });
  let best = null, n = 0;
  Object.keys(counts).forEach(b => { if (counts[b] > n) { n = counts[b]; best = b; } });
  scan.stampBatch = best;
  scan.stampPages = Math.max.apply(null, scan.pages
    .filter(p => p.stamp && p.stamp.batch === best).map(p => p.stamp.pages));

  const rec = loadBatches()[best] || null;
  scan.batchRec = rec;
  let roster = null;
  try {
    await ToolshedStore.ready();
    if (rec) roster = await ToolshedStore.getRoster(rec.rosterId);
    if (rec && !roster) {
      const list = await ToolshedStore.listRosters();
      const hit = list.find(r => r.name.toLowerCase() === rec.className.toLowerCase());
      if (hit) roster = await ToolshedStore.getRoster(hit.id);
    }
  } catch (e) { roster = null; }
  scan.stampRoster = roster;
  scan.className = rec ? rec.className : '';
  scan.assignment = rec ? rec.assignment : 'Work';

  // No record of this print run here (stamped in another browser, or the
  // class list was deleted): ask which class list the numbers belong to.
  const card = $('class-pick-card');
  if (!roster) {
    card.style.display = '';
    const sel = $('class-pick');
    try { rosters = await ToolshedStore.listRosters(); } catch (e) { /* keep old list */ }
    fillRosterSelect(sel);
    sel.onchange = async () => {
      scan.stampRoster = sel.value ? await ToolshedStore.getRoster(sel.value) : null;
      if (!scan.batchRec) scan.className = scan.stampRoster ? scan.stampRoster.name : '';
      renderReview();
    };
    const asg = $('assign-pick');
    asg.value = '';
    asg.oninput = () => { scan.assignment = asg.value.trim() || 'Work'; updateFilenamePreview(); };
  } else {
    card.style.display = 'none';
  }
}

function stampNameMap() {
  const m = {};
  if (scan.stampRoster) scan.stampRoster.students.forEach(s => { if (s.sid) m[s.sid.toLowerCase()] = s.name; });
  return m;
}
function expectedSids() {
  if (scan.batchRec) return scan.batchRec.sids.slice();
  if (scan.stampRoster) return scan.stampRoster.students.map(s => s.sid).filter(Boolean);
  return [];
}

function groupsStamped() {
  const names = stampNameMap();
  const exp = expectedSids();
  const rank = {};
  exp.forEach((s, i) => { rank[s.toLowerCase()] = i; });
  const by = {}, order = [], unassigned = [], skipped = [];
  scan.pages.forEach((p, i) => {
    if (p.skip) { skipped.push(i); return; }
    if (!p.assign) { unassigned.push(i); return; }
    const k = p.assign.sid.toLowerCase();
    if (!by[k]) { by[k] = { sid: p.assign.sid, pages: [], stray: false }; order.push(k); }
    by[k].pages.push({ idx: i, pno: p.assign.page });
    if (p.stamp && !p.manual && p.stamp.batch !== scan.stampBatch) by[k].stray = true;
  });
  const N = scan.stampPages;
  const groups = order.map(k => {
    const g = by[k];
    g.pages.sort((a, b) => a.pno - b.pno || a.idx - b.idx);
    const seen = {}, dupes = [];
    g.pages.forEach(x => { if (seen[x.pno] && dupes.indexOf(x.pno) < 0) dupes.push(x.pno); seen[x.pno] = true; });
    const missing = [];
    for (let q = 1; q <= N; q++) if (!seen[q]) missing.push(q);
    return {
      owner: { sid: g.sid, name: names[k] || '' }, pages: g.pages, missing: missing, dupes: dupes,
      stray: g.stray, known: k in rank, rank: k in rank ? rank[k] : 1e9
    };
  });
  groups.sort((a, b) => a.rank - b.rank ||
    a.owner.sid.localeCompare(b.owner.sid, undefined, { numeric: true }));
  const absent = exp.filter(s => !by[s.toLowerCase()]).map(s => ({ sid: s, name: names[s.toLowerCase()] || '' }));
  return { groups, unassigned, skipped, absent };
}

function whoLabel(o) {
  return o.name ? o.name : 'No. ' + o.sid;
}

function renderStampReview() {
  const { groups, unassigned, skipped, absent } = groupsStamped();
  const N = scan.stampPages;
  $('stat-found').textContent = groups.length;
  $('stat-pages').textContent = scan.numPages;
  $('stat-missing').textContent = absent.length;

  const warn = [];
  let severe = false;
  if (unassigned.length) {
    severe = true;
    warn.push('<strong>' + unassigned.length + ' page' + (unassigned.length > 1 ? 's' : '') +
      ' could not be read.</strong> They are in the "Unreadable" row below — click one to say whose ' +
      'page it is. The printed name in its top strip will tell you.');
  }
  if (absent.length) {
    warn.push('<strong>No pages at all from ' + absent.length + ' student' + (absent.length > 1 ? 's' : '') +
      ':</strong> ' + absent.map(a => esc(whoLabel(a))).join(', ') + '.');
  }
  const short = groups.filter(g => g.missing.length);
  if (short.length) {
    severe = true;
    warn.push('<strong>' + short.length + ' student' + (short.length > 1 ? 's are' : ' is') +
      ' missing a page.</strong> Check for a page left on a desk or an unreadable page that is theirs.');
  }
  if (groups.some(g => g.dupes.length)) {
    warn.push('<strong>Some pages appear twice</strong> (marked below) — a page scanned twice, or a ' +
      'student given two copies. Both are kept in the file.');
  }
  if (groups.some(g => g.stray)) {
    warn.push('<strong>Some pages are from a different print run</strong> (marked below) — check they ' +
      'belong to this assignment.');
  }
  if (groups.some(g => !g.known) && (scan.batchRec || scan.stampRoster)) {
    warn.push('<strong>Some numbers are not on the class list</strong> (marked below). Their files are ' +
      'named by number.');
  }
  $('review-warnings').innerHTML = warn.length
    ? '<div class="notice ' + (severe ? 'notice--error' : 'notice--caution') + '">' +
      warn.map(w => '<p style="margin:0 0 6px">' + w + '</p>').join('') + '</div>'
    : '';

  const thumb = (i, label) => {
    const p = scan.pages[i];
    return '<div class="thumb' + (p.manual ? ' boundary' : '') + '" data-page="' + i + '">' +
      '<img src="' + p.thumb + '" alt="Scan page ' + (i + 1) + '"/>' +
      (label ? '<span class="tag ' + (p.manual ? 'tag--accent' : 'tag--ok') + ' pno">' + label + '</span>' : '') +
      '<span class="thumb-num t-meta">' + (i + 1) + '</span></div>';
  };

  let html = groups.map(g => {
    const flagged = g.missing.length || g.dupes.length || g.stray || !g.known;
    const name = g.owner.name
      ? '<span class="row__name">' + esc(g.owner.name) + '</span>'
      : '<span class="row__name" style="color:var(--flag)">No. ' + esc(g.owner.sid) + '</span>';
    const tags = [];
    tags.push(g.missing.length
      ? '<span class="tag tag--flag">missing p. ' + g.missing.join(', ') + '</span>'
      : '<span class="tag tag--ok">' + N + '/' + N + ' pages</span>');
    if (g.dupes.length) tags.push('<span class="tag tag--flag">p. ' + g.dupes.join(', ') + ' twice</span>');
    if (g.stray) tags.push('<span class="tag tag--flag">other print run</span>');
    if (!g.known && (scan.batchRec || scan.stampRoster)) tags.push('<span class="tag tag--flag">not on list</span>');
    return '<div class="row' + (flagged ? ' row--flagged' : '') + '">' +
      '<div class="row__main">' + name + '<div class="row__meta">No. ' + esc(g.owner.sid) + '</div></div>' +
      tags.join('') +
      '<div class="thumbs">' + g.pages.map(x => thumb(x.idx, 'P' + x.pno)).join('') + '</div></div>';
  }).join('');

  if (unassigned.length) {
    html = '<div class="row row--flagged"><div class="row__main">' +
      '<span class="row__name" style="color:var(--flag)">Unreadable</span>' +
      '<div class="row__meta">Click a page to say whose it is</div></div>' +
      '<span class="tag tag--flag">' + unassigned.length + ' page' + (unassigned.length > 1 ? 's' : '') + '</span>' +
      '<div class="thumbs">' + unassigned.map(i => thumb(i, '')).join('') + '</div></div>' + html;
  }
  if (skipped.length) {
    html += '<div class="row"><div class="row__main"><span class="row__name">Left out</span>' +
      '<div class="row__meta">Not in any file</div></div>' +
      '<div class="thumbs">' + skipped.map(i => thumb(i, '')).join('') + '</div></div>';
  }
  $('groups').innerHTML = html;
  $('groups').querySelectorAll('.thumb').forEach(el => {
    el.addEventListener('click', () => openInspector(parseInt(el.dataset.page, 10)));
  });
  updateFilenamePreview();
}

function openStampInspector(i) {
  const p = scan.pages[i];
  $('insp-role-field').style.display = 'none';
  $('insp-img').src = p.big || p.thumb;
  const names = stampNameMap();
  const sids = expectedSids();
  scan.pages.forEach(q => { if (q.assign && sids.indexOf(q.assign.sid) < 0) sids.push(q.assign.sid); });
  $('insp-who').innerHTML = '<option value="">— choose a student —</option>' +
    sids.map(s => '<option value="' + esc(s) + '">' +
      esc(names[s.toLowerCase()] ? names[s.toLowerCase()] + ' (No. ' + s + ')' : 'No. ' + s) + '</option>').join('') +
    '<option value="__skip">Leave this page out</option>';
  $('insp-who').value = p.skip ? '__skip' : (p.assign ? p.assign.sid : '');
  const N = scan.stampPages;
  let opts = '';
  for (let q = 1; q <= N; q++) opts += '<option value="' + q + '">Page ' + q + ' of ' + N + '</option>';
  $('insp-pno').innerHTML = opts;
  $('insp-pno').value = p.assign ? String(p.assign.page) : '1';
  $('insp-detected').textContent = p.stamp
    ? 'The code on this page reads No. ' + p.stamp.sid + ', page ' + p.stamp.page + ' of ' + p.stamp.pages +
      (p.flip ? ' (it was scanned upside down and will be turned the right way up).' : '.')
    : 'No code could be read on this page.';
}

function applyStampInspector() {
  const p = scan.pages[inspPage];
  const v = $('insp-who').value;
  if (!v) { showToast('Choose whose page this is'); return; }
  if (v === '__skip') {
    p.skip = true; p.assign = null;
  } else {
    p.skip = false;
    p.assign = { sid: v, page: parseInt($('insp-pno').value, 10) || 1 };
  }
  p.manual = true;
  $('insp').classList.remove('is-open');
  renderReview();
}

/* Spreadsheet-friendly summary written beside the split files: who
   handed in, which pages are missing, which scan pages need a look.
   BOM so Excel reads Vietnamese names correctly. */
function stampReportCsv() {
  const { groups, unassigned, absent } = groupsStamped();
  const N = scan.stampPages;
  const q = v => {
    const s = String(v == null ? '' : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = [['Number', 'Name', 'Pages found', 'Pages expected', 'Missing pages', 'Notes']];
  groups.forEach(g => rows.push([g.owner.sid, g.owner.name, g.pages.length, N, g.missing.join(' '),
    [g.dupes.length ? 'page ' + g.dupes.join(' ') + ' twice' : '', g.stray ? 'other print run' : '',
     g.known ? '' : 'not on class list'].filter(Boolean).join('; ')]));
  absent.forEach(a => rows.push([a.sid, a.name, 0, N, '', 'no pages in the scan']));
  if (unassigned.length) {
    rows.push(['', '', '', '', '', 'Unreadable scan pages left out: ' + unassigned.map(i => i + 1).join(' ')]);
  }
  return '﻿' + rows.map(r => r.map(q).join(',')).join('\r\n') + '\r\n';
}

/* ══════════════════════════════════════════════════════════
   WIRING
   ══════════════════════════════════════════════════════════ */
function switchTab(which) {
  ['covers', 'stamp', 'split'].forEach(t => {
    $('tab-' + t).setAttribute('aria-selected', which === t);
    $('screen-' + t).classList.toggle('active', which === t);
  });
}

$('tab-covers').addEventListener('click', () => switchTab('covers'));
$('tab-stamp').addEventListener('click', () => switchTab('stamp'));
$('tab-split').addEventListener('click', () => switchTab('split'));
$('cov-generate').addEventListener('click', generateCovers);
$('stamp-generate').addEventListener('click', generateStamped);
$('stamp-drop').addEventListener('click', () => $('stamp-file').click());
$('stamp-file').addEventListener('change', e => handleTemplate(e.target.files[0]));
['dragenter', 'dragover'].forEach(t => $('stamp-drop').addEventListener(t, e => {
  e.preventDefault(); $('stamp-drop').classList.add('is-over');
}));
['dragleave', 'drop'].forEach(t => $('stamp-drop').addEventListener(t, e => {
  e.preventDefault(); $('stamp-drop').classList.remove('is-over');
}));
$('stamp-drop').addEventListener('drop', e => {
  if (e.dataTransfer.files && e.dataTransfer.files[0]) handleTemplate(e.dataTransfer.files[0]);
});

$('drop').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', e => handleFile(e.target.files[0]));
['dragenter', 'dragover'].forEach(t => $('drop').addEventListener(t, e => {
  e.preventDefault(); $('drop').classList.add('is-over');
}));
['dragleave', 'drop'].forEach(t => $('drop').addEventListener(t, e => {
  e.preventDefault(); $('drop').classList.remove('is-over');
}));
$('drop').addEventListener('drop', e => {
  if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
});
$('cancel-scan').addEventListener('click', () => { cancelRequested = true; });
$('start-over').addEventListener('click', resetSplit);
$('export-btn').addEventListener('click', () => exportSplit('folder'));
$('export-zip-btn').addEventListener('click', () => exportSplit('zip'));
$('export-combined-btn').addEventListener('click', () => exportSplit('combined'));
$('insp-role').addEventListener('change', syncInspector);
$('insp-who').addEventListener('change', syncInspector);
$('insp-cancel').addEventListener('click', () => $('insp').classList.remove('is-open'));
$('insp-apply').addEventListener('click', applyInspector);
$('insp').addEventListener('click', e => { if (e.target === $('insp')) $('insp').classList.remove('is-open'); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') $('insp').classList.remove('is-open');
});

if (!window.showDirectoryPicker) {
  // Without the picker there is only one export route, so don't show two.
  $('export-btn').style.display = 'none';
  $('export-zip-btn').classList.remove('btn--secondary');
  $('export-zip-btn').classList.add('btn--primary');
}

initCovers();
initFilenameSettings();
