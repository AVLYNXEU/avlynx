"""Checks the repository before a release, and says what is left to do.
Usage:  python3 build/release-check.py           all checks (commit and push first)
        python3 build/release-check.py --quick   without the browser tests
        python3 build/release-check.py --ci      for the automatic run on GitHub: no tag, branch or
                                                 uncommitted-change checks, no browser tests

Private terms: put words that must never appear in this public repository (one per line),
for example names of internal products, in a file OUTSIDE the repository:
  ~/.avlynx-private-terms   or the path in the environment variable AVLYNX_PRIVATE_TERMS
The file itself is never committed. Without it, that check is skipped with a warning."""
import hashlib, html as htmlmod, json, os, pathlib, re, shutil, subprocess, sys, tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
CI = '--ci' in sys.argv
QUICK = '--quick' in sys.argv or CI
problems, warnings = [], []
def ok(msg): print('  ok    ' + msg)
def bad(msg): problems.append(msg); print('  FAIL  ' + msg)
def warn(msg): warnings.append(msg); print('  NOTE  ' + msg)
def git(*a):
    r = subprocess.run(['git', '-C', str(ROOT)] + list(a), capture_output=True)
    return r.stdout.decode('utf-8', 'replace')

print('AVLYNX release check' + (' (GitHub run)' if CI else '') + '\n')
raw = (ROOT / 'index.html').read_bytes()
html = raw.decode('utf-8')
src = (ROOT / 'src' / 'avlynx-source.html').read_text(encoding='utf-8')
digest = hashlib.sha256(raw).hexdigest()

# 1 versions and release tag
v_app = (re.search(r"version:'([^']+)'", html) or [None, None])[1]
v_src = (re.search(r"version:'([^']+)'", src) or [None, None])[1]
v_log = (re.search(r'^## (\S+)', (ROOT / 'CHANGELOG.md').read_text(encoding='utf-8'), re.M) or [None, None])[1]
if v_app and v_app == v_src == v_log: ok('version %s in the source, the build and CHANGELOG.md' % v_app)
else: bad('versions differ: build %s, source %s, CHANGELOG %s' % (v_app, v_src, v_log))
if not CI:
    remote_tags = git('ls-remote', '--tags', 'origin')
    local_tags = git('tag', '--list')
    if not remote_tags.strip() and not local_tags.strip(): warn('could not read the release tags (offline?)')
    elif re.search(r'refs/tags/v%s(\^\{\})?$' % re.escape(str(v_app)), remote_tags, re.M) or ('v%s' % v_app) in local_tags.split():
        bad('version %s is already released (tag v%s exists): raise the version in the source and CHANGELOG.md' % (v_app, v_app))
    else: ok('version %s is not released yet' % v_app)

# 2 build, checksum, public build
tmp = pathlib.Path(tempfile.mkdtemp())
try:
    (tmp / 'build').mkdir(); (tmp / 'src').mkdir()
    for f in ('build.py', 'csp.txt', 'jspdf-inline.html'): shutil.copy(ROOT / 'build' / f, tmp / 'build' / f)
    shutil.copy(ROOT / 'src' / 'avlynx-source.html', tmp / 'src')
    subprocess.run([sys.executable, str(tmp / 'build' / 'build.py')], capture_output=True, check=True)
    if (tmp / 'index.html').read_bytes() == raw: ok('index.html is the current build of the source')
    else: bad('index.html is not the current build of src/avlynx-source.html (run: python3 build/build.py)')
except subprocess.CalledProcessError as e:
    bad('build/build.py failed: ' + e.stderr.decode()[-300:])
finally: shutil.rmtree(tmp, ignore_errors=True)
sums = (ROOT / 'SHA256SUMS.txt').read_text().split()
if sums and sums[0] == digest: ok('SHA256SUMS.txt matches index.html')
else: bad('SHA256SUMS.txt does not match index.html (run: sha256sum index.html > SHA256SUMS.txt)')
empty = [k for k, v in [('EDITION', "''"), ('COMPANY', "''"), ('BAKED_LIBRARY', 'null'), ('ACCENT', "'#0e6e7a'"), ('FEATURES', '{}')] if '/*@%s@*/%s' % (k, v) not in html]
if empty: bad('company settings not empty in index.html: ' + ', '.join(empty))
else: ok('company settings are empty (public build)')

# 3 git state
tracked = [f for f in git('ls-files', '-z').split('\0') if f]
if not tracked: bad('git lists no files: is this the repository folder, and is git installed?')
status = [l for l in git('status', '--porcelain', '-z', '--untracked-files=all').split('\0') if l]
if not CI:
    if status: bad('uncommitted changes (commit and push before the release):\n' + '\n'.join('          ' + l for l in status[:12]))
    else: ok('no uncommitted changes')
    git('fetch', '-q', 'origin', 'main')
    head, remote = git('rev-parse', 'HEAD').strip(), git('rev-parse', 'origin/main').strip()
    branch = git('rev-parse', '--abbrev-ref', 'HEAD').strip()
    if branch != 'main': bad('not on the branch main (on %s)' % branch)
    elif not remote: warn('could not read origin/main')
    elif head != remote: bad('main is not the same as on GitHub: push first (or pull)')
    else: ok('main is pushed to GitHub')

# 4 files that must never be committed
def is_library(f):
    if not f.endswith('.json') or f == 'docs/example-library.json': return False
    try: d = json.loads((ROOT / f).read_text(encoding='utf-8'))
    except Exception: return False
    return isinstance(d, dict) and 'groups' in d and 'stamp' in d
forbidden = [f for f in tracked if f.endswith('avlynx-library.json') or 'internal' in f.lower() or 'brand-library' in f.lower()
             or pathlib.Path(f).name in ('BAKED.txt', 'COMPANY.txt', 'EDITION.txt') or is_library(f)]
if forbidden: bad('files that belong outside the repository: ' + ', '.join(forbidden))
else: ok('no device libraries or internal builds in the repository')

# 5 private terms: files, PDF text and metadata, image metadata, unpushed commits and their messages
tf = pathlib.Path(os.environ.get('AVLYNX_PRIVATE_TERMS', str(pathlib.Path.home() / '.avlynx-private-terms')))
if tf.is_file():
    terms = [t.strip() for t in tf.read_text(encoding='utf-8').splitlines() if t.strip() and not t.strip().startswith('#')]
    if not terms: bad('the private term list %s is empty' % tf)
    else:
        def texts(p):
            s = p.suffix.lower()
            if s == '.pdf':
                out = ''
                for tool in (['pdftotext', str(p), '-'], ['pdfinfo', str(p)]):
                    try: out += subprocess.run(tool, capture_output=True, text=True).stdout
                    except FileNotFoundError: warn('%s is not installed: PDF files were not fully searched' % tool[0])
                return out
            b = p.read_bytes()
            if s in ('.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2'): return b.decode('latin-1')  # text chunks and metadata
            t = b.decode('utf-8', 'ignore')
            try: t += '\n' + htmlmod.unescape(t) + '\n' + re.sub(r'\\u([0-9a-fA-F]{4})', lambda m: chr(int(m.group(1), 16)), t)
            except Exception: pass
            return t
        names = set(tracked) | {l[3:] for l in status if l.startswith('??')}
        hits, n = [], 0
        for f in sorted(names):
            p = ROOT / f
            if not p.is_file(): continue
            n += 1; low = texts(p).lower()
            hits += ['%s: "%s"' % (f, t) for t in terms if t.lower() in low]
        if not CI:
            unpushed = git('log', '-p', '--format=%an %ae%n%B', 'origin/main..HEAD').lower()
            hits += ['an unpushed commit: "%s"' % t for t in terms if t.lower() in unpushed]
        if n == 0: bad('no files were searched for private terms')
        elif hits: bad('private terms found:\n' + '\n'.join('          ' + h for h in hits[:20]))
        else: ok('none of the %d private terms appears in %d files' % (len(terms), n))
    last_tag = git('describe', '--tags', '--abbrev=0').strip()
    if last_tag:
        imgs = [f for f in git('diff', '--name-only', last_tag, 'HEAD').split('\n') if re.search(r'\.(png|jpe?g|gif)$', f, re.I)]
        if imgs: warn('images changed since %s, look at them for company data: %s' % (last_tag, ', '.join(imgs)))
else:
    warn('no private term list at %s: that check was skipped' % tf)

# 6 browser tests
if QUICK: warn('browser tests skipped')
else:
    print('\n  running the browser tests (node tests/run-tests.mjs), about one minute ...')
    r = subprocess.run(['node', str(ROOT / 'tests' / 'run-tests.mjs')], cwd=str(ROOT), capture_output=True, text=True)
    last = [l for l in r.stdout.strip().split('\n') if l.strip()][-1:] or [r.stderr.strip()[-300:]]
    if r.returncode == 0: ok('browser tests: ' + last[0])
    else:
        bad('browser tests failed: ' + last[0])
        print('\n'.join('        ' + l for l in r.stdout.split('\n') if 'FAIL' in l or l.startswith('        ')))

print()
if problems:
    print('NOT READY: %d problem(s). Fix them and run the check again.' % len(problems)); sys.exit(1)
if CI:
    print('OK.'); sys.exit(0)
print('READY for release %s.' % v_app)
print('''
Next steps on GitHub:
  1. Releases > Draft a new release > tag v%s on main, title "AVLYNX %s", notes from CHANGELOG.md.
  2. Attach: index.html renamed to avlynx.html, docs/AVLYNX-User-Guide.pdf,
     and SHA256SUMS.txt containing exactly this line:
     %s  avlynx.html
  3. After publishing: download avlynx.html and SHA256SUMS.txt from the release and run
     shasum -a 256 -c SHA256SUMS.txt   (must say: avlynx.html: OK)
  4. Check the version on the public link and rebuild the internal edition.''' % (v_app, v_app, digest))
