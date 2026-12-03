#!/usr/bin/env node
// Tests for .github/workflows/promote-to-prod.yml (Push to Prod), added 2026-11-04 after a
// day on which promotion "was impossible":
//   1. the wait for prod CI gave up after 10 minutes while both `test` checks were still queued
//      (17:56 EET), leaving prod PR #302 open;
//   2. the app's Retry re-ran that failed run at 23:17, and a re-run checks out the commit the
//      run STARTED on, so it promoted staging v1.345 over the v1.347 promoted at 22:57.
//
// The workflow's own shell is cut out of the YAML and RUN against a fake `gh` and a no-op
// `sleep`, so these check what the steps do, not how they are spelled.
//
// STAGING-ONLY: the workflow is staging's; prod keeps no copy of it. On a prod checkout this
// file skips itself (same rule as _isProdCheckout in test_frontend.js).
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');

const root = path.resolve(__dirname, '..');
let fails = 0, passes = 0;
function check(name, ok, detail) {
  if (ok) { passes++; console.log('  ✓ ' + name); }
  else { fails++; console.log('  ✗ ' + name + (detail ? '\n      ' + detail : '')); }
}

function repoName() {
  let r = process.env.GITHUB_REPOSITORY || '';
  if (!r) {
    try {
      const cfg = fs.readFileSync(path.join(root, '.git/config'), 'utf8');
      const m = cfg.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/);
      if (m) r = m[1].replace(/\.git$/, '');
    } catch (e) { /* not a git checkout: run the tests */ }
  }
  return r;
}
const repo = repoName();
if (repo && !/-(staging|stage)$/.test(repo)) {
  console.log('– skipped on ' + repo + ' (staging-only workflow)');
  process.exit(0);
}

const wfPath = path.join(root, '.github/workflows/promote-to-prod.yml');
const y = fs.readFileSync(wfPath, 'utf8');

// The `run: |` block of a named step, de-indented.
function stepRun(name) {
  const lines = y.split('\n');
  const at = lines.findIndex(l => l.trim() === '- name: ' + name);
  if (at < 0) throw new Error('no step ' + name);
  let r = at + 1;
  while (r < lines.length && !/^\s+run: \|\s*$/.test(lines[r])) r++;
  const out = [];
  for (let i = r + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s{6}- name: /.test(l)) break;
    out.push(l.startsWith('          ') ? l.slice(10) : l.trim() === '' ? '' : l);
  }
  return out.join('\n');
}

// A sandbox with a fake gh and an instant sleep.
//   GH_PENDING_POLLS  check-run reads that report the `test` checks still running
//   GH_PR_LIST        numbers `gh pr list` prints
//   GH_CLOSE_FAIL     a PR number whose close fails
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-wf-'));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
LOG="${dir}/gh.log"; echo "$*" >> "$LOG"
case "$1 $2" in
  "api repos/"*)
    case "$2" in
      */pulls/*) if [ -f "${dir}/merged" ]; then echo '{"merged":true,"state":"closed","sha":"abc"}'; else echo '{"merged":false,"state":"open","sha":"abc"}'; fi ;;
      */check-runs)
        n=$(cat "${dir}/polls" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/polls"
        if [ "$n" -le "\${GH_PENDING_POLLS:-0}" ]; then
          echo '{"check_runs":[{"name":"test","status":"queued","conclusion":null},{"name":"test","status":"in_progress","conclusion":null}]}'
        else
          echo '{"check_runs":[{"name":"test","status":"completed","conclusion":"success"},{"name":"test","status":"completed","conclusion":"success"}]}'
        fi ;;
    esac ;;
  "pr merge")
    m=$(cat "${dir}/merges" 2>/dev/null || echo 0); m=$((m+1)); echo $m > "${dir}/merges"
    if [ "$m" -le "\${GH_MERGE_BEHIND:-0}" ]; then
      echo "X Pull request ViritasOrg/x#7 is not mergeable: the head branch is not up to date with the base branch." >&2; exit 1
    fi
    if [ -n "\${GH_MERGE_REFUSE:-}" ]; then echo "\${GH_MERGE_REFUSE}" >&2; exit 1; fi
    touch "${dir}/merged" ;;
  "api -X")
    echo "$4" >> "${dir}/updates"
    [ -n "\${GH_UPDATE_FAIL:-}" ] && { echo "gh: merge conflict between base and head (HTTP 422)" >&2; exit 1; }
    echo '{"message":"Updating pull request branch."}' ;;
  "pr list") for n in \${GH_PR_LIST}; do echo $n; done ;;
  "pr close") [ "$3" = "\${GH_CLOSE_FAIL:-none}" ] && exit 1; echo "$3" >> "${dir}/closed" ;;
esac
exit 0
`, { mode: 0o755 });
  return { dir, bin };
}

function run(script, env) {
  const sb = sandbox();
  const r = cp.spawnSync('bash', ['-e', '-c', script], {
    env: Object.assign({}, process.env, { PATH: sb.bin + ':' + process.env.PATH, GH_TOKEN: 'x', PR_NUMBER: '7' }, env),
    encoding: 'utf8', timeout: 60000,
  });
  const read = f => { try { return fs.readFileSync(path.join(sb.dir, f), 'utf8'); } catch (e) { return ''; } };
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), merged: fs.existsSync(path.join(sb.dir, 'merged')),
           updates: read('updates').trim().split('\n').filter(Boolean),
           closed: read('closed').trim().split('\n').filter(Boolean), polls: +read('polls') || 0 };
}

console.log('\n── Push to Prod: a re-run promotes staging as it is now ─────────');
{
  const co = y.slice(y.indexOf('- name: Checkout staging'), y.indexOf('- name: Checkout prod'));
  check('the staging checkout is pinned to main, not to the run\'s own commit', /\n\s+ref: main\n/.test(co), co);
  const code = y.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  check('  …and nothing is named after GITHUB_SHA, which a re-run keeps', !/\$\{?GITHUB_SHA/.test(code));
  // Run the sync step's SHA lines against a real two-commit repo: HEAD is what is promoted.
  const sync = stepRun('Sync files into prod branch');
  const lines = sync.split('\n').filter(l => /STAGING_SHA=|BRANCH="promote/.test(l));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-sha-'));
  fs.mkdirSync(path.join(tmp, 'staging')); fs.mkdirSync(path.join(tmp, 'prod'));
  const g = 'git -c user.email=t@t -c user.name=t';
  cp.execSync(`git init -q && ${g} commit -q --allow-empty -m one && ${g} commit -q --allow-empty -m two`, { cwd: path.join(tmp, 'staging') });
  const head = cp.execSync('git rev-parse HEAD', { cwd: path.join(tmp, 'staging') }).toString().trim();
  const envf = path.join(tmp, 'env');
  const r = cp.spawnSync('bash', ['-e', '-c', lines.join('\n') + '\necho "B=$BRANCH"'], {
    cwd: path.join(tmp, 'prod'), env: Object.assign({}, process.env, { GITHUB_ENV: envf, GITHUB_SHA: 'f'.repeat(40) }), encoding: 'utf8' });
  check('the promoted SHA is staging\'s HEAD, even when GITHUB_SHA says otherwise',
    (fs.existsSync(envf) ? fs.readFileSync(envf, 'utf8') : '').includes('STAGING_SHA=' + head) && r.stdout.includes('-' + head.slice(0, 7)), r.stdout + r.stderr);
}

console.log('\n── Push to Prod: the wait for prod CI ───────────────────────────');
{
  const wait = stepRun('Wait for CI and merge prod PR');
  let r = run(wait, { GH_PENDING_POLLS: '100' });
  check('CI still running after 100 polls (16+ minutes) is waited for, then merged',
    r.code === 0 && r.merged, 'exit ' + r.code + '\n' + r.out.slice(-400));
  r = run(wait, { GH_PENDING_POLLS: '2' });
  check('  …a quick CI merges at once', r.code === 0 && r.merged && r.polls === 3);
  r = run(wait, { GH_PENDING_POLLS: '100000' });
  check('CI that never finishes times out after 30 minutes, without merging',
    r.code !== 0 && !r.merged && /did not merge within 30 minutes/.test(r.out) && r.polls === 180, 'polls ' + r.polls);
  check('  …the merge itself is never retried', !/gh_retry[^\n]*pr merge/.test(wait));
}

console.log('\n── Push to Prod: prod main moves while CI runs (2026-11-09) ─────');
{
  const wait = stepRun('Wait for CI and merge prod PR');
  let r = run(wait, { GH_MERGE_BEHIND: '1' });
  check('a PR left behind by a merge on prod main is updated from main, then merged',
    r.code === 0 && r.merged && JSON.stringify(r.updates) === '["repos/ViritasOrg/' + (/peptidetracker"/.test(wait) ? 'peptidetracker' : 'workout') + '/pulls/7/update-branch"]',
    'exit ' + r.code + ' updates ' + JSON.stringify(r.updates) + '\n' + r.out.slice(-400));
  check('  …and CI is waited for again before that merge', r.polls >= 2, 'polls ' + r.polls);
  r = run(wait, { GH_MERGE_BEHIND: '100' });
  check('  …at most 3 updates, then it fails with GitHub\'s reason',
    r.code !== 0 && !r.merged && r.updates.length === 3 && /::error::GitHub refused to merge PR #7: X Pull request .* not up to date/.test(r.out),
    'updates ' + r.updates.length + '\n' + r.out.slice(-400));
  r = run(wait, { GH_MERGE_BEHIND: '1', GH_UPDATE_FAIL: '1' });
  check('  …an update that fails (a conflict) stops the promotion with that reason',
    r.code !== 0 && !r.merged && /::error::Prod main moved while CI ran and PR #7 could not be updated from it: gh: merge conflict/.test(r.out), r.out.slice(-400));
  r = run(wait, { GH_MERGE_REFUSE: 'X Pull request is not mergeable: review required' });
  check('any other refusal is not retried, and its reason is the error line',
    r.code !== 0 && !r.merged && r.updates.length === 0 && /::error::GitHub refused to merge PR #7: X Pull request is not mergeable: review required/.test(r.out), r.out.slice(-400));
}

console.log('\n── Push to Prod: promote PRs a failed run left open ─────────────');
{
  const a = y.indexOf('# >>> close superseded'), b = y.indexOf('# <<< close superseded');
  check('the open step closes superseded promote PRs', a > 0 && b > a);
  const block = y.slice(a, b).split('\n').map(l => l.replace(/^ {10}/, '')).join('\n');
  let r = run(block, { GH_PR_LIST: '3 7 9' });
  check('older promote PRs are closed, the new one is kept',
    r.code === 0 && JSON.stringify(r.closed) === '["3","9"]', JSON.stringify(r.closed) + ' ' + r.out);
  r = run(block, { GH_PR_LIST: '3 9', GH_CLOSE_FAIL: '3' });
  check('  …a close that fails never stops the promotion', r.code === 0 && JSON.stringify(r.closed) === '["9"]');
  check('  …only promote/staging-* branches are touched', /startswith\("promote\/staging-"\)/.test(block));
}

// What ViritasOrg/peptidetracker keeps of its own (the sync step's own comment: version-bump.yml,
// promote-to-prod.yml, version.json, CLAUDE.md are prod-owned). Its ci.yml is copied from staging,
// so PROD_CI is read from the promoted tree's own ci.yml below.
const PROD_REPO = 'ViritasOrg/peptidetracker';
const PROD_OWNS = { 'version.json': '{"version":"1.900"}\n', 'CLAUDE.md': '# prod\n',
  '.github/workflows/version-bump.yml': 'name: Version Bump\n', '.github/workflows/promote-to-prod.yml': 'name: Promote\n',
  '.github/workflows/ci.yml': 'name: CI\n', 'tests/test_frontend.js': '// old\n' };
const PROD_CI = (fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8').match(/run: (node [^\n]+)/g) || []).map(l => l.slice(5).trim());
check('prod CI commands found in ci.yml', PROD_CI.length > 0 && PROD_CI.some(c => /test_frontend\.js/.test(c)), JSON.stringify(PROD_CI));
// ── Push to Prod ships a test suite that passes on prod ─────────────────────────
// Henrik, 2026-11-11: "promotion to prod fails … add claude.md rule for all repos to make sure
// you dont repeat this again (it has happened multiple times). Also write tests to make sure
// this cannot be repeated!" On 2026-11-10 the promoted tests/test_frontend.js read
// .github/workflows/promote-to-prod.yml, which prod does not have, crashed with ENOENT and failed
// the promotion (workout prod PR #334). Earlier: inj-writer.js (2026-08-20), inject-sites.jpg
// (2026-10-03), retired images (2026-10-22). Every one was a file the promoted tests or page
// needed that the prod tree did not hold.
//
// So this RUNS the real "Sync files into prod branch" step against a fake prod repo holding only
// the files prod keeps of its own, stops it before the commit, and from prod's CI commands in the
// tree it produced, then checks statically that every file the promoted tests read is in that tree
// (seconds, no GitHub; running the whole suite a second time took minutes, Henrik: "we cant have a
// added 5-8min step").
console.log('\n── Push to Prod: the promoted tests read only what prod has ─────────────');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-sim-'));
  const sh = (cmd, cwd) => cp.execSync(cmd, { cwd, stdio: 'pipe', encoding: 'utf8' });
  const gitInit = (dir) => { sh('git init -q -b main . && git config user.email t@t && git config user.name t && git add -A && git commit -q -m init --allow-empty', dir); };
  // staging: this checkout's tracked and untracked (not ignored) files, as a git repo
  const stg = path.join(tmp, 'staging'); fs.mkdirSync(stg);
  sh('git ls-files -co --exclude-standard', root).split('\n').filter(Boolean).forEach(f => {
    const src = path.join(root, f); if (!fs.existsSync(src)) return;
    fs.mkdirSync(path.dirname(path.join(stg, f)), { recursive: true }); fs.copyFileSync(src, path.join(stg, f));
  });
  gitInit(stg);
  // prod: only what prod keeps of its own
  const prod = path.join(tmp, 'prod'); fs.mkdirSync(prod);
  Object.entries(PROD_OWNS).forEach(([f, body]) => { fs.mkdirSync(path.dirname(path.join(prod, f)), { recursive: true }); fs.writeFileSync(path.join(prod, f), body); });
  gitInit(prod);
  let script = stepRun('Sync files into prod branch');
  const cut = script.indexOf('\ngit add -A');
  check('the sync step ends in a commit this simulation can stop before', cut > 0);
  script = script.slice(0, cut) + '\n';
  const env = Object.assign({}, process.env, { GITHUB_ENV: path.join(tmp, 'github_env') });
  const syncRun = cp.spawnSync('bash', ['-e', '-c', script], { cwd: tmp, env, encoding: 'utf8' });
  check('the real sync step runs against a prod repo', syncRun.status === 0, (syncRun.stdout + syncRun.stderr).slice(-800));
  // every local asset the promoted page or its modules name is in the prod tree
  const pageSrc = ['index.html'].concat(fs.readdirSync(prod).filter(f => /\.js$/.test(f))).map(f => fs.readFileSync(path.join(prod, f), 'utf8')).join('\n');
  const refs = [...new Set((pageSrc.match(/["'(]([A-Za-z0-9._-]+\.(?:png|jpe?g|svg|webp|gif|ico))/g) || []).map(m => m.slice(1)))];
  const missing = refs.filter(r => fs.existsSync(path.join(root, r)) && !fs.existsSync(path.join(prod, r)));
  check('every local image the promoted page references is in the prod tree', missing.length === 0, missing.join(', '));
  // Every file the promoted tests read must be in the prod tree. Read statically (no second run of
  // the suite, which takes minutes): each path.join/resolve(__dirname, '…') and each literal
  // readFileSync/existsSync/readdirSync path in the test files prod CI runs.
  const testFiles = [...new Set(PROD_CI.map(c => (c.match(/node (\S+\.js)/) || [])[1]).filter(Boolean))];
  const needs = [];
  testFiles.forEach(tf => {
    const abs = path.join(prod, tf);
    if (!fs.existsSync(abs)) { needs.push([tf, tf]); return; }
    const src = fs.readFileSync(abs, 'utf8'), dir = path.dirname(abs);
    let m; const reJoin = /\w*path\.(?:join|resolve)\(\s*__dirname\s*((?:,\s*(?:'[^'$]*'|"[^"$]*"))+)\s*\)/g;
    // A read in a statement guarded by _isProdCheckout(…) is skipped on prod by design.
    const guarded = (at) => /_isProdCheckout\(/.test(src.slice(src.lastIndexOf(';', at) + 1, at));
    while ((m = reJoin.exec(src))) {
      if (guarded(m.index)) continue;
      const parts = m[1].match(/'[^']*'|"[^"]*"/g).map(q => q.slice(1, -1));
      needs.push([tf, path.relative(prod, path.join(dir, ...parts))]);
    }
    const reLit = /\b\w*fs\.(?:readFileSync|existsSync|readdirSync|statSync)\(\s*(?:'([^']+)'|"([^"]+)")/g;
    while ((m = reLit.exec(src))) if (!guarded(m.index)) needs.push([tf, m[1] || m[2]]);
  });
  // A path the file only tests for (existsSync) may legitimately be absent everywhere; what matters
  // is a path staging HAS that the prod tree LACKS — that is a staging-only file the tests read.
  const prodLacks = needs.filter(([tf, p]) => fs.existsSync(path.join(root, p)) && !fs.existsSync(path.join(prod, p)))
    .map(([tf, p]) => tf + ' reads ' + p);
  check('the promoted tests read no file that only staging has', prodLacks.length === 0 && testFiles.length > 0,
    prodLacks.join('\n      ') || ('tests scanned: ' + testFiles.join(', ')));
  // Henrik, 2026-11-16: the Profile page's warnings link help.html#…, so prod needs the page too.
  check('the sync step copies the help page the warnings link to', fs.existsSync(path.join(prod, 'help.html')) &&
    fs.readFileSync(path.join(prod, 'help.html'), 'utf8') === fs.readFileSync(path.join(root, 'help.html'), 'utf8'));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Version Bump: GitHub refuses auto-merge on a PR that is already mergeable ("clean status",
// main with no required check); the step then merges the bump PR itself instead of failing.
console.log('\n── Version Bump: a bump PR that is mergeable at once still merges ─');
{
  const vb = fs.readFileSync(path.join(root, '.github/workflows/version-bump.yml'), 'utf8').split('\n');
  const at = vb.findIndex(l => l.trim() === '- name: Open PR and enable auto-merge');
  let r = at + 1; while (r < vb.length && !/^\s+run: \|\s*$/.test(vb[r])) r++;
  const body = []; for (let i = r + 1; i < vb.length && !/^\s{6}- name: /.test(vb[i]); i++) body.push(vb[i].startsWith('          ') ? vb[i].slice(10) : '');
  const script = body.join('\n');
  const runVb = (autoErr) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bump-wf-')); const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
echo "$*" >> "${dir}/gh.log"
case "$1 $2" in
  "pr create") echo https://github.com/x/y/pull/9 ;;
  "pr merge") if [ "$3" = "--auto" ] && [ -n "$AUTO_ERR" ]; then echo "$AUTO_ERR" >&2; exit 1; fi ;;
esac
exit 0
`, { mode: 0o755 });
    const res = cp.spawnSync('bash', ['-e', '-c', script], { env: Object.assign({}, process.env, { PATH: bin + ':' + process.env.PATH, AUTO_ERR: autoErr, NEW: '1.2', BRANCH: 'version-bump/v1.2' }), encoding: 'utf8' });
    const log = (() => { try { return fs.readFileSync(path.join(dir, 'gh.log'), 'utf8'); } catch (e) { return ''; } })();
    fs.rmSync(dir, { recursive: true, force: true });
    return { code: res.status, log };
  };
  const ok = runVb('');
  check('auto-merge accepted: the step passes and merges nothing itself', ok.code === 0 && !/pr merge --squash/.test(ok.log), ok.log);
  const clean = runVb('GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)');
  check('auto-merge refused for clean status: the step merges the bump PR itself', clean.code === 0 && /pr merge --squash --delete-branch https:\/\/github\.com\/x\/y\/pull\/9/.test(clean.log), clean.log);
  const unprot = runVb('GraphQL: Pull request Protected branch rules not configured for this branch (enablePullRequestAutoMerge)');
  check('auto-merge refused because main has no branch rules: the step merges the bump PR itself', unprot.code === 0 && /pr merge --squash --delete-branch https:\/\/github\.com\/x\/y\/pull\/9/.test(unprot.log), unprot.log);
  const other = runVb('GraphQL: Resource not accessible by integration');
  check('any other auto-merge error still fails the step', other.code !== 0 && !/pr merge --squash/.test(other.log), other.log);
}

console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
