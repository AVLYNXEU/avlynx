// Automated checks for AVLYNX. Run before every release:  node tests/run-tests.mjs
// Needs Node 18+ and Playwright (npm i -D playwright && npx playwright install chromium) and Python 3.8+.
// Optional: --file <path>  tests another build instead of index.html (for example an older release).
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argFile = process.argv.indexOf('--file');
const APP = path.resolve(argFile > 0 ? process.argv[argFile + 1] : path.join(ROOT, 'index.html'));
const RELEASE_TESTS = argFile < 0; // repository consistency checks only for the checked-out build
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'avlynx-test-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const KEY = 'avplan.proto.v1';

// ---------- a tiny static server whose files the tests can change ----------
const files = new Map(); // url path -> {body, type}
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json' };
const put = (p, body) => files.set(p, { body: Buffer.isBuffer(body) ? body : Buffer.from(body), type: TYPES[path.extname(p)] || 'application/octet-stream' });
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html');
  const f = files.get(p);
  if (!f) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-cache' }); res.end(f.body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const ORIGIN = 'http://127.0.0.1:' + server.address().port;
const URL = ORIGIN + '/avlynx/';
const appHtml = fs.readFileSync(APP);
put('/avlynx/index.html', appHtml);

// ---------- test runner ----------
const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push([true, name]); console.log('  ok    ' + name + '  (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s)'); }
  catch (e) { results.push([false, name, e]); console.log('  FAIL  ' + name + '\n        ' + String(e && e.message || e).split('\n')[0]); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); };

const browser = await chromium.launch();
// every page: collects errors and any request that leaves the page's own origin
async function open(url = URL, { storage, checkPdf = false, mobile = false } = {}) {
  const ctx = await browser.newContext(mobile ? { acceptDownloads: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { acceptDownloads: true, viewport: { width: 1400, height: 900 } });
  if (storage) await ctx.addInitScript(s => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); }, storage);
  if (!checkPdf) await ctx.addInitScript(() => { try { localStorage.setItem('avlynx.checkpdf', 'off'); } catch (e) {} });
  const page = await ctx.newPage();
  page.errors = []; page.outside = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !(/Failed to load resource.*404/.test(m.text()) && /avlynx-library\.json/.test(m.location().url || ''))) page.errors.push('console: ' + m.text()); });
  page.on('request', r => { const u = r.url(); if (!/^(data|blob|about):/.test(u) && !u.startsWith(url.startsWith('file:') ? 'file:' : ORIGIN)) page.outside.push(u); });
  await page.goto(url); await page.waitForSelector('#welcome', { state: 'attached' }); await sleep(400);
  return page;
}
const clean = async page => { eq(page.errors.join(' | '), '', 'page errors'); eq(page.outside.join(' | '), '', 'requests to other servers'); await page.context().close(); };
const stored = page => page.evaluate(k => JSON.parse(localStorage.getItem(k)), KEY);
const counts = async page => Object.fromEntries((await stored(page)).lib.map(g => [g.name, g.cats.reduce((n, c) => n + c.devs.length, 0)]));
const download = async (page, clickFn) => { const d = page.waitForEvent('download'); await clickFn(); const dl = await d; const p = path.join(TMP, dl.suggestedFilename()); await dl.saveAs(p); return { name: dl.suggestedFilename(), body: fs.readFileSync(p) }; };
const menuItem = (page, label) => page.locator('#ctxMenu button, .menu button').filter({ hasText: label }).first();

console.log('AVLYNX tests: ' + path.relative(process.cwd(), APP) + '\n');

// ---------- repository consistency ----------
const html = appHtml.toString('utf8');
const version = (html.match(/version:'([^']+)'/) || [])[1];
if (RELEASE_TESTS) {
  await test('index.html is the current build of src/avlynx-source.html', async () => {
    const tmp = path.join(TMP, 'build'); fs.mkdirSync(tmp + '/build', { recursive: true }); fs.mkdirSync(tmp + '/src');
    for (const f of ['build.py', 'csp.txt', 'jspdf-inline.html']) fs.copyFileSync(path.join(ROOT, 'build', f), path.join(tmp, 'build', f));
    fs.copyFileSync(path.join(ROOT, 'src/avlynx-source.html'), path.join(tmp, 'src/avlynx-source.html'));
    execFileSync('python3', [path.join(tmp, 'build/build.py')], { stdio: 'pipe' });
    eq(sha(fs.readFileSync(path.join(tmp, 'index.html'))), sha(appHtml), 'checksum of a fresh build');
  });
  await test('SHA256SUMS.txt matches index.html', async () => {
    const line = fs.readFileSync(path.join(ROOT, 'SHA256SUMS.txt'), 'utf8').trim();
    eq(line.split(/\s+/)[0], sha(appHtml), 'checksum in SHA256SUMS.txt');
  });
  await test('CHANGELOG.md starts with the version of the build (' + version + ')', async () => {
    const top = (fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').match(/^## (\S+)/m) || [])[1];
    eq(top, version, 'newest CHANGELOG entry');
  });
}
await test('company settings are empty in the public build', async () => {
  for (const [k, v] of [['EDITION', "''"], ['COMPANY', "''"], ['BAKED_LIBRARY', 'null'], ['ACCENT', "'#0e6e7a'"]]) assert(html.includes('/*@' + k + '@*/' + v), k + ' is not empty');
  assert(html.includes('/*@FEATURES@*/{}'), 'FEATURES is not empty');
});
await test('Content Security Policy blocks other servers', async () => {
  const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
  assert(/default-src 'none'|default-src 'self'/.test(csp), 'no default-src limit');
  assert(/connect-src 'self'/.test(csp), "connect-src is not 'self'");
  assert(!/https?:\/\//.test(csp), 'CSP names an outside server');
});

// ---------- the app in a browser ----------
let GEN = 0; // number of built-in generic devices, measured in a fresh browser
async function genCount() { if (GEN) return GEN; const p = await open(); await p.click('#wlNew'); await sleep(300); GEN = (await counts(p)).Generic; await p.context().close(); return GEN; }
await test('starts without errors and shows its version', async () => {
  const p = await open();
  const v = await p.textContent('#wlVersion'); assert(v.includes('Version ' + version), 'welcome shows "' + v + '"');
  await p.click('#wlNew'); await sleep(300);
  const c = await counts(p); GEN = c.Generic; assert(GEN > 50, 'generic devices: ' + GEN);
  await clean(p);
});
await test('also works opened as a local file', async () => {
  const f = path.join(TMP, 'local.html'); fs.writeFileSync(f, appHtml);
  const p = await open('file://' + f); await p.click('#wlNew'); await sleep(300); eq((await counts(p)).Generic, await genCount(), 'generic devices'); await clean(p);
});

let examplePage;
await test('example project has devices and cables', async () => {
  const p = await open(); await p.click('#wlExample'); await sleep(250); await p.click('#exMeeting'); await sleep(600);
  const eqp = await p.evaluate(() => AVLYNX.equipment()), cab = await p.evaluate(() => AVLYNX.cables());
  assert(eqp.length >= 5, 'devices: ' + eqp.length); assert(cab.length >= 5, 'cables: ' + cab.length);
  examplePage = p;
});

const EXPORTS = [
  ['xPdf', /\.pdf$/, b => b.subarray(0, 5).toString() === '%PDF-' && b.length > 20000],
  ['xPng', /\.png$/, b => b.subarray(1, 4).toString() === 'PNG' && b.length > 10000],
  ['xSvg', /\.svg$/, b => /<svg[\s>]/.test(b.toString()) && b.length > 5000],
  ['xXlsx', /\.xlsx$/, b => b.subarray(0, 2).toString() === 'PK' && b.length > 3000],
  ['xCsvEq', /\.csv$/, b => b.toString().split('\n').length > 5],
  ['xCsvCb', /\.csv$/, b => b.toString().split('\n').length > 5],
  ['xCsvCs', /\.csv$/, b => b.toString().split('\n').length > 2],
  ['xCsvLb', /\.csv$/, b => b.toString().split('\n').length > 5],
  ['xDrawio', /\.drawio$/, b => b.toString().includes('<mxfile') && b.length > 2000],
];
for (const [id, ext, ok] of EXPORTS) {
  await test('export ' + id.slice(1) + ' gives a valid file', async () => {
    assert(examplePage, 'example did not open');
    const f = await download(examplePage, async () => { await examplePage.click('#expBtn'); await sleep(250); await examplePage.click('#' + id); });
    assert(ext.test(f.name), 'file name ' + f.name); assert(ok(f.body), 'content of ' + f.name + ' (' + f.body.length + ' bytes)');
    if (/Svg|Drawio|CsvEq/.test(id)) { const t = f.body.toString(); const names = [...new Set((await examplePage.evaluate(() => AVLYNX.equipment())).map(e => e.name))];
      const esc = n => n.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); const miss = names.filter(n => !t.includes(n) && !t.includes(esc(n))); eq(miss.join(', '), '', 'device names missing in ' + f.name); }
    if (id === 'xPdf') { const pages = (f.body.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length; const sheets = (await stored(examplePage)).sheets.length; assert(pages >= sheets, 'PDF pages ' + pages + ' for ' + sheets + ' sheet(s)'); }
    await examplePage.keyboard.press('Escape'); await sleep(150);
    eq(examplePage.errors.join(' | '), '', 'page errors during the export');
  });
}

await test('project file: save as file, open again, same content', async () => {
  const p = examplePage; assert(p, 'example did not open');
  const before = await p.evaluate(() => [AVLYNX.equipment(), AVLYNX.cables()]);
  await p.click('#fileBtn'); await sleep(250);
  const f = await download(p, () => p.click('#pFile'));
  assert(/\.json$/.test(f.name), 'file name ' + f.name);
  if (!(await p.isVisible('#pNew'))) { await p.click('#fileBtn'); await sleep(250); }
  await p.click('#pNew'); await sleep(150); if ((await p.textContent('#pNew')).includes('Discard')) await p.click('#pNew'); await sleep(400);
  eq((await p.evaluate(() => AVLYNX.equipment())).length, 0, 'devices after New project');
  if (!(await p.isVisible('#pOpen'))) { await p.click('#fileBtn'); await sleep(250); }
  const fc = p.waitForEvent('filechooser'); await p.click('#pOpen'); await (await fc).setFiles(path.join(TMP, f.name)); await p.waitForFunction(() => AVLYNX.equipment().length > 0); await sleep(200);
  const after = await p.evaluate(() => [AVLYNX.equipment(), AVLYNX.cables()]);
  eq(JSON.stringify(after), JSON.stringify(before), 'equipment and cables after reopening');
  await clean(p);
});

// ---------- drawing ----------
const ROOM = { name: 'Test room', qty: 2, devices: [{ key: 'a', lib: 'Laptop' }, { key: 'b', lib: 'Display', col: 1 }, { key: 'c', lib: 'Splitter 1×2', col: 2 }], links: [['a', 'HDMI', 'b', 'HDMI 1']] };
await test('drawing: insert devices and a cable, undo, redo', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  const r = await p.evaluate(t => AVLYNX.insertRoom(t), ROOM); eq(r.devices, 3, 'devices placed'); eq(r.missing.length, 0, 'devices not found: ' + r.missing.join(','));
  eq((await p.evaluate(() => AVLYNX.cables())).length, 1, 'cables'); eq((await p.evaluate(() => AVLYNX.rooms()))[0].qty, 2, 'room quantity');
  await p.click('#undoBtn'); await sleep(250); eq((await p.evaluate(() => AVLYNX.equipment())).length, 0, 'devices after Undo');
  await p.click('#redoBtn'); await sleep(250); eq((await p.evaluate(() => AVLYNX.equipment())).length, 3, 'devices after Redo');
  await p.keyboard.press('Control+z'); await sleep(250); eq((await p.evaluate(() => AVLYNX.equipment())).length, 0, 'devices after Ctrl+Z');
  await p.keyboard.press('Control+y'); await sleep(250); eq((await p.evaluate(() => AVLYNX.cables())).length, 1, 'cables after Ctrl+Y');
  await clean(p);
});
await test('drawing: connect two ports with the mouse, the drawing lock blocks moving', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  await p.evaluate(t => AVLYNX.insertRoom(t), { name: 'R', devices: [{ key: 'a', lib: 'Laptop' }, { key: 'c', lib: 'Splitter 1×2', col: 1 }], links: [] }); await sleep(300);
  const s0 = await stored(p); const sh = s0.sheets.find(x => x.id === s0.cur) || s0.sheets[0]; const nodes = sh.nodes || s0.nodes;
  const lap = nodes.find(n => n.name === 'Laptop'), spl = nodes.find(n => n.name === 'Splitter 1×2');
  const from = lap.ports.findIndex(x => x.name === 'HDMI'), to = spl.ports.findIndex(x => x.name === 'HDMI In');
  const a = await p.locator(`[data-port="${lap.id}:${from}"]`).boundingBox(), b = await p.locator(`[data-port="${spl.id}:${to}"]`).boundingBox();
  assert(a && b, 'ports not on screen');
  const ax = a.x + a.width - 5, ay = a.y + a.height / 2, bx = b.x + 5, by = b.y + b.height / 2; // output dots sit on the right edge, input dots on the left
  await p.mouse.move(ax, ay); await p.mouse.down();
  for (let i = 1; i <= 12; i++) await p.mouse.move(ax + (bx - ax) * i / 12, ay + (by - ay) * i / 12);
  await p.mouse.up(); await sleep(300);
  eq((await p.evaluate(() => AVLYNX.cables())).length, 1, 'cables after dragging port to port');
  await p.click('#lockDraw'); eq(await p.getAttribute('#lockDraw', 'aria-pressed'), 'true', 'lock pressed');
  const nb = await p.locator(`[data-node="${spl.id}"]`).boundingBox();
  await p.mouse.move(nb.x + nb.width / 2, nb.y + 12); await p.mouse.down(); await p.mouse.move(nb.x + nb.width / 2 + 150, nb.y + 120, { steps: 8 }); await p.mouse.up(); await sleep(300);
  const s1 = await stored(p); const n1 = ((s1.sheets.find(x => x.id === s1.cur) || s1.sheets[0]).nodes || s1.nodes).find(n => n.id === spl.id);
  eq(n1.x + ',' + n1.y, spl.x + ',' + spl.y, 'position of a locked device');
  await clean(p);
});
await test('examples: the lecture hall opens readable, with 40 devices on one A1 sheet', async () => {
  const p = await open(); await p.click('#wlExample'); await sleep(250); await p.click('#exHall'); await sleep(900);
  eq((await p.evaluate(() => AVLYNX.equipment())).length, 40, 'devices'); eq((await p.evaluate(() => AVLYNX.cables())).length, 54, 'cables');
  eq((await p.evaluate(() => AVLYNX.cableIssues())).length, 0, 'cable issues'); eq((await p.evaluate(() => AVLYNX.doc())).page, 'a1', 'page size');
  eq((await stored(p)).sheets.length, 1, 'sheets'); assert(!(await p.isVisible('#welcome')), 'welcome still open');
  const k = await p.evaluate(() => { const t = document.querySelector('#cv g[transform]').getAttribute('transform'); return +(/scale\(([\d.]+)/.exec(t) || [])[1]; });
  assert(k >= 0.3, 'opens at ' + k + ', below the zoom where connector names are shown');
  await p.click('#moreBtn'); await sleep(150); assert(await p.isVisible('#fbBtn'), 'Send feedback is missing'); await p.keyboard.press('Escape');
  await clean(p);
});
await test('control characters in names do not break the image exports', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  await p.evaluate(() => AVLYNX.insertRoom({ name: 'R\u0007', devices: [{ key: 'a', lib: 'Laptop', label: 'Lap\u0000top\u0007' }], links: [] })); await sleep(300);
  for (const id of ['xSvg', 'xPng', 'xDrawio']) {
    const f = await download(p, async () => { await p.click('#expBtn'); await sleep(200); await p.click('#' + id); });
    if (id !== 'xPng') { const t = f.body.toString(); assert(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(t), id + ' contains control characters'); }
    else assert(f.body.subarray(1, 4).toString() === 'PNG', 'PNG not written');
    await p.keyboard.press('Escape'); await sleep(100);
  }
  await clean(p);
});
await test('a project with more than 50 sheets keeps all sheets', async () => {
  const sheets = Array.from({ length: 60 }, (_, i) => ({ id: 's' + i, name: 'Sheet ' + (i + 1), nodes: [], edges: [], zones: [], texts: [] }));
  const f = path.join(TMP, 'many-sheets.json'); fs.writeFileSync(f, JSON.stringify({ app: 'AVLYNX', type: 'project', version: 2, cur: 0, doc: {}, sheets }));
  const p = await open(); await p.click('#wlNew'); await sleep(300); await p.click('#fileBtn'); await sleep(250);
  const fc = p.waitForEvent('filechooser'); await p.click('#pOpen'); await (await fc).setFiles(f); await sleep(800);
  eq((await stored(p)).sheets.length, 60, 'sheets after opening'); await p.reload(); await sleep(600); eq((await stored(p)).sheets.length, 60, 'sheets after a reload');
  await clean(p);
});
await test('find: a device on another sheet is found', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  await p.locator('#sheetBar button', { hasText: '+ Sheet' }).click(); await sleep(300);
  await p.evaluate(t => AVLYNX.insertRoom(t), { name: 'Far room', devices: [{ key: 'x', lib: 'Projector', label: 'Unique projector 77' }], links: [] }); await sleep(200);
  await p.locator('#sheetBar .tab').first().click(); await sleep(300);
  await p.click('#findBtn'); await p.fill('#findIn', 'Unique projector 77'); await p.keyboard.press('Enter'); await sleep(400);
  assert(/1\s*(of|\/)\s*1/.test(await p.textContent('#findCount')), 'find count: ' + await p.textContent('#findCount'));
  await clean(p);
});
await test('PDF export checks the drawing first, then exports anyway', async () => {
  const p = await open(URL, { checkPdf: true }); await p.click('#wlNew'); await sleep(300);
  await p.evaluate(t => AVLYNX.insertRoom(t), { name: 'R', devices: [{ key: 'a', lib: 'Laptop' }, { key: 'b', lib: 'Display', col: 1 }], links: [] }); await sleep(200);
  await p.click('#expBtn'); await sleep(250); await p.click('#xPdf');
  await p.locator('#chk').waitFor({ state: 'visible', timeout: 5000 });
  assert((await p.locator('#chkList > *').count()) > 0, 'the check lists no findings for unconnected devices');
  const f = await download(p, () => p.click('#chkPdf')); assert(f.body.subarray(0, 5).toString() === '%PDF-', 'no PDF after "Export PDF anyway"');
  await clean(p);
});

// ---------- project files ----------
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
await test('project file with everything: title block, logo, rooms, two sheets, extension data', async () => {
  const p = await open(); await p.click('#wlExample'); await sleep(250); await p.click('#exMeeting'); await sleep(500);
  await p.evaluate(t => AVLYNX.insertRoom(t), ROOM); await p.evaluate(() => AVLYNX.setExt('test', { a: 1, b: [2, 3] }));
  await p.locator('#sheetBar button', { hasText: '+ Sheet' }).click(); await sleep(300);
  await p.evaluate(t => AVLYNX.insertRoom(t), { name: 'Second room', devices: [{ key: 'x', lib: 'Projector' }], links: [] });
  if (await p.isVisible('#moreBtn')) { await p.click('#moreBtn'); await sleep(200); } await p.click('#mProj'); await sleep(300);
  for (const [id, v] of [['#pjProject', 'Test project'], ['#pjSite', 'Room 1'], ['#pjNumber', 'D-001'], ['#pjRev', 'B'], ['#pjBy', 'Tester'], ['#pjCompany', 'Test Ltd']]) await p.fill(id, v);
  const lg = path.join(TMP, 'logo.png'); fs.writeFileSync(lg, PNG); const fc0 = p.waitForEvent('filechooser'); await p.click('#pjLogo'); await (await fc0).setFiles(lg); await sleep(400);
  await p.click('#pjSave'); await sleep(300);
  const before = await stored(p); assert(before.doc.logo, 'logo not stored'); eq(before.sheets.length, 2, 'sheets');
  const pick = s => JSON.stringify({ doc: s.doc, sheets: s.sheets });
  await p.click('#fileBtn'); await sleep(250); const f = await download(p, () => p.click('#pFile'));
  await p.click('#pNew'); await sleep(150); if ((await p.textContent('#pNew')).includes('Discard')) await p.click('#pNew'); await sleep(300);
  const fc = p.waitForEvent('filechooser'); await p.click('#pOpen'); await (await fc).setFiles(path.join(TMP, f.name)); await p.waitForFunction(() => AVLYNX.equipment().length > 0); await sleep(300);
  const after = await stored(p);
  eq(pick(after).length, pick(before).length, 'size of the reopened project'); eq(pick(after), pick(before), 'reopened project');
  // save in this browser and open it again from the list
  if (!(await p.isVisible('#pjName'))) { await p.click('#fileBtn'); await sleep(250); }
  await p.fill('#pjName', 'Round trip'); await p.click('#pSave'); await sleep(300);
  await p.click('#pNew'); await sleep(150); if ((await p.textContent('#pNew')).includes('Discard')) await p.click('#pNew'); await sleep(300);
  const openBtn = p.locator('#pList .mrow', { hasText: 'Round trip' }).locator('button', { hasText: 'Open' }).first();
  await openBtn.click(); await sleep(150); if (await openBtn.isVisible() && (await openBtn.textContent()).includes('Discard')) await openBtn.click();
  await p.waitForFunction(() => AVLYNX.equipment().length > 0, null, { timeout: 5000 }); await sleep(300);
  eq(JSON.stringify((await stored(p)).sheets), JSON.stringify(after.sheets), 'project opened from the browser list');
  await clean(p);
});

// ---------- update from the previous release ----------
{
  const tags = spawnSync('git', ['-C', ROOT, 'tag', '--list', 'v*', '--sort=-v:refname'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const prev = tags.find(t => t !== 'v' + version);
  if (!prev || !RELEASE_TESTS) console.log('  skip  update from the previous release (no git tags here)');
  else await test('update from ' + prev + ': drawings, projects and libraries are kept', async () => {
    const old = execFileSync('git', ['-C', ROOT, 'show', prev + ':index.html']);
    put('/up/index.html', old); files.delete('/up/avlynx-library.json');
    const p = await open(ORIGIN + '/up/'); await p.click('#wlExample'); await sleep(500); // the previous release opens its example directly
    await p.evaluate(t => AVLYNX.insertRoom(t), ROOM); await sleep(200);
    await p.click('#fileBtn'); await sleep(250); await p.fill('#pjName', 'Kept project'); await p.click('#pSave'); await sleep(300); await p.click('#pClose'); await sleep(200);
    const snap = () => p.evaluate(() => JSON.stringify([AVLYNX.equipment(), AVLYNX.cables(), AVLYNX.rooms(), AVLYNX.doc()]));
    const before = await snap(); const projects = await p.evaluate(() => Object.keys(localStorage).sort().join(','));
    const libBefore = await counts(p);
    put('/up/index.html', appHtml); await p.reload(); await sleep(800);
    if (await p.isVisible('#wlContinue')) { await p.click('#wlContinue'); await sleep(400); }
    eq(await snap(), before, 'drawing after the update'); eq(await p.evaluate(() => Object.keys(localStorage).sort().join(',')), projects, 'stored keys after the update');
    eq(JSON.stringify(await counts(p)), JSON.stringify(libBefore), 'library after the update');
    await p.click('#fileBtn'); await sleep(250); assert(await p.locator('#pList', { hasText: 'Kept project' }).count(), 'saved project missing from the list');
    await clean(p);
  });
}

// ---------- phone ----------
await test('phone: starts, example opens, a device can be selected by tapping', async () => {
  const p = await open(URL, { mobile: true }); await p.tap('#wlExample'); await sleep(250); await p.tap('#exMeeting'); await sleep(600);
  assert(await p.isVisible('#moreBtn'), 'menu button not visible on a phone');
  const n = p.locator('[data-node]').first(); const bb = await n.boundingBox(); assert(bb, 'no device on screen');
  await p.touchscreen.tap(bb.x + bb.width / 2, bb.y + 14); await sleep(400);
  assert(await p.isVisible('#selbar'), 'selection bar not shown after tapping a device');
  await clean(p);
});

// ---------- device library ----------
const EXAMPLE_LIB = path.join(ROOT, 'docs/example-library.json');
const exLib = JSON.parse(fs.readFileSync(EXAMPLE_LIB, 'utf8'));
const exCount = exLib.groups.reduce((n, g) => n + g.cats.reduce((m, c) => m + c.devs.length, 0), 0);
let exported; // a library exported from the app: Generic plus Example AV, as an administrator would publish it
await test('library: import a file, export as JSON', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  await p.click('#mgrBtn'); await sleep(300); await p.click('#lockBtn'); await sleep(200);
  const fc = p.waitForEvent('filechooser'); await p.click('#mgImport'); await (await fc).setFiles(EXAMPLE_LIB); await p.waitForFunction(k => JSON.parse(localStorage.getItem(k)).lib.some(g => g.name === 'Example AV'), KEY); await sleep(200);
  eq((await counts(p))['Example AV'], exCount, 'Example AV devices after import');
  const f = await download(p, async () => { await p.click('#mgExport'); await sleep(250); await menuItem(p, 'Export as JSON').click(); });
  assert(/^AVLYNX-library_.*\.json$/.test(f.name), 'file name ' + f.name);
  exported = JSON.parse(f.body); assert(exported.stamp > 0, 'stamp');
  eq(exported.groups.find(g => g.name === 'Example AV')?.cats.reduce((n, c) => n + c.devs.length, 0), exCount, 'Example AV devices in the export');
  await clean(p);
});

await test('company library on the server: first start gets it, generic devices once', async () => {
  assert(exported, 'no exported library'); put('/avlynx/avlynx-library.json', JSON.stringify(exported));
  const p = await open(); await p.click('#wlNew'); await sleep(400);
  const c = await counts(p); eq(c['Example AV'], exCount, 'Example AV devices'); eq(c.Generic, await genCount(), 'generic devices');
  await clean(p);
});

await test('company library update: offered, adds devices, keeps own devices, Undo works', async () => {
  assert(exported, 'no exported library'); put('/avlynx/avlynx-library.json', JSON.stringify(exported));
  const p = await open(); await p.click('#wlNew'); await sleep(400);
  // the user adds a device of their own
  await p.evaluate(k => { const s = JSON.parse(localStorage.getItem(k)); s.lib.push({ name: 'My devices', cats: [{ name: 'Misc', devs: [{ name: 'My box', model: 'MY-1', ports: [] }] }] }); localStorage.setItem(k, JSON.stringify(s)); }, KEY);
  // the administrator publishes a newer library with one more device
  const next = JSON.parse(JSON.stringify(exported)); next.stamp = exported.stamp + 60000;
  next.groups.find(g => g.name === 'Example AV').cats[0].devs.push({ name: 'Test switcher 2x1', mfr: 'Example AV', model: 'EX-TEST21', ports: [{ name: 'HDMI In 1', dir: 'in', type: 'hdmi' }, { name: 'HDMI In 2', dir: 'in', type: 'hdmi' }, { name: 'HDMI Out', dir: 'out', type: 'hdmi' }] });
  put('/avlynx/avlynx-library.json', JSON.stringify(next));
  await p.reload();
  await p.locator('#wlLibBtn').waitFor({ state: 'visible', timeout: 8000 }).catch(() => { throw new Error('no update offered in the welcome message'); });
  await p.click('#wlLibBtn'); await sleep(600);
  let c = await counts(p); eq(c['Example AV'], exCount + 1, 'Example AV after the update'); eq(c.Generic, await genCount(), 'generic devices after the update'); eq(c['My devices'], 1, 'own devices after the update');
  assert(await p.isVisible('#wlUndoBtn'), 'no Undo button'); await p.click('#wlUndoBtn'); await sleep(500);
  c = await counts(p); eq(c['Example AV'], exCount, 'Example AV after Undo');
  await clean(p);
});

await test('generic devices added twice by version 1.4.0 are cleaned up', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  await p.evaluate(k => { const s = JSON.parse(localStorage.getItem(k)); const g = s.lib.find(g => g.name === 'Generic'); g.cats.forEach(c => { c.devs = c.devs.concat(JSON.parse(JSON.stringify(c.devs))); }); g.cats[0].devs.push({ name: 'Own generic device', ports: [] }); localStorage.setItem(k, JSON.stringify(s)); }, KEY);
  await p.reload(); await sleep(700);
  eq((await counts(p)).Generic, (await genCount()) + 1, 'generic devices after the clean-up (built-in ones once, own one kept)');
  await clean(p);
});

// ---------- company edition ----------
await test('company edition: build, edition name, company, colour, built-in library', async () => {
  assert(exported, 'no exported library');
  const lib = path.join(TMP, 'avlynx-library.json'); fs.writeFileSync(lib, JSON.stringify(exported));
  const out = path.join(TMP, 'avlynx-company.html');
  const r = spawnSync('python3', [path.join(ROOT, 'build/company-build.py'), '--input', APP, '--output', out, '--edition', 'Test edition', '--company', 'Test Ltd', '--accent', '#2b4c9a', '--library', lib], { encoding: 'utf8' });
  eq(r.status, 0, 'company-build.py exit code (' + r.stderr.trim() + ')');
  eq(r.stdout.split(/\s+/)[1], sha(fs.readFileSync(out)), 'printed checksum');
  put('/edition/index.html', fs.readFileSync(out));
  const p = await open(ORIGIN + '/edition/');
  assert((await p.textContent('#wlVersion')).includes('Test edition'), 'edition name in the welcome message');
  await p.click('#wlNew'); await sleep(400);
  const s = await stored(p); eq(s.doc.company, 'Test Ltd', 'company in a new project'); eq(s.doc.accent, '#2b4c9a', 'accent colour');
  const c = await counts(p); eq(c.Generic, await genCount(), 'generic devices'); eq(c['Example AV'], exCount, 'built-in Example AV devices');
  await clean(p);
});
await test('company edition: --hide hides the parts, wrong options are refused', async () => {
  const out = path.join(TMP, 'avlynx-hidden.html');
  const r = spawnSync('python3', [path.join(ROOT, 'build/company-build.py'), '--input', APP, '--output', out, '--hide', 'libraryManager,example,customDevice'], { encoding: 'utf8' });
  eq(r.status, 0, 'exit code (' + r.stderr.trim() + ')');
  put('/hidden/index.html', fs.readFileSync(out));
  const p = await open(ORIGIN + '/hidden/');
  for (const id of ['#wlExample', '#mgrBtn', '#customBtn', '#fbBtn']) assert(!(await p.isVisible(id)), id + ' is still visible');
  for (const id of ['#wlNew', '#wlOpen']) assert(await p.isVisible(id), id + ' was hidden too');
  await p.click('#wlNew'); await sleep(300); for (const id of ['#zoneBtn', '#fileBtn', '#expBtn']) assert(await p.isVisible(id), id + ' was hidden too');
  await clean(p);
  for (const bad of [['--accent', 'blue'], ['--hide', 'nothing'], ['--edition', 'x'.repeat(61)]]) {
    const b = spawnSync('python3', [path.join(ROOT, 'build/company-build.py'), '--input', APP, '--output', path.join(TMP, 'bad.html'), ...bad], { encoding: 'utf8' });
    assert(b.status !== 0, 'accepted ' + bad.join(' ').slice(0, 30)); assert(/company-build:/.test(b.stderr) && !/Traceback/.test(b.stderr), 'no clear message for ' + bad.join(' ').slice(0, 30) + ': ' + b.stderr.trim().slice(0, 120));
  }
});

if (examplePage && !examplePage.isClosed()) await examplePage.context().close().catch(() => {});
await browser.close(); server.close(); fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter(r => !r[0]);
console.log('\n' + (results.length - failed.length) + ' of ' + results.length + ' checks passed' + (failed.length ? ', ' + failed.length + ' FAILED' : '.'));
process.exit(failed.length ? 1 : 0);
