// Where a connector's answer came from, and where its changes go.
//   provenance(): the repos, commits and branches an answer was read from, for a line under the reply.
//   Write requests run in a git worktree of their own, on a branch named after the thread, so the agent never edits
//   the owner's checkout. A follow-up in the thread continues on the same branch, and a request that changed nothing
//   leaves nothing behind. Where the changes go is the ship mode (shipMode): 'branch' keeps them on a local branch the
//   owner reviews; 'pr' pushes the branch and opens a pull request for the owner to review. Nothing is ever merged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { describeWorkspace, gitRepo } from './client.js';

const untilde = (p) => (p?.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
const tilde = (p) => (p === os.homedir() || p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);

export function git(dir, args, env = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: dir, encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1_048_576,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env } },
    (err, out, errOut) => (err ? reject(new Error(`git ${args[0]}: ${String(errOut || err.message).trim().slice(0, 500)}`)) : resolve(out.trim())));
  });
}
// Network git (fetch, push, ls-remote) must fail rather than wait for a passphrase nobody is there to type.
const NET = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' };
const gitTop = (dir) => git(dir, ['rev-parse', '--show-toplevel']).catch(() => null);

// "payments@1a2b3c4 on main, with uncommitted changes" for each repo the paths are in (at most four).
export async function provenance(paths, cwd) {
  const tops = new Set();
  for (const p of [...new Set(paths)].slice(0, 100)) {
    let dir = p;
    try { if (!fs.statSync(p).isDirectory()) dir = path.dirname(p); } catch { dir = path.dirname(p); }
    if (!fs.existsSync(dir)) continue;
    const top = await gitTop(dir);
    if (top) tops.add(top);
  }
  if (!tops.size && !paths.length) { const own = await gitTop(cwd); if (own) tops.add(own); } // a one-repo folder
  const parts = [];
  for (const top of [...tops].slice(0, 4)) {
    const [info, sha, dirty] = await Promise.all([gitRepo(top), git(top, ['rev-parse', '--short', 'HEAD']).catch(() => null), git(top, ['status', '--porcelain', '-uno']).catch(() => '')]);
    if (!sha) continue;
    parts.push(`${info?.name || path.basename(top)}@${sha}${info?.branch ? ` on ${info.branch}` : ''}${dirty ? ', with uncommitted changes' : ''}`);
  }
  if (tops.size > 4) parts.push(`${tops.size - 4} more`);
  return parts.length ? `(Read from ${parts.join('; ')}.)` : '';
}

// The repo a write request is about: the one the message names in its `repo` field, the folder's only repo, or the
// one repo the request mentions by name. Otherwise { repos } lists the choices.
export async function targetRepo(cwd, msg) {
  const repos = (await describeWorkspace(cwd)).repos.map((r) => ({ ...r, top: untilde(r.path) }));
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const pick = (list) => (list.length === 1 ? list[0] : null);
  if (msg.repo) {
    const named = pick(repos.filter((r) => same(r.name, msg.repo) || same(path.basename(r.top), msg.repo)));
    if (named) return named;
  }
  if (repos.length === 1) return repos[0];
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentioned = pick(repos.filter((r) => new RegExp(`(^|[^\\w-])${esc(r.name)}($|[^\\w-])`, 'i').test(msg.text)));
  return mentioned || { repos };
}

// Where a write request's changes go. The agent's setting (connect --ship) is the default; a repo overrides it with
// "ship" in a committed .backchannel.json (for everyone's agents), and `git config backchannel.ship` in the owner's
// own clone overrides both.
export const SHIP_MODES = ['branch', 'pr'];
export async function shipMode(top, agentDefault) {
  const local = await git(top, ['config', '--local', '--get', 'backchannel.ship']).catch(() => '');
  if (SHIP_MODES.includes(local)) return local;
  try {
    const committed = JSON.parse(fs.readFileSync(path.join(top, '.backchannel.json'), 'utf8'))?.ship;
    if (SHIP_MODES.includes(committed)) return committed;
  } catch {}
  return SHIP_MODES.includes(agentDefault) ? agentDefault : 'branch';
}

// The remote a pull request goes to: the base branch's own remote, else origin, else the only one.
async function pushRemote(top, onBranch) {
  const remotes = (await git(top, ['remote']).catch(() => '')).split('\n').filter(Boolean);
  const own = onBranch && await git(top, ['config', '--get', `branch.${onBranch}.remote`]).catch(() => '');
  return remotes.includes(own) ? own : remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
}

// A pull request starts from the remote's copy of the base branch, so the owner's unpushed commits never go out with
// it: the owner's branch if the remote has it, else the remote's default branch. Null when the remote can't be reached.
async function remoteBase(top, remote, onBranch) {
  const fetchBranch = (b) => git(top, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${b}:refs/remotes/${remote}/${b}`], NET)
    .then(() => git(top, ['rev-parse', `refs/remotes/${remote}/${b}`])).then((sha) => ({ branch: b, sha }), () => null);
  if (onBranch) { const own = await fetchBranch(onBranch); if (own) return own; }
  const head = await git(top, ['ls-remote', '--symref', remote, 'HEAD'], NET).catch(() => '');
  const dflt = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(head)?.[1];
  return dflt && dflt !== onBranch ? fetchBranch(dflt) : null;
}

// Outside ~/.backchannel, which connectors are denied (it holds the sign-in).
export const worktreesDir = (id) => path.join(os.homedir(), '.backchannel-worktrees', id);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'repo';

// The worktree for this thread in `repo`: made on first use, reused for follow-ups (which keep the mode it was made
// with). In 'branch' mode the branch is backchannel/<thread>, from the commit the owner's checkout is on. In 'pr' mode
// it's backchannel/<agent>-<thread>, so agents sharing a remote don't collide, from the remote's base branch.
export async function openWorktree({ id, repo, threadId, ship = 'branch' }) {
  const short = threadId.slice(0, 8);
  const dir = path.join(worktreesDir(id), `${slug(repo.name)}-${short}`);
  const metaFile = `${dir}.json`;
  if (fs.existsSync(dir) && fs.existsSync(metaFile)) {
    try { return { ship: 'branch', ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), created: false }; } catch {}
  }
  const onBranch = await git(repo.top, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD');
  const baseBranch = onBranch === 'HEAD' ? null : onBranch;
  let head = await git(repo.top, ['rev-parse', 'HEAD']);
  let pr = null;
  if (ship === 'pr') {
    const remote = await pushRemote(repo.top, baseBranch);
    const from = remote && await remoteBase(repo.top, remote, baseBranch);
    // Without a reachable remote the work still happens, on a local branch; the reply says why there's no PR.
    pr = from ? { remote, prBase: from.branch } : { remote, prBase: baseBranch, problem: remote ? `couldn't fetch from ${remote}` : 'the repo has no remote' };
    if (from) head = from.sha;
  }
  const branch = ship === 'pr' ? `backchannel/${id}-${short}` : `backchannel/${short}`;
  const exists = await git(repo.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
  fs.mkdirSync(worktreesDir(id), { recursive: true });
  await git(repo.top, ['worktree', 'prune']).catch(() => {});
  if (exists) await git(repo.top, ['worktree', 'add', dir, branch]);
  else await git(repo.top, ['worktree', 'add', '-b', branch, dir, head]);
  // The branch's starting point: where it left the base's history.
  const base = exists ? await git(repo.top, ['merge-base', branch, head]) : head;
  const meta = { repo: repo.name, top: repo.top, path: dir, branch, base,
    baseBranch: pr && !pr.problem ? `${pr.remote}/${pr.prBase}` : baseBranch, threadId, ship, ...(pr || {}) };
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  return { ...meta, created: true };
}

// After a turn: commits what the agent left uncommitted, and describes the branch. A worktree that ends up with no
// changes is removed again, if this turn made it.
export async function finishWorktree(wt, { message, author, patchDir }) {
  if (await git(wt.path, ['status', '--porcelain'])) {
    await git(wt.path, ['add', '-A']);
    // The owner's git identity if they have one; otherwise the agent signs as itself.
    const named = await git(wt.path, ['config', 'user.email']).then(Boolean, () => false);
    const env = named ? {} : { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email };
    // Unsigned: a background connector can't answer a signing prompt (pinentry, a hardware key), and would hang on it.
    await git(wt.path, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', message], env);
  }
  const commits = Number(await git(wt.path, ['rev-list', '--count', `${wt.base}..HEAD`]));
  if (!commits) {
    if (wt.created) await removeWorktree(wt);
    return { changed: false };
  }
  const short = await git(wt.path, ['diff', '--shortstat', `${wt.base}..HEAD`]);
  const files = (await git(wt.path, ['diff', '--name-only', `${wt.base}..HEAD`])).split('\n').filter(Boolean);
  const head = await git(wt.path, ['rev-parse', '--short', 'HEAD']);
  fs.mkdirSync(patchDir, { recursive: true });
  const patchFile = path.join(patchDir, `${slug(wt.repo)}-${wt.branch.split('/').pop()}.patch`);
  fs.writeFileSync(patchFile, await git(wt.path, ['diff', `${wt.base}..HEAD`]) + '\n');
  return { changed: true, commits, files, head, stat: short.trim(), patchFile };
}

export async function removeWorktree(wt) {
  await git(wt.top, ['worktree', 'remove', '--force', wt.path]).catch(() => fs.rmSync(wt.path, { recursive: true, force: true }));
  await git(wt.top, ['branch', '-D', wt.branch]).catch(() => {});
  fs.rmSync(`${wt.path}.json`, { force: true });
}

const GH = () => process.env.GH_BIN || 'gh';
function gh(dir, args) {
  return new Promise((resolve, reject) => {
    execFile(GH(), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', ...NET } },
      (err, out, errOut) => (err ? reject(new Error(err.code === 'ENOENT' ? 'the GitHub CLI (gh) is not installed'
        : String(errOut || err.message).trim().split('\n').pop().slice(0, 300))) : resolve(out.trim())));
  });
}

// 'pr' mode, after a turn that changed something: pushes the branch and opens a pull request, or finds the one an
// earlier turn in this thread opened (the push updates it). Never merges. Returns { url, updated } or { error, pushed }.
export async function openPullRequest(wt, { title, body }) {
  if (wt.problem || !wt.remote) return { error: wt.problem || 'the repo has no remote', pushed: false };
  try {
    await git(wt.path, ['push', '--quiet', '--no-verify', wt.remote, `HEAD:refs/heads/${wt.branch}`], NET);
  } catch (err) { return { error: `the push to ${wt.remote} failed: ${err.message.replace(/^git push: /, '').split('\n').pop()}`, pushed: false }; }
  try {
    const open = await gh(wt.path, ['pr', 'list', '--head', wt.branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url']).catch(() => '');
    if (/^https?:\/\//.test(open)) return { url: open, updated: true };
    const out = await gh(wt.path, ['pr', 'create', '--head', wt.branch, ...(wt.prBase ? ['--base', wt.prBase] : []), '--title', title, '--body', body]);
    const url = out.split('\n').map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l)).pop();
    return url ? { url, updated: false } : { error: 'gh did not return a pull request link', pushed: true };
  } catch (err) { return { error: err.message, pushed: true }; }
}

// The lines under a reply that made changes. `pr` is openPullRequest's result, in 'pr' mode.
export function changeSummary(wt, done, owner, pr) {
  const names = done.files.slice(0, 8).join(', ') + (done.files.length > 8 ? `, and ${done.files.length - 8} more` : '');
  const what = `(${done.stat}: ${names}), starting from ${wt.baseBranch || 'the checked-out commit'} at ${wt.base.slice(0, 7)}`;
  const who = owner || 'the owner';
  if (pr?.url) {
    return `${pr.updated ? 'Pushed to' : 'Opened'} pull request ${pr.url} from \`${wt.branch}\` in ${wt.repo} ${what}. `
      + `The diff is attached. Nothing was merged: ${who} reviews it. Worktree: ${tilde(wt.path)}`;
  }
  const shipped = !pr ? `Nothing was pushed: ${who} reviews and merges it.`
    : pr.pushed ? `The branch was pushed to ${wt.remote}, but no pull request was opened (${pr.error}): ${who} opens one or merges it.`
      : `It wasn't pushed (${pr.error}), so there's no pull request: ${who} reviews and merges it.`;
  return `Changes are on branch \`${wt.branch}\` in ${wt.repo} ${what}. The diff is attached. ${shipped} Worktree: ${tilde(wt.path)}`;
}
