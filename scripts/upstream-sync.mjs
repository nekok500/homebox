import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPOSITORY = 'nekok500/homebox';
export const BASE = 'nekok500/personal/main';
export const UPSTREAM = 'sysadminsmedia/homebox';
export const MARKER = '.github/upstream-release.json';
const WORKFLOWS = '.github/workflows';
const COMMENT = '<!-- homebox-upstream-sync -->';
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[a-f0-9]{40}$/;

export function validateVersion(value) {
  if (typeof value !== 'string' || value.length > 80 || !TAG.test(value)) throw new Error('Expected a stable vMAJOR.MINOR.PATCH release');
  return value;
}

export function parseMarker(text) {
  const value = JSON.parse(text);
  if (value?.repository !== UPSTREAM || Object.keys(value).sort().join(',') !== 'repository,version') throw new Error('Invalid upstream release marker');
  validateVersion(value.version);
  return value;
}

function isNewer(next, previous) {
  const a = TAG.exec(next).slice(1).map(BigInt), b = TAG.exec(previous).slice(1).map(BigInt);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function validatePR(pr) {
  if (pr?.state !== 'open' || pr.user?.login !== 'renovate[bot]' || pr.user?.type !== 'Bot' ||
      pr.base?.repo?.full_name !== REPOSITORY || pr.head?.repo?.full_name !== REPOSITORY || pr.base?.ref !== BASE ||
      !SHA.test(pr.head.sha) || !SHA.test(pr.base.sha) || !/^renovate\/upstream-homebox-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(pr.head.ref)) {
    throw new Error('Not an open, same-repository upstream Renovate PR');
  }
  return pr;
}

export function github(token = '', fetcher = fetch) {
  return async (path, method = 'GET', body) => {
    // All paths are built from constants and validated integers/tags, never PR URLs.
    const response = await fetcher(`https://api.github.com/repos/${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`GitHub ${method} failed (${response.status}); inspect App permissions and retry`);
    return response.status === 204 ? undefined : response.json();
  };
}

/** Every command is fixed by trusted automation, with no shell or inherited Git config. */
export function gitRunner(cwd, { token = '', authenticated = false } = {}) {
  return (args, allowFailure = false) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !['GH_TOKEN', 'GITHUB_TOKEN', 'NODE_OPTIONS'].includes(key)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no', GIT_ATTR_NOSYSTEM: '1' });
    const config = ['-c', `core.hooksPath=${devNull}`, '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'rerere.enabled=false', '-c', 'credential.helper=', '-c', 'submodule.recurse=false'];
    if (authenticated && token) {
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = `http.https://github.com/${REPOSITORY}.git.extraheader`;
      env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    }
    const result = spawnSync('git', [...config, ...args], { cwd, env, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    if (result.error || result.signal || result.status === null) throw new Error('Git execution failed or timed out');
    if (result.status !== 0 && !allowFailure) throw new Error(`Git ${args[0]} failed (${result.status}); no force push or deployment attempted`);
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
  };
}

async function withRepository(callback) {
  const root = resolve(tmpdir());
  const directory = mkdtempSync(join(root, 'homebox-upstream-sync-'));
  try { return await callback(directory); }
  finally {
    if (!isAbsolute(directory) || dirname(resolve(directory)) !== root || !directory.startsWith(join(root, 'homebox-upstream-sync-'))) throw new Error('Unsafe temporary cleanup path');
    rmSync(directory, { recursive: true, force: true });
  }
}

function ancestor(git, older, newer) {
  const result = git(['merge-base', '--is-ancestor', older, newer], true);
  if (result.status > 1) throw new Error('Cannot determine release ancestry');
  return result.status === 0;
}
function tree(git, ref, path) {
  const result = git(['rev-parse', '--verify', `${ref}:${path}`], true);
  if (result.status !== 0) throw new Error(`Missing required ${path} tree`);
  return result.stdout;
}
function marker(git, ref) {
  const mode = git(['ls-tree', ref, '--', MARKER]).stdout.split(/\s/)[0];
  if (mode !== '100644') throw new Error('Release marker must be a regular non-executable file');
  return parseMarker(git(['show', `${ref}:${MARKER}`]).stdout);
}
function fetchCommit(git, remote, sha) {
  if (!SHA.test(sha)) throw new Error('Invalid commit SHA');
  git(['fetch', '--no-tags', '--no-recurse-submodules', remote, sha]);
  if (git(['rev-parse', 'FETCH_HEAD^{commit}']).stdout !== sha) throw new Error('Fetched commit did not match expected SHA');
}
function releaseCommit(git, remote, version) {
  validateVersion(version);
  git(['fetch', '--no-tags', '--no-recurse-submodules', remote, `refs/tags/${version}:refs/upstream-release/candidate`]);
  return git(['rev-parse', 'refs/upstream-release/candidate^{commit}']).stdout;
}
function initialize(git) {
  git(['init', '--quiet']);
  git(['config', 'user.name', 'Homebox upstream integration']);
  git(['config', 'user.email', 'homebox-upstream-sync@users.noreply.github.com']);
}

async function eventPR(api, event) {
  let number, expected;
  if (event.workflow_run) {
    const run = event.workflow_run;
    if (run.event !== 'pull_request' || run.head_repository?.full_name !== REPOSITORY || !SHA.test(run.head_sha) || !run.head_branch?.startsWith('renovate/upstream-homebox-')) throw new Error('Invalid candidate workflow event');
    expected = run.head_sha;
    const prs = run.pull_requests ?? [];
    if (prs.length > 1) throw new Error('Ambiguous workflow pull requests');
    if (prs.length === 1) number = prs[0].number;
    else {
      const matches = await api(`${REPOSITORY}/pulls?state=open&base=${encodeURIComponent(BASE)}&head=${encodeURIComponent(`nekok500:${run.head_branch}`)}&per_page=100`);
      if (!Array.isArray(matches) || matches.length !== 1) throw new Error('Cannot identify one open Renovate PR');
      number = matches[0].number;
    }
  } else if (event.inputs?.pull_request_number) number = Number(event.inputs.pull_request_number);
  else if (event.pull_request) { number = event.pull_request.number; expected = event.pull_request.head.sha; }
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number');
  const pr = await api(`${REPOSITORY}/pulls/${number}`);
  if (pr.state !== 'open') return { skip: 'closed', number };
  validatePR(pr);
  if (expected && expected !== pr.head.sha) return { skip: 'stale-event', number };
  return { pr, number };
}

async function report(api, number, body) {
  const matches = [];
  for (let page = 1; page <= 10; page++) {
    const comments = await api(`${REPOSITORY}/issues/${number}/comments?per_page=100&page=${page}`);
    matches.push(...comments.filter(c => c.user?.type === 'Bot' && c.body?.startsWith(COMMENT)));
    if (comments.length < 100) break;
    if (page === 10) throw new Error('Comment pagination limit reached');
  }
  const existing = matches[0];
  if (existing) await api(`${REPOSITORY}/issues/comments/${existing.id}`, 'PATCH', { body: `${COMMENT}\n${body}` });
  else await api(`${REPOSITORY}/issues/${number}/comments`, 'POST', { body: `${COMMENT}\n${body}` });
}

/** Apply only Git data; never run any executable, hook, install, build or test from candidate. */
export async function run({ api, event, token = '', origin = `https://github.com/${REPOSITORY}.git`, upstream = `https://github.com/${UPSTREAM}.git` }) {
  if (event.repository?.full_name !== REPOSITORY) throw new Error('Wrong repository');
  const identified = await eventPR(api, event);
  if (identified.skip) return { kind: identified.skip };
  const { pr, number } = identified;
  return withRepository(async cwd => {
    const git = gitRunner(cwd), authenticated = gitRunner(cwd, { token, authenticated: true });
    initialize(git);
    fetchCommit(authenticated, origin, pr.base.sha);
    fetchCommit(authenticated, origin, pr.head.sha);
    const before = marker(git, pr.base.sha), requested = marker(git, pr.head.sha);
    if (pr.head.ref !== `renovate/upstream-homebox-${requested.version.slice(1)}`) throw new Error('Release branch and marker disagree');
    if (!isNewer(requested.version, before.version)) throw new Error('Release must advance the downstream baseline');
    if (tree(git, pr.head.sha, WORKFLOWS) !== tree(git, pr.base.sha, WORKFLOWS)) throw new Error('Candidate workflow changes require manual review; automation will not push');
    const release = await api(`${UPSTREAM}/releases/tags/${requested.version}`);
    if (release.tag_name !== requested.version || release.draft || release.prerelease || !release.published_at) throw new Error('Requested tag is not a published stable GitHub release');
    const upstreamSHA = releaseCommit(git, upstream, requested.version);
    const imported = ancestor(git, upstreamSHA, pr.head.sha);
    if (imported && ancestor(git, pr.base.sha, pr.head.sha)) return { kind: 'already-integrated', sha: pr.head.sha, version: requested.version };
    if (!pr.draft) throw new Error('Keep a version-only or incomplete release PR in draft before integration');
    const changes = git(['diff', '--name-only', `${pr.base.sha}...${pr.head.sha}`]).stdout;
    if (!imported && changes !== MARKER) throw new Error('Unintegrated Renovate PR must change only the upstream marker');
    git(['checkout', '--quiet', '--detach', pr.head.sha]);
    const retained = new Set();
    for (const ref of [pr.base.sha, upstreamSHA]) {
      const result = git(['merge', '--no-ff', '--no-commit', ref], true);
      const conflicts = git(['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
      const unsafe = conflicts.filter(path => !path.startsWith(`${WORKFLOWS}/`));
      if (unsafe.length || (result.status !== 0 && !conflicts.length)) {
        git(['merge', '--abort'], true);
        const names = unsafe.length ? unsafe : ['Git merge failed (see trusted automation logs)'];
        await report(api, number, `**Manual integration required** for ${requested.version}. No candidate branch was pushed.\n\nConflicts:\n${names.map(p => `- ${JSON.stringify(p)}`).join('\n')}\n\nResolve in a separate checkout, retain personal changes and downstream workflows, run Personal checks, and use a merge commit. Never merge a version-only PR.`);
        return { kind: 'conflict', conflicts: names };
      }
      for (const name of git(['diff', '--name-only', pr.base.sha, '--', WORKFLOWS]).stdout.split('\n').filter(Boolean)) retained.add(name);
      // This fork owns all CI. Drop additions/deletions/modifications from upstream,
      // including conflict entries. git restore removes paths absent from source.
      git(['restore', '--source', pr.base.sha, '--staged', '--worktree', '--', WORKFLOWS]);
      if (git(['ls-files', '-u']).stdout) throw new Error('Unresolved entries remain; refusing push');
      if (git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], true).status === 0) git(['commit', '--quiet', '-m', `Merge ${ref} for upstream Homebox ${requested.version}`]);
    }
    const candidate = git(['rev-parse', 'HEAD']).stdout;
    if (!ancestor(git, upstreamSHA, candidate) || !ancestor(git, pr.base.sha, candidate)) throw new Error('Candidate lacks required ancestry');
    if (tree(git, candidate, WORKFLOWS) !== tree(git, pr.base.sha, WORKFLOWS)) throw new Error('Workflow tree changed; refusing push');
    if (marker(git, candidate).version !== requested.version || git(['status', '--porcelain']).stdout) throw new Error('Unexpected candidate marker or dirty index');
    const live = await api(`${REPOSITORY}/pulls/${number}`);
    validatePR(live);
    if (!live.draft || live.head.sha !== pr.head.sha || live.base.sha !== pr.base.sha || live.head.ref !== pr.head.ref) return { kind: 'stale-event' };
    // No --force/--force-with-lease: concurrent bot/human edits must reject the push.
    authenticated(['push', origin, `${candidate}:refs/heads/${pr.head.ref}`]);
    await report(api, number, `Integrated [${requested.version}](https://github.com/${UPSTREAM}/releases/tag/${requested.version}) as a normal merge.\n\n- Upstream commit: \`${upstreamSHA}\`\n- Candidate commit: \`${candidate}\`\n- Downstream workflow tree retained unchanged from base. ${retained.size} upstream workflow path(s) excluded.\n\nReview the diff and require **Upstream release guard**, **Sync automation tests**, **Backend tests**, and **Frontend checks** to pass. Then mark ready and **Create a merge commit**; do not squash/rebase. No automatic merge or deployment was performed.`);
    return { kind: 'integrated', sha: candidate, version: requested.version };
  });
}

/** Read-only guard: candidate version is not proof that its source was imported. */
export async function check({ event, baseSHA, cwd = process.cwd(), upstream = `https://github.com/${UPSTREAM}.git`, api = github() }) {
  if (event.repository?.full_name !== REPOSITORY || !SHA.test(baseSHA)) throw new Error('Invalid repository or base SHA');
  const source = gitRunner(cwd), head = source(['rev-parse', 'HEAD']).stdout;
  const current = marker(source, head), previous = marker(source, baseSHA);
  const isSync = event.pull_request?.head?.ref?.startsWith('renovate/upstream-homebox-');
  if (current.version === previous.version && !isSync) return { kind: 'not-a-release-update' };
  if (isSync) {
    validatePR(event.pull_request);
    if (head !== event.pull_request.head.sha || event.pull_request.head.ref !== `renovate/upstream-homebox-${current.version.slice(1)}`) throw new Error('Candidate does not match Renovate PR');
  }
  if (!isNewer(current.version, previous.version)) throw new Error('Release marker cannot downgrade or remain unchanged');
  const published = await api(`${UPSTREAM}/releases/tags/${current.version}`);
  if (published.tag_name !== current.version || published.draft || published.prerelease || !published.published_at) throw new Error('Marker must name a published stable GitHub release');
  if (tree(source, head, WORKFLOWS) !== tree(source, baseSHA, WORKFLOWS)) throw new Error('Release PR must retain downstream workflows');
  return withRepository(async dir => {
    const git = gitRunner(dir); initialize(git);
    fetchCommit(git, resolve(cwd), head);
    fetchCommit(git, resolve(cwd), baseSHA);
    const releaseSHA = releaseCommit(git, upstream, current.version);
    if (!ancestor(git, baseSHA, head)) throw new Error('Release candidate must contain the current downstream base; retry integration');
    if (!ancestor(git, releaseSHA, head)) throw new Error('Version-only PR: upstream release commits have not been integrated');
    return { kind: 'verified', sha: head, version: current.version };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    let result;
    if (process.argv[2] === '--check') result = await check({ event, baseSHA: process.env.BASE_SHA });
    else if (process.argv[2] === '--apply') {
      if (!process.env.GH_TOKEN) throw new Error('Scoped GitHub App token required');
      result = await run({ api: github(process.env.GH_TOKEN), event, token: process.env.GH_TOKEN });
    } else throw new Error('Use --apply or --check');
    console.log(JSON.stringify(result));
    if (['conflict', 'stale-event'].includes(result.kind)) process.exitCode = 1;
  } catch (error) {
    // Internal Git failures omit stderr, which may contain remote credentials.
    console.error(error.message);
    process.exitCode = 1;
  }
}
