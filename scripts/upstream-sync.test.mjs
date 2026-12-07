import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BASE, MARKER, REPOSITORY, UPSTREAM, check, gitRunner, github, parseMarker, run, validatePR, validateVersion } from './upstream-sync.mjs';

function fixture(t, { conflict = false, unsafeWorkflow = false, sourceEdit = false } = {}) {
  const root = resolve(tmpdir());
  const dir = mkdtempSync(join(root, 'homebox-sync-test-'));
  t.after(() => {
    assert.equal(dirname(resolve(dir)), root);
    assert.ok(dir.startsWith(join(root, 'homebox-sync-test-')));
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = join(dir, 'repo'), remote = join(dir, 'remote.git');
  mkdirSync(repo); mkdirSync(remote);
  const git = gitRunner(repo), bare = gitRunner(remote);
  bare(['init', '--bare', '--quiet']);
  git(['init', '--quiet']);
  git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.com']);
  function put(path, content) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); }
  function commit(message) { git(['add', '.']); git(['commit', '--quiet', '-m', message]); return git(['rev-parse', 'HEAD']).stdout; }
  put('.github/workflows/ci.yml', 'name: trusted-ci\n');
  put('source.txt', 'common\n');
  commit('common'); git(['tag', 'v0.27.1']);
  git(['checkout', '--quiet', '-b', 'upstream']);
  put('source.txt', 'upstream source\n');
  put('.github/workflows/ci.yml', 'name: upstream-changed-ci\n');
  put('.github/workflows/new-publish.yml', 'name: never-run-this\n');
  const release = commit('upstream release'); git(['tag', 'v0.28.0']);
  git(['checkout', '--quiet', '-b', BASE, 'v0.27.1']);
  put(MARKER, JSON.stringify({ repository: UPSTREAM, version: 'v0.27.1' }) + '\n');
  put('personal.txt', 'preserve this\n');
  if (conflict) put('source.txt', 'personal source\n');
  const base = commit('personal base');
  const branch = 'renovate/upstream-homebox-0.28.0';
  git(['checkout', '--quiet', '-b', branch]);
  put(MARKER, JSON.stringify({ repository: UPSTREAM, version: 'v0.28.0' }) + '\n');
  if (unsafeWorkflow) put('.github/workflows/ci.yml', 'name: malicious-candidate\n');
  if (sourceEdit) put('extra.txt', 'not a version bump\n');
  const head = commit('Renovate version bump');
  git(['push', '--quiet', remote, `refs/heads/${BASE}`, `refs/heads/${branch}`]);
  let pr = { number: 12, state: 'open', draft: true, user: { login: 'renovate[bot]', type: 'Bot' }, head: { sha: head, ref: branch, repo: { full_name: REPOSITORY } }, base: { sha: base, ref: BASE, repo: { full_name: REPOSITORY } } };
  const requests = [], comments = [];
  let reads = 0, race = false;
  const api = async (path, method = 'GET', body) => {
    requests.push({ path, method, body });
    if (path === `${REPOSITORY}/pulls/12`) {
      reads++;
      if (race && reads > 1) return { ...pr, head: { ...pr.head, sha: 'a'.repeat(40) } };
      return structuredClone(pr);
    }
    if (path.includes('/releases/tags/')) return { tag_name: 'v0.28.0', draft: false, prerelease: false, published_at: '2026-12-07T00:00:00Z' };
    if (path.includes('/comments?')) return comments;
    if (method === 'POST') { comments.push({ id: 1, user: { type: 'Bot' }, body: body.body }); return { id: 1 }; }
    if (method === 'PATCH') return {};
    if (path.includes('/pulls?')) return [structuredClone(pr)];
    throw new Error(`Unexpected API ${method} ${path}`);
  };
  const event = { repository: { full_name: REPOSITORY }, inputs: { pull_request_number: '12' } };
  return { api, event, git, bare, repo, remote, base, head, release, branch, requests, comments, setPR(value) { pr = value; }, getPR() { return pr; }, race() { race = true; } };
}

const options = f => ({ api: f.api, event: f.event, origin: f.remote, upstream: f.repo });

test('stable tags and marker schema reject injected refs, RCs, wrong source and extra keys', () => {
  assert.equal(validateVersion('v0.28.0'), 'v0.28.0');
  for (const value of ['v01.2.3', 'v1.2.3-rc.1', '--help', 'v1.2.3\n', 'v1.2.3;echo bad', '../v1.2.3', null]) assert.throws(() => validateVersion(value));
  assert.throws(() => parseMarker('{"repository":"attacker/repo","version":"v1.0.0"}'));
  assert.throws(() => parseMarker('{"repository":"sysadminsmedia/homebox","version":"v1.0.0","extra":true}'));
});

test('real Git integration preserves fork, imports source and ancestry, retains exact downstream workflow tree', async t => {
  const f = fixture(t);
  const result = await run(options(f));
  assert.equal(result.kind, 'integrated');
  const head = f.bare(['rev-parse', `refs/heads/${f.branch}`]).stdout;
  assert.equal(head, result.sha);
  f.git(['fetch', f.remote, head]);
  assert.equal(f.git(['show', `${head}:source.txt`]).stdout, 'upstream source');
  assert.equal(f.git(['show', `${head}:personal.txt`]).stdout, 'preserve this');
  assert.equal(f.git(['rev-parse', `${head}:.github/workflows`]).stdout, f.git(['rev-parse', `${f.base}:.github/workflows`]).stdout);
  assert.equal(f.git(['merge-base', '--is-ancestor', f.release, head], true).status, 0);
  assert.equal(f.git(['merge-base', '--is-ancestor', f.head, head], true).status, 0);
  assert.ok(f.comments[0].body.includes('Candidate commit'));
  // Neither the writer nor the guard overwrites the original working checkout.
  assert.equal(f.git(['rev-parse', 'HEAD']).stdout, f.head);
  f.git(['checkout', '--quiet', '--detach', head]);
  const pr = { ...f.getPR(), head: { ...f.getPR().head, sha: head } };
  f.setPR(pr);
  const guarded = await check({ event: { repository: { full_name: REPOSITORY }, pull_request: pr }, baseSHA: f.base, cwd: f.repo, upstream: f.repo, api: f.api });
  assert.equal(guarded.kind, 'verified');
  assert.equal((await run(options(f))).kind, 'already-integrated');
});

test('an integrated draft is refreshed by normal merge when downstream advances', async t => {
  const f = fixture(t);
  const first = await run(options(f));
  f.git(['fetch', f.remote, first.sha]);
  f.git(['checkout', '--quiet', BASE]);
  writeFileSync(join(f.repo, 'new-personal.txt'), 'new downstream change\n');
  f.git(['add', '.']); f.git(['commit', '--quiet', '-m', 'downstream advances']);
  const newerBase = f.git(['rev-parse', 'HEAD']).stdout;
  f.git(['push', '--quiet', f.remote, `refs/heads/${BASE}`]);
  f.setPR({ ...f.getPR(), head: { ...f.getPR().head, sha: first.sha }, base: { ...f.getPR().base, sha: newerBase } });
  const second = await run(options(f));
  assert.equal(second.kind, 'integrated');
  f.git(['fetch', f.remote, second.sha]);
  assert.equal(f.git(['merge-base', '--is-ancestor', newerBase, second.sha], true).status, 0);
  assert.equal(f.git(['merge-base', '--is-ancestor', first.sha, second.sha], true).status, 0);
  assert.equal(f.git(['show', `${second.sha}:new-personal.txt`]).stdout, 'new downstream change');
});

test('version-only PR fails guard without modifying checkout', async t => {
  const f = fixture(t);
  await assert.rejects(check({ event: { repository: { full_name: REPOSITORY }, pull_request: f.getPR() }, baseSHA: f.base, cwd: f.repo, upstream: f.repo, api: f.api }), /Version-only/);
  assert.equal(f.git(['status', '--porcelain']).stdout, '');
});

test('stable release already in downstream needs only a marker update, never a reset', async t => {
  const f = fixture(t);
  f.git(['checkout', '--quiet', BASE]);
  f.git(['merge', '--no-ff', '--no-commit', f.release]);
  f.git(['restore', '--source', f.base, '--staged', '--worktree', '--', '.github/workflows']);
  f.git(['commit', '--quiet', '-m', 'release imported ahead of marker']);
  const base = f.git(['rev-parse', 'HEAD']).stdout;
  f.git(['checkout', '--quiet', '-b', 'tracking-only']);
  writeFileSync(join(f.repo, MARKER), JSON.stringify({ repository: UPSTREAM, version: 'v0.28.0' }));
  f.git(['add', MARKER]); f.git(['commit', '--quiet', '-m', 'tracking catches up']);
  const head = f.git(['rev-parse', 'HEAD']).stdout;
  f.git(['push', '--quiet', f.remote, `${head}:refs/heads/tracking-only`]);
  const pr = { ...f.getPR(), head: { ...f.getPR().head, sha: head }, base: { ...f.getPR().base, sha: base } };
  f.setPR(pr);
  assert.equal((await run(options(f))).kind, 'already-integrated');
  assert.equal((await check({ event: { repository: { full_name: REPOSITORY }, pull_request: pr }, baseSHA: base, cwd: f.repo, upstream: f.repo, api: f.api })).kind, 'verified');
});

test('manual version-only requests and unpublished tags also fail the guard', async t => {
  const f = fixture(t);
  const event = { repository: { full_name: REPOSITORY }, pull_request: { head: { ref: 'manual-update' } } };
  await assert.rejects(check({ event, baseSHA: f.base, cwd: f.repo, upstream: f.repo, api: f.api }), /Version-only/);
  await assert.rejects(check({ event, baseSHA: f.base, cwd: f.repo, upstream: f.repo, api: async () => ({ tag_name: 'v0.28.0', draft: true }) }), /published stable/);
});

test('non-workflow conflict aborts and comments, never pushes partial candidate', async t => {
  const f = fixture(t, { conflict: true });
  assert.equal((await run(options(f))).kind, 'conflict');
  assert.equal(f.bare(['rev-parse', `refs/heads/${f.branch}`]).stdout, f.head);
  assert.ok(f.comments[0].body.includes('source.txt'));
  await run(options(f));
  assert.equal(f.comments.length, 1);
  assert.ok(f.requests.some(r => r.method === 'PATCH'));
});

test('candidate workflow edits and unrelated version-bump edits cannot gain App pushes', async t => {
  for (const config of [{ unsafeWorkflow: true }, { sourceEdit: true }]) {
    const f = fixture(t, config);
    await assert.rejects(run(options(f)), /workflow changes|only the upstream marker/);
    assert.equal(f.bare(['rev-parse', `refs/heads/${f.branch}`]).stdout, f.head);
  }
});

test('PR identity and repository validation happens before writes', async t => {
  const f = fixture(t);
  for (const override of [ { user: { login: 'attacker', type: 'User' } }, { base: { ...f.getPR().base, ref: 'main' } }, { head: { ...f.getPR().head, repo: { full_name: 'attacker/fork' } } } ]) assert.throws(() => validatePR({ ...f.getPR(), ...override }));
  await assert.rejects(run({ ...options(f), event: { ...f.event, repository: { full_name: 'attacker/repo' } } }), /Wrong repository/);
  f.setPR({ ...f.getPR(), draft: false });
  await assert.rejects(run(options(f)), /draft/);
});

test('concurrent head update is not overwritten', async t => {
  const f = fixture(t); f.race();
  assert.equal((await run(options(f))).kind, 'stale-event');
  assert.equal(f.bare(['rev-parse', `refs/heads/${f.branch}`]).stdout, f.head);
});

test('workflow_run stale SHA and closed PR skip safely; API lookup fallback works', async t => {
  const f = fixture(t);
  const event = { repository: { full_name: REPOSITORY }, workflow_run: { event: 'pull_request', head_repository: { full_name: REPOSITORY }, head_sha: 'b'.repeat(40), head_branch: f.branch, pull_requests: [{ number: 12 }] } };
  assert.equal((await run({ ...options(f), event })).kind, 'stale-event');
  event.workflow_run.head_sha = f.head; event.workflow_run.pull_requests = [];
  assert.equal((await run({ ...options(f), event })).kind, 'integrated');
  f.setPR({ ...f.getPR(), state: 'closed' });
  assert.equal((await run(options(f))).kind, 'closed');
});

test('prerelease or draft API records are rejected even with a stable-looking tag', async t => {
  const f = fixture(t);
  for (const flag of ['draft', 'prerelease']) {
    const api = (path, ...args) => path.includes('/releases/tags/') ? Promise.resolve({ tag_name: 'v0.28.0', published_at: 'now', [flag]: true }) : f.api(path, ...args);
    await assert.rejects(run({ ...options(f), api }), /published stable/);
  }
});

test('GitHub client bounds requests and does not disclose credential or response body', async () => {
  const api = github('private-token', async (url, request) => {
    assert.ok(url.startsWith('https://api.github.com/repos/'));
    assert.equal(request.redirect, 'error'); assert.ok(request.signal);
    return { ok: false, status: 403, json() { throw new Error('secret response'); } };
  });
  await assert.rejects(api(`${REPOSITORY}/pulls/12`), /GitHub GET failed \(403\)/);
});

test('Renovate regex and synchronization branch conventions agree', () => {
  const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
  const config = JSON.parse(readFileSync(join(root, 'renovate.json'), 'utf8'));
  const content = readFileSync(join(root, MARKER), 'utf8');
  assert.equal(new RegExp(config.customManagers[0].matchStrings[0]).exec(content).groups.currentValue, parseMarker(content).version);
  assert.equal(config.automerge, false); assert.equal(config.forkProcessing, 'enabled');
  assert.equal(config.packageRules[0].draftPR, true);
  assert.equal(config.packageRules[0].rebaseWhen, 'never');
  assert.equal(config.gitIgnoredAuthors, undefined);
});
