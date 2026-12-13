"""Checks the repository before a release, and says what is left to do.
Usage:  python3 build/release-check.py            (all checks, including the browser tests)
        python3 build/release-check.py --quick    (without the browser tests)

Private terms: put words that must never appear in this public repository (one per line),
for example names of internal products, in a file OUTSIDE the repository:
  ~/.avlynx-private-terms   or the path in the environment variable AVLYNX_PRIVATE_TERMS
The file itself is never committed. Without it, that check is skipped with a warning."""
import hashlib, os, pathlib, re, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
QUICK = '--quick' in sys.argv
problems, warnings = [], []
def ok(msg): print('  ok    ' + msg)
def bad(msg): problems.append(msg); print('  FAIL  ' + msg)
def warn(msg): warnings.append(msg); print('  NOTE  ' + msg)
def git(*a): return subprocess.run(['git', '-C', str(ROOT)] + list(a), capture_output=True, text=True).stdout

print('AVLYNX release check\n')
html = (ROOT / 'index.html').read_text(encoding='utf-8')
src = (ROOT / 'src' / 'avlynx-source.html').read_text(encoding='utf-8')
digest = hashlib.sha256(html.encode('utf-8')).hexdigest()

# 1 versions
v_app = (re.search(r"version:'([^']+)'", html) or [None, None])[1]
v_src = (re.search(r"version:'([^']+)'", src) or [None, None])[1]
v_log = (re.search(r'^## (\S+)', (ROOT / 'CHANGELOG.md').read_text(encoding='utf-8'), re.M) or [None, None])[1]
if v_app and v_app == v_src == v_log: ok('version %s in the source, the build and CHANGELOG.md' % v_app)
else: bad('versions differ: build %s, source %s, CHANGELOG %s' % (v_app, v_src, v_log))
tags = git('tag', '--list', 'v' + str(v_app)).strip()
if tags: warn('tag v%s already exists: is the version number raised for this release?' % v_app)

# 2 build and checksum
sums = (ROOT / 'SHA256SUMS.txt').read_text().split()
if sums and sums[0] == digest: ok('SHA256SUMS.txt matches index.html')
else: bad('SHA256SUMS.txt does not match index.html (run: sha256sum index.html > SHA256SUMS.txt)')
for k, v in [('EDITION', "''"), ('COMPANY', "''"), ('BAKED_LIBRARY', 'null'), ('ACCENT', "'#0e6e7a'"), ('FEATURES', '{}')]:
    if '/*@%s@*/%s' % (k, v) not in html: bad('company setting %s is not empty in index.html' % k)
if not [p for p in problems if 'company setting' in p]: ok('company settings are empty (public build)')

# 3 files that must never be committed
tracked = git('ls-files').split('\n')
forbidden = [f for f in tracked if f and (
    (f.endswith('avlynx-library.json')) or 'internal' in f.lower() or 'brand-library' in f.lower()
    or pathlib.Path(f).name in ('BAKED.txt', 'COMPANY.txt', 'EDITION.txt'))]
if forbidden: bad('files that belong outside the repository: ' + ', '.join(forbidden))
else: ok('no library files or internal builds in the repository')
staged = git('status', '--porcelain', '--untracked-files=all')
if staged.strip(): warn('uncommitted changes:\n' + '\n'.join('          ' + l for l in staged.strip().split('\n')[:12]))

# 4 private terms
tf = pathlib.Path(os.environ.get('AVLYNX_PRIVATE_TERMS', str(pathlib.Path.home() / '.avlynx-private-terms')))
if tf.is_file():
    terms = [t.strip() for t in tf.read_text(encoding='utf-8').splitlines() if t.strip() and not t.startswith('#')]
    hits = []
    for f in tracked + [l[3:] for l in staged.split('\n') if l.startswith('??')]:
        p = ROOT / f
        if not f or not p.is_file() or p.suffix.lower() in ('.png', '.jpg', '.ico', '.woff2'): continue
        try:
            text = subprocess.run(['pdftotext', str(p), '-'], capture_output=True, text=True).stdout if p.suffix.lower() == '.pdf' else p.read_text(encoding='utf-8', errors='ignore')
        except FileNotFoundError:
            warn('pdftotext is not installed: PDF files were not searched'); continue
        low = text.lower()
        hits += ['%s: "%s"' % (f, t) for t in terms if t.lower() in low]
    if hits: bad('private terms found:\n' + '\n'.join('          ' + h for h in hits[:20]))
    else: ok('none of the %d private terms appears in the files' % len(terms))
else:
    warn('no private term list at %s: that check was skipped' % tf)

# 5 browser tests
if QUICK: warn('browser tests skipped (--quick)')
else:
    print('\n  running the browser tests (node tests/run-tests.mjs) ...')
    r = subprocess.run(['node', str(ROOT / 'tests' / 'run-tests.mjs')], cwd=str(ROOT), capture_output=True, text=True)
    last = [l for l in r.stdout.strip().split('\n') if l.strip()][-1:] or [r.stderr.strip()[-300:]]
    if r.returncode == 0: ok('browser tests: ' + last[0])
    else:
        bad('browser tests failed: ' + last[0])
        print('\n'.join('        ' + l for l in r.stdout.split('\n') if 'FAIL' in l or l.startswith('        ')))

print()
if problems:
    print('NOT READY: %d problem(s). Fix them and run the check again.' % len(problems)); sys.exit(1)
print('READY for release %s.' % v_app)
print('''
Next steps:
  1. Commit and push to main.
  2. GitHub: Releases > Draft a new release > tag v%s on main, title "AVLYNX %s",
     notes from CHANGELOG.md.
  3. Attach: index.html renamed to avlynx.html, docs/AVLYNX-User-Guide.pdf,
     and SHA256SUMS.txt containing this line:
     %s  avlynx.html
  4. After publishing: download avlynx.html and SHA256SUMS.txt from the release and run
     shasum -a 256 -c SHA256SUMS.txt   (must say: avlynx.html: OK)
  5. Check the version on https://avlynxeu.github.io/avlynx/ and rebuild the internal edition.''' % (v_app, v_app, digest))
