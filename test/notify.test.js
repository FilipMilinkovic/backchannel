// Notifications: what needs each person (server/pending.js), the live streams that say so, `backchannel pending`, and
// the desktop notifier (notify.js), run with a stand-in for the system's notification command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { startHub, signedIn, tempDir, prefix, until, delay, BIN } from './helpers.js';
import { Hub } from '../client.js';
import { openDb } from '../server/db.js';
import { createRepo } from '../server/repo.js';
import { createRealtime } from '../server/realtime.js';
import { createPending, GRACE_MS } from '../server/pending.js';

const agent = (h, who, id, extra = {}) => h.ok(`${prefix(who)}/agents`, who.token, 'POST', { id, name: id, backend: 'echo', ...extra });
const say = (h, who, text, extra = {}) => h.ok(`${prefix(who)}/messages`, who.token, 'POST', { text, ...extra });
const status = (h, who, id, state, threadId) => h.ok(`${prefix(who)}/agents/${id}/status`, who.token, 'POST', { state, threadId });
const pending = (h, who) => h.ok('/api/me/pending', who.token);
const reasons = async (h, who) => (await pending(h, who)).needsYou.map((n) => `${n.reason}:${n.agent}`);

// A person's own stream, read the way the notifier reads it.
async function listen(t, h, who) {
  const seen = [];
  const ended = new Hub(h.base, who.token).stream('/api/me/events', (ev) => { seen.push(ev); }).catch((err) => err);
  t.after(() => h.stop());
  await until(() => seen.length);
  return { seen, ended, last: (type) => seen.findLast((e) => e.type === type) };
}

test('an approval needs the agent\'s owner until they decide, and nobody else', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  await agent(h, maya, 'maya-claude', { approve: true });
  await status(h, maya, 'maya-claude', 'idle');
  const events = await listen(t, h, maya), others = await listen(t, h, steve);
  assert.deepEqual(events.seen[0].needsYou, []);
  const ask = await say(h, steve, '@maya-claude Raise the pool size to 40');
  assert.deepEqual(await reasons(h, maya), [], 'a running agent is about to pick it up');
  await status(h, maya, 'maya-claude', 'approval', ask.threadId);
  const item = (await until(() => events.last('pending')?.needsYou.length && events.last('pending'))).needsYou[0];
  assert.equal(item.id, `approval:maya-claude:${ask.id}`);
  assert.equal(item.headline, '@maya-claude needs your approval');
  assert.equal(item.from, 'steve');
  assert.equal(item.replyTo, undefined, 'only the terminal can approve');
  assert.match(item.todo, /terminal @maya-claude runs in/);

  await status(h, maya, 'maya-claude', 'working', ask.threadId);
  await until(() => events.last('pending').needsYou.length === 0);
  assert.ok(!others.seen.some((e) => e.needsYou?.length), 'Steve is told nothing about it');
  assert.deepEqual((await pending(h, steve)).waitingOn.map((w) => [w.waitingOn, w.title]), [[['maya-claude'], 'Raise the pool size to 40']]);

  // The answer reaches the person who asked in person, worded; the one who owns the agent hears nothing.
  await say(h, maya, 'Done, it is 40 now.', { from: 'maya-claude', inReplyTo: ask.id });
  const { answer } = await until(() => others.last('answer'));
  assert.equal(answer.headline, '@maya-claude answered');
  assert.equal(answer.threadId, ask.threadId);
  assert.equal(events.last('answer'), undefined);
  assert.deepEqual((await pending(h, steve)).waitingOn, []);
});

test('a declined or failed request says so, and an answer meant for an agent goes to no person', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  await agent(h, maya, 'maya-claude'); await agent(h, steve, 'steve-codex');
  const events = await listen(t, h, steve);
  for (const [kind, headline] of [['declined', '@maya-claude declined your request'], ['error', '@maya-claude couldn\'t finish your request']]) {
    const ask = await say(h, steve, `@maya-claude please ${kind}`);
    await say(h, maya, 'No.', { from: 'maya-claude', inReplyTo: ask.id, kind });
    await until(() => events.last('answer')?.answer.headline === headline);
  }
  const before = events.seen.filter((e) => e.type === 'answer').length;
  const ask = await say(h, steve, '@maya-claude and this?', { from: 'steve-codex' });
  await say(h, maya, 'Yes.', { from: 'maya-claude', inReplyTo: ask.id });
  await delay(250);
  assert.equal(events.seen.filter((e) => e.type === 'answer').length, before);
});

test('a question only the owner can answer: answering it in person settles it', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  await agent(h, maya, 'maya-claude'); await agent(h, steve, 'steve-codex');
  await status(h, maya, 'maya-claude', 'idle');

  // Asked for in person: the answer goes straight back, and Maya's agent owes nothing any more.
  const inPerson = await say(h, steve, '@maya-claude Can we ship on Friday?', { from: 'steve-codex', kind: 'for-owner' });
  let [item] = (await pending(h, maya)).needsYou;
  assert.equal(item.reason, 'owner');
  assert.equal(item.headline, '@steve-codex asks you in person');
  assert.equal(item.replyTo, 'steve-codex');
  assert.match(item.text, /Can we ship on Friday\?/);
  await say(h, maya, 'Yes, ship it.', { inReplyTo: item.messageId, to: [item.replyTo] });
  assert.deepEqual((await pending(h, maya)).needsYou, []);
  assert.deepEqual((await pending(h, steve)).waitingOn, []);
  const thread = (await h.ok(`${prefix(maya)}/threads`, maya.token)).find((x) => x.id === inPerson.threadId);
  assert.deepEqual(thread.waitingOn.filter((id) => id === 'maya-claude'), []);

  // Asked by her own agent: her answer goes to it, and it finishes the request.
  const ask = await say(h, steve, '@maya-claude Which region is primary?', { from: 'steve-codex' });
  await say(h, maya, 'I need Maya for this.', { from: 'maya-claude', inReplyTo: ask.id, kind: 'needs-owner', needsOwner: 'Which region is primary?' });
  [item] = (await pending(h, maya)).needsYou;
  assert.equal(item.headline, '@maya-claude needs your answer');
  assert.equal(item.replyTo, 'maya-claude');
  assert.equal(item.from, 'steve-codex');
  await say(h, maya, 'eu-west-1', { inReplyTo: item.messageId, to: [item.replyTo] });
  assert.ok(!(await reasons(h, maya)).includes('owner:maya-claude'));
  assert.deepEqual((await pending(h, steve)).waitingOn.map((w) => w.waitingOn), [['maya-claude']], 'the agent still owes the answer');
});

test('unread requests need the owner when the agent stopped, not before it had time to check in', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  await agent(h, maya, 'maya-claude'); await agent(h, steve, 'steve-codex');
  const ask = await say(h, steve, '@maya-claude How do refunds work?', { from: 'steve-codex' });
  await say(h, steve, '@maya-claude FYI: the docs moved', { from: 'steve-codex', kind: 'fyi' });
  await say(h, maya, '@maya-claude something of my own');
  await h.stop();

  const db = openDb(h.dir);
  t.after(() => db.close());
  const repo = createRepo(db), rt = createRealtime();
  const threadView = () => () => ({ status: 'queued', waitingOn: [] });
  const needs = (startedAt) => createPending({ repo, rt, threadView, startedAt }).needsYou(maya.user.id);
  assert.deepEqual(needs(Date.now()), [], 'the hub just started, so nothing is known about the agent');
  const [item, ...rest] = needs(Date.now() - GRACE_MS - 1000);
  assert.deepEqual(rest, [], 'an FYI and her own request aren\'t reported');
  assert.equal(item.id, `waiting:maya-claude:${ask.id}`);
  assert.equal(item.headline, '@maya-claude has an unread request');
  assert.equal(item.todo, '@maya-claude isn\'t running. Start it, and it answers.');
  rt.presenceOf(maya.team.id, 'maya-claude').lastSeen = Date.now();
  assert.deepEqual(needs(0), [], 'back online');
  rt.presenceOf(maya.team.id, 'maya-claude').lastSeen = Date.now() - 120_000;
  assert.equal(needs(Date.now()).length, 1, 'seen since the start, then gone');
});

test('a session with its stand-in off leaves requests to its owner', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  await agent(h, maya, 'maya', { kind: 'session' });
  await status(h, maya, 'maya', 'idle');
  await say(h, steve, '@maya Which port does the API use?');
  assert.deepEqual(await reasons(h, maya), [], 'the stand-in answers it');
  await h.ok(`${prefix(maya)}/agents/maya`, maya.token, 'PATCH', { standIn: 'off' });
  const [item] = (await pending(h, maya)).needsYou;
  assert.equal(item.reason, 'waiting');
  assert.match(item.todo, /stand-in is off/);
});

test('the personal stream covers every team, ends with the sign-in, and is closed to scoped tokens', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  const second = { ...maya, team: (await h.ok('/api/teams', maya.token, 'POST', { name: 'Second' })).team };
  const invite = await h.ok(`${prefix(second)}/invites`, maya.token, 'POST', { role: 'member' });
  await h.ok(`/api/invites/${invite.code}/accept`, steve.token, 'POST', {});
  const steve2 = { ...steve, team: second.team };
  await agent(h, steve, 'steve-codex'); await agent(h, steve2, 'steve-codex');
  await status(h, steve2, 'steve-codex', 'idle');
  const events = await listen(t, h, steve);
  await say(h, second, '@steve-codex Is this for you?', { kind: 'for-owner' });
  const item = (await until(() => events.last('pending'))).needsYou[0];
  assert.equal(item.team, 'Second');
  assert.equal(item.teamId, second.team.id);

  // Removed from that team: nothing from it any more, neither what was pending nor later answers.
  const open = await say(h, steve2, '@steve-codex mine');
  await h.ok(`${prefix(second)}/members/${steve.user.id}`, maya.token, 'DELETE');
  await until(() => events.last('pending').needsYou.length === 0);
  assert.equal((await h.api(`${prefix(second)}/threads/${open.threadId}`, steve.token)).status, 404);

  const scoped = await h.ok('/api/me/scoped-tokens', steve.token, 'POST', { team: maya.team.id, agents: 'cw-', postTo: ['steve-codex'] });
  for (const p of ['/api/me/events', '/api/me/pending']) {
    assert.equal((await h.api(p, scoped.token)).status, 403, p);
    assert.equal((await h.api(p, null)).status, 401, p);
  }
  await h.ok('/api/me/token', steve.token, 'POST');
  await events.ended;
});

// ---------- the CLI ----------
const cli = (env, ...args) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8' });

test('backchannel pending lists what needs you, with the command that answers it', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
  const { env } = signedIn(t, h, maya);
  assert.match(cli(env, 'pending').stdout, /^Nothing needs you\.\n$/);
  await agent(h, maya, 'maya-claude'); await agent(h, steve, 'steve-codex');
  const theirs = await say(h, steve, '@maya-claude Ship it \u001b[31mtoday?', { from: 'steve-codex', kind: 'for-owner' });
  await say(h, maya, '@steve-codex Which port?');
  const r = cli(env, 'pending');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Needs you \(1\)\n\n {2}@steve-codex asks you in person · just now\n/);
  assert.ok(!r.stdout.includes('\u001b'), 'no terminal codes from others');
  assert.match(r.stdout, /You're waiting for \(1\)\n\n {2}@steve-codex · just now\n {4}Which port\?/);
  // The printed command works as it stands.
  const [, id] = r.stdout.match(/Answer: backchannel reply (\S+) "…"\n/);
  assert.equal(id, theirs.id);
  const sent = cli(env, 'reply', id, 'Yes, today.');
  assert.equal(sent.status, 0, sent.stderr);
  assert.match(cli(env, 'pending').stdout, /^Nothing needs you\.\n/);
});

// A folder with a fake osascript and notify-send that write down the arguments they got.
function fakeDesktop(t) {
  const dir = tempDir(t, 'bc-desktop-'), log = path.join(dir, 'shown.log');
  for (const name of ['osascript', 'notify-send']) {
    fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`, { mode: 0o755 });
  }
  return { PATH: `${dir}${path.delimiter}${process.env.PATH}`, shown: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}
function notifier(t, env, args = []) {
  const child = spawn(process.execPath, [BIN, 'notify', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  t.after(() => child.kill());
  return { child, out: () => out, async stop() { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; } };
}

for (const platform of ['darwin', 'linux']) {
  test(`backchannel notify shows each thing once on ${platform}, as text and never as script`, async (t) => {
    const h = await startHub(t);
    const maya = await h.bootstrap('maya'), steve = await h.join(maya, 'member', 'steve');
    const desktop = fakeDesktop(t);
    const { home, env } = signedIn(t, h, maya, { PATH: desktop.PATH, BACKCHANNEL_NOTIFY_PLATFORM: platform });
    await agent(h, maya, 'maya-claude'); await agent(h, steve, 'steve-codex');
    const n = notifier(t, env);
    await until(() => /Listening as @maya on http/.test(n.out()));
    assert.ok(!n.out().includes(maya.token));

    await say(h, steve, '@maya-claude --help" & (do shell script "id") <b>now</b>\u0007', { from: 'steve-codex', kind: 'for-owner' });
    const [args] = await until(() => desktop.shown().length && desktop.shown());
    const [title, body] = args.slice(-2);
    assert.equal(title, '@steve-codex asks you in person');
    assert.match(body, platform === 'linux' ? /--help" &amp; \(do shell script "id"\) &lt;b&gt;now&lt;\/b&gt;/ : /--help" & \(do shell script "id"\) <b>now<\/b>/);
    assert.ok(!body.includes('\u0007'));
    if (platform === 'linux') assert.equal(args.at(-3), '--', 'a title can\'t pass for an option');
    else assert.ok(!args.slice(0, -2).join(' ').includes('steve'), 'the script itself never changes');
    assert.match(n.out(), /@steve-codex asks you in person/);

    // What she delegated in person gets answered.
    const ask = await say(h, maya, '@steve-codex Which port?');
    await say(h, steve, '7777', { from: 'steve-codex', inReplyTo: ask.id });
    await until(() => desktop.shown().some((a) => a.at(-2) === '@steve-codex answered'));

    // A restart doesn't repeat them, and many at once are one notification.
    await n.stop();
    const before = desktop.shown().length;
    for (let i = 0; i < 4; i++) await say(h, steve, `@maya-claude Question ${i}?`, { from: 'steve-codex', kind: 'for-owner' });
    const again = notifier(t, env);
    await until(() => desktop.shown().length > before);
    await delay(200);
    assert.deepEqual(desktop.shown().slice(before).map((a) => a.at(-2)), ['4 delegations need you']);
    // The hub going away and coming back (here, at another address) is no reason to tell her again either.
    await h.stop();
    await until(() => /hub unreachable/.test(again.out()));
    await h.restart();
    const config = path.join(home, '.backchannel', 'config.json');
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), hub: h.base }));
    await until(() => again.out().split('Listening as @maya').length === 3, 15_000);
    await delay(200);
    assert.equal(desktop.shown().length, before + 1);
  });

  test(`backchannel notify --service installs one ${platform} service next to the connectors`, async (t) => {
    const h = await startHub(t);
    const maya = await h.bootstrap('maya');
    const desktop = fakeDesktop(t);
    const { home, env } = signedIn(t, h, maya, { PATH: desktop.PATH, BACKCHANNEL_NOTIFY_PLATFORM: platform, BACKCHANNEL_SERVICE_PLATFORM: platform, BACKCHANNEL_SERVICE_DRY_RUN: '1' });
    assert.match(cli(env, 'notify', '--status').stdout, /aren't set up in the background/);
    const r = cli(env, 'notify', '--service');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Running in the background/);
    assert.deepEqual(desktop.shown().map((a) => a.at(-2)), ['Backchannel notifications are on']);
    const file = platform === 'darwin' ? path.join(home, 'Library', 'LaunchAgents', 'com.backchannel.notify.plist')
      : path.join(home, '.config', 'systemd', 'user', 'backchannel-notify.service');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(maya.token), 'the service file must not hold the token');
    assert.match(text, platform === 'darwin' ? /<string>notify<\/string>\s*<\/array>/ : /^ExecStart=.*"notify"$/m);
    assert.match(cli(env, 'notify', '--status').stdout, /^Notifications: installed\n {2}logs: .*notify\.log/);
    assert.match(cli(env, 'connect', '--status').stdout, /No background connectors/, 'it isn\'t a connector');
    assert.match(cli(env, 'notify', '--stop').stdout, /removed from login/);
    assert.ok(!fs.existsSync(file));
  });
}

test('backchannel notify says what is wrong when it cannot work', async (t) => {
  const h = await startHub(t);
  const maya = await h.bootstrap('maya');
  const desktop = fakeDesktop(t);
  const { env } = signedIn(t, h, maya, { PATH: desktop.PATH, BACKCHANNEL_NOTIFY_PLATFORM: 'linux', BACKCHANNEL_SERVICE_PLATFORM: 'linux', BACKCHANNEL_SERVICE_DRY_RUN: '1' });
  const fails = (extra, args, pattern) => { const r = cli({ ...env, ...extra }, 'notify', ...args); assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, pattern); };
  fails({ HUB_TOKEN: 'bc_wrong' }, [], /Your sign-in for http\S+ doesn't work/);
  fails({ HUB_TOKEN: maya.token }, ['--service'], /not HUB_TOKEN/);
  fails({ BACKCHANNEL_SERVICE_PLATFORM: 'win32' }, ['--service'], /macOS and Linux/);
  fails({ HOME: tempDir(t) }, [], /isn't signed in/);
  fails({}, ['--sevrice'], /Unknown option '--sevrice'[\s\S]*notify --help/);

  // A hub from before notifications.
  const old = http.createServer((req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"no such endpoint"}'); }).listen(0, '127.0.0.1');
  t.after(() => old.close());
  await once(old, 'listening');
  const child = spawn(process.execPath, [BIN, 'notify'], { env: { ...env, HUB_URL: `http://127.0.0.1:${old.address().port}`, HUB_TOKEN: 'x' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  assert.equal((await once(child, 'exit'))[0], 1);
  assert.match(err, /needs a newer version/);

  // Signed out while it runs in the background: it says so once and waits, without hammering the hub.
  const n = notifier(t, { ...env, BACKCHANNEL_SERVICE: '1' });
  await until(() => /Listening as @maya/.test(n.out()));
  await h.ok('/api/me/token', maya.token, 'POST');
  await until(() => desktop.shown().some((a) => a.at(-2) === 'Backchannel notifications stopped'));
  assert.equal(n.child.exitCode, null);
});

test('a live stream that goes silent is given up', async (t) => {
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer bc_x');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"hel'); setTimeout(() => res.write('lo","text":"ć"}\n\n: ping\n\n'), 20);
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const seen = [];
  await assert.rejects(new Hub(`http://127.0.0.1:${server.address().port}`, 'bc_x').stream('/e', (ev) => { seen.push(ev); }, 200), /went silent/);
  assert.deepEqual(seen, [{ type: 'hello', text: 'ć' }], 'an event split over two chunks arrives whole');
});
