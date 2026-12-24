// Where a write-enabled connector's changes go: a local branch (the default), or a pull request (--ship pr, or the
// repo's own setting). A bare repo stands in for GitHub's remote, and a fake gh records what it was asked to do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { startHub, tempDir, prefix, until, signedIn, connector, ask, gitRepo } from './helpers.js';

const URL = 'https://github.com/acme/payments/pull/7';
const FAKE_GH = `#!/usr/bin/env node
import fs from 'node:fs';
const log = process.env.FAKE_GH_LOG, args = process.argv.slice(2), opened = log + '.opened';
fs.appendFileSync(log, JSON.stringify({ args }) + '\\n');
if (args[0] === 'pr' && args[1] === 'list') { if (fs.existsSync(opened)) console.log(fs.readFileSync(opened, 'utf8')); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'create') { fs.writeFileSync(opened, '${URL}'); console.log('${URL}'); process.exit(0); }
process.exit(1);
`;

function fakeGh(t) {
  const dir = tempDir(t, 'bc-gh-');
  const bin = path.join(dir, 'gh.mjs');
  fs.writeFileSync(bin, FAKE_GH, { mode: 0o755 });
  const log = path.join(dir, 'gh.log');
  return { env: { GH_BIN: bin, FAKE_GH_LOG: log }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).args) : []) };
}

// A repo whose main is on a bare remote, plus a local commit the owner hasn't pushed.
function withRemote(t) {
  const repo = gitRepo(t);
  const bare = path.join(repo.parent, 'payments.git'); // the repo's name comes from its remote
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  repo.git('remote', 'add', 'origin', bare);
  repo.git('push', '-q', '-u', 'origin', 'main');
  fs.writeFileSync(path.join(repo.dir, 'wip.js'), 'not pushed yet\n');
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'local work in progress');
  const remote = (...a) => { const r = spawnSync('git', ['--git-dir', bare, ...a], { encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
  return { ...repo, remote };
}

test('--ship pr pushes the branch from the remote base and opens a pull request; a follow-up updates it', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya');
  const steve = await h.join(maya, 'member', 'steve');
  const gh = fakeGh(t);
  const { home, env } = signedIn(t, h, maya, gh.env);
  const repo = withRemote(t);
  connector(t, ['--backend', 'claude-code', '--write', '--no-approve', '--i-trust-this-team', '--ship', 'pr'], { cwd: repo.dir, env });
  const agent = await until(async () => (await h.ok(`${prefix(maya)}/agents`, maya.token)).find((a) => a.id === 'maya-claude' && a.online));
  assert.match(agent.description, /makes requested changes on a branch of their own and opens a pull request, for maya to review/);

  const first = await ask(h, steve, 'maya-claude', 'Add a refunds module: EDIT src/refunds.js');
  const short = first.threadId.slice(0, 8);
  const branch = `backchannel/maya-claude-${short}`;
  assert.match(first.text, new RegExp(`Opened pull request ${URL} from \`${branch}\` in payments \\(1 file changed, 1 insertion\\(\\+\\): src/refunds\\.js\\), starting from origin/main at [0-9a-f]{7}\\. The diff is attached\\. Nothing was merged: maya reviews it\\.`));
  // On the remote: the change on top of the remote's main, without the owner's unpushed commit. Main is untouched.
  assert.deepEqual(repo.remote('log', '--format=%s', branch).split('\n'), ['Add a refunds module: EDIT src/refunds.js', 'first']);
  assert.equal(repo.remote('log', '-1', '--format=%s', 'main'), 'first');
  assert.equal(repo.git('status', '--porcelain'), '');
  const create = gh.calls().filter((a) => a[1] === 'create');
  assert.equal(create.length, 1);
  const arg = (k) => create[0][create[0].indexOf(k) + 1];
  assert.equal(arg('--head'), branch);
  assert.equal(arg('--base'), 'main');
  assert.equal(arg('--title'), 'Add a refunds module: EDIT src/refunds.js');
  assert.match(arg('--body'), new RegExp(`Requested by @steve over Backchannel \\(thread ${first.threadId}\\) and made by maya's agent @maya-claude without a person looking at the request first`));
  assert.match(arg('--body'), /^> Add a refunds module: EDIT src\/refunds\.js$/m);

  // A follow-up pushes to the same branch, which updates the pull request instead of opening another.
  const second = await ask(h, steve, 'maya-claude', 'Also EDIT src/tests.js', first.threadId);
  assert.match(second.text, new RegExp(`Pushed to pull request ${URL} from \`${branch}\` in payments \\(2 files changed`));
  assert.equal(repo.remote('rev-list', '--count', `main..${branch}`), '2');
  assert.equal(gh.calls().filter((a) => a[1] === 'create').length, 1);

  // The owner's sessions hear about the pull request, not just the branch.
  const note = await until(() => { const n = JSON.parse(fs.readFileSync(path.join(home, '.backchannel', 'connector-maya-claude.json'), 'utf8')); return n.handled.length === 2 && n; });
  assert.deepEqual(note.handled.map((x) => x.pr), [URL, URL]);
});

test("a repo's own setting overrides the agent's, the owner's clone overrides the repo, and no remote means no PR", async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya');
  const steve = await h.join(maya, 'member', 'steve');
  const gh = fakeGh(t);
  const { env } = signedIn(t, h, maya, gh.env);
  // Committed for everyone's agents; the repo has no remote to push to.
  const repo = gitRepo(t, 'payments', { 'src/app.js': 'export const app = 1;\n', '.backchannel.json': '{ "ship": "pr" }\n' });
  connector(t, ['--backend', 'claude-code', '--write', '--no-approve', '--i-trust-this-team'], { cwd: repo.dir, env });
  await until(async () => (await h.ok(`${prefix(maya)}/agents`, maya.token)).find((a) => a.id === 'maya-claude' && a.online));

  const viaRepo = await ask(h, steve, 'maya-claude', 'EDIT src/refunds.js');
  const short = viaRepo.threadId.slice(0, 8);
  assert.match(viaRepo.text, new RegExp(`Changes are on branch \`backchannel/maya-claude-${short}\` in payments .*It wasn't pushed \\(the repo has no remote\\), so there's no pull request: maya reviews and merges it\\.`));
  assert.equal(gh.calls().length, 0);

  // The owner's own clone says branch: that wins over the committed file.
  repo.git('config', 'backchannel.ship', 'branch');
  const viaClone = await ask(h, steve, 'maya-claude', 'EDIT src/other.js');
  assert.match(viaClone.text, new RegExp(`Changes are on branch \`backchannel/${viaClone.threadId.slice(0, 8)}\` in payments .*Nothing was pushed: maya reviews and merges it\\.`));
});

test('--ship takes branch or pr, and pr needs --write', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya');
  const { env } = signedIn(t, h, maya);
  const repo = gitRepo(t);
  for (const [args, said] of [[['--ship', 'merge'], /--ship is branch or pr \(got "merge"\)/], [['--ship', 'pr', '--no-approve'], /--ship pr is for agents that make changes: add --write/]]) {
    const c = connector(t, ['--backend', 'claude-code', ...args], { cwd: repo.dir, env });
    const [code] = await once(c.child, 'exit');
    assert.equal(code, 1);
    assert.match(c.out(), said);
  }
});
