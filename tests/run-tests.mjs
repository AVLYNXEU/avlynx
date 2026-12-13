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
async function open(url = URL, { storage } = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1400, height: 900 } });
  if (storage) await ctx.addInitScript(s => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); }, storage);
  await ctx.addInitScript(() => { try { localStorage.setItem('avlynx.checkpdf', 'off'); } catch (e) {} });
  const page = await ctx.newPage();
  page.errors = []; page.outside = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource.*404/.test(m.text())) page.errors.push('console: ' + m.text()); });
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
let GEN = 0; // number of built-in generic devices
await test('starts without errors and shows its version', async () => {
  const p = await open();
  const v = await p.textContent('#wlVersion'); assert(v.includes('Version ' + version), 'welcome shows "' + v + '"');
  await p.click('#wlNew'); await sleep(300);
  const c = await counts(p); GEN = c.Generic; assert(GEN > 50, 'generic devices: ' + GEN);
  await clean(p);
});
await test('also works opened as a local file', async () => {
  const f = path.join(TMP, 'local.html'); fs.writeFileSync(f, appHtml);
  const p = await open('file://' + f); await p.click('#wlNew'); await sleep(300); eq((await counts(p)).Generic, GEN, 'generic devices'); await clean(p);
});

let examplePage;
await test('example project has devices and cables', async () => {
  const p = await open(); await p.click('#wlExample'); await sleep(600);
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
    await examplePage.keyboard.press('Escape'); await sleep(150);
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
  const fc = p.waitForEvent('filechooser'); await p.click('#pOpen'); await (await fc).setFiles(path.join(TMP, f.name)); await sleep(700);
  const after = await p.evaluate(() => [AVLYNX.equipment(), AVLYNX.cables()]);
  eq(JSON.stringify(after), JSON.stringify(before), 'equipment and cables after reopening');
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
  const fc = p.waitForEvent('filechooser'); await p.click('#mgImport'); await (await fc).setFiles(EXAMPLE_LIB); await sleep(700);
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
  const c = await counts(p); eq(c['Example AV'], exCount, 'Example AV devices'); eq(c.Generic, GEN, 'generic devices');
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
  await p.reload(); await sleep(900);
  assert(await p.isVisible('#wlLibBtn'), 'no update offered in the welcome message');
  await p.click('#wlLibBtn'); await sleep(600);
  let c = await counts(p); eq(c['Example AV'], exCount + 1, 'Example AV after the update'); eq(c.Generic, GEN, 'generic devices after the update'); eq(c['My devices'], 1, 'own devices after the update');
  assert(await p.isVisible('#wlUndoBtn'), 'no Undo button'); await p.click('#wlUndoBtn'); await sleep(500);
  c = await counts(p); eq(c['Example AV'], exCount, 'Example AV after Undo');
  await clean(p);
});

await test('generic devices added twice by version 1.4.0 are cleaned up', async () => {
  const p = await open(); await p.click('#wlNew'); await sleep(300);
  await p.evaluate(k => { const s = JSON.parse(localStorage.getItem(k)); const g = s.lib.find(g => g.name === 'Generic'); g.cats.forEach(c => { c.devs = c.devs.concat(JSON.parse(JSON.stringify(c.devs))); }); g.cats[0].devs.push({ name: 'Own generic device', ports: [] }); localStorage.setItem(k, JSON.stringify(s)); }, KEY);
  await p.reload(); await sleep(700);
  eq((await counts(p)).Generic, GEN + 1, 'generic devices after the clean-up (built-in ones once, own one kept)');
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
  const c = await counts(p); eq(c.Generic, GEN, 'generic devices'); eq(c['Example AV'], exCount, 'built-in Example AV devices');
  await clean(p);
});
await test('company edition: --hide hides the parts, wrong options are refused', async () => {
  const out = path.join(TMP, 'avlynx-hidden.html');
  const r = spawnSync('python3', [path.join(ROOT, 'build/company-build.py'), '--input', APP, '--output', out, '--hide', 'libraryManager,example,customDevice'], { encoding: 'utf8' });
  eq(r.status, 0, 'exit code (' + r.stderr.trim() + ')');
  put('/hidden/index.html', fs.readFileSync(out));
  const p = await open(ORIGIN + '/hidden/');
  for (const id of ['#wlExample', '#mgrBtn', '#customBtn']) assert(!(await p.isVisible(id)), id + ' is still visible');
  await clean(p);
  for (const bad of [['--accent', 'blue'], ['--hide', 'nothing'], ['--edition', 'x'.repeat(61)]]) {
    const b = spawnSync('python3', [path.join(ROOT, 'build/company-build.py'), '--input', APP, '--output', path.join(TMP, 'bad.html'), ...bad], { encoding: 'utf8' });
    assert(b.status !== 0, 'accepted ' + bad.join(' ').slice(0, 30));
  }
});

if (examplePage && !examplePage.isClosed()) await examplePage.context().close().catch(() => {});
await browser.close(); server.close();
const failed = results.filter(r => !r[0]);
console.log('\n' + (results.length - failed.length) + ' of ' + results.length + ' checks passed' + (failed.length ? ', ' + failed.length + ' FAILED' : '.'));
process.exit(failed.length ? 1 : 0);
