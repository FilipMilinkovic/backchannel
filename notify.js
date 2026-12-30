#!/usr/bin/env node
// Desktop notifications for the delegations that need you, in any of your teams, without a browser open:
//   backchannel notify                              (in this terminal; Ctrl-C stops it)
//   backchannel notify --service | --status | --stop   (in the background, from login on)
//   backchannel notify --wake | --no-wake           (also wake an idle Claude Code session; hooks/wake-hook.js)
// It follows the hub's live stream (GET /api/me/events); what needs you, and how it's worded, is decided there
// (server/pending.js). Asks for nothing, answers nothing and changes nothing on the hub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hubFromEnv, loadConfig, writeJson, NEEDS_FILE } from './client.js';
import { printable } from './safety.js';
import * as service from './service.js';
import { setWake, wakeState } from './setup.js';

const USAGE = `usage: backchannel notify [--service | --wake | --no-wake | --status | --stop]
  Shows a desktop notification when a delegation needs you: an agent of yours asks for approval, someone needs your
  answer, or a request sits unread because your agent isn't running. Also when something you delegated in person is
  answered. Runs until you stop it.
  --service runs it in the background (launchd on macOS, systemd on Linux) and starts it at login. --status tells
  whether it's running; --stop removes it.
  --wake does the same, and also wakes an idle Claude Code session on this computer, so Claude can tell you what's
  waiting and prepare an answer. It never answers or approves for you. Each wake-up uses some of your Claude usage: at
  most one every five minutes. --no-wake turns only that off.
  What needs you right now: backchannel pending`;
const die = (msg) => { console.error(msg); process.exit(1); };
let opt;
try {
  opt = parseArgs({ options: { service: { type: 'boolean' }, status: { type: 'boolean' }, stop: { type: 'boolean' }, wake: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, allowNegative: true }).values;
} catch (err) { die(`${err.message}\nSee: backchannel notify --help`); }
if (opt.help) { console.log(USAGE); process.exit(0); }

const SERVICE = process.env.BACKCHANNEL_SERVICE === '1';
const say = (line) => console.log(SERVICE ? `${new Date().toISOString()} ${line}` : line);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tilde = (p) => p.replace(os.homedir(), '~');

if (opt.status) {
  const s = service.describe(service.NOTIFIER);
  if (!s) console.log('Notifications aren\'t set up in the background. Turn them on with: backchannel notify --service');
  else console.log(`Notifications: ${s.running === null ? 'installed' : s.running ? `running${s.pid ? ` (pid ${s.pid})` : ''}` : 'stopped'}\n  logs: ${tilde(s.log)}`);
  const wake = wakeState();
  if (wake.on) console.log(`Waking Claude Code: ${!wake.ok ? `${wake.problem}. Run: backchannel setup` : s ? 'on' : 'waits for the notifier. Start it with: backchannel notify --wake'}`);
  else if (s) console.log('Waking Claude Code: off. Turn it on with: backchannel notify --wake');
  process.exit(0);
}
if (opt.wake === false) {
  if (!wakeState().on) console.log('Waking Claude Code was already off.');
  else if (!setWake(false)) process.exit(1);
  process.exit(0);
}
if (opt.stop) {
  if (wakeState().on) setWake(false); // it has nothing to listen to without the notifier
  console.log(service.uninstall(service.NOTIFIER) ? 'Stopped, and removed from login.' : 'Notifications weren\'t running in the background.');
  process.exit(0);
}

// ---------- showing one ----------
// Titles and texts come from other people: they're passed as arguments, never put into a script, and lose anything a
// terminal or a notification would act on.
const line = (s) => printable(String(s).replace(/\s+/g, ' ')).trim();
const markup = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); // Linux desktops read some HTML
// Tests pick the platform, so nothing reaches a real screen.
const platform = process.env.BACKCHANNEL_NOTIFY_PLATFORM || process.platform;
const COMMANDS = {
  darwin: (title, body) => ['osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body]],
  linux: (title, body) => ['notify-send', ['--app-name=Backchannel', '--', title, markup(body)]],
};
let complained = false;
function show(title, ...lines) {
  const [head, ...rest] = [title, ...lines].filter(Boolean).map(line);
  say([head, ...rest].join('\n  '));
  if (!COMMANDS[platform]) { if (!SERVICE) process.stdout.write('\x07'); return Promise.resolve(); }
  const [cmd, args] = COMMANDS[platform](head, rest.join('\n'));
  return new Promise((resolve) => {
    const complain = (why) => { if (!complained) { complained = true; say(`Couldn't show a desktop notification (${why}); they're listed here instead.`); } resolve(); };
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => complain(e.code === 'ENOENT' ? `${cmd} isn't installed` : e.message));
    child.on('close', (code) => (code === 0 ? resolve() : complain(err.trim() || `${cmd} exited with ${code}`)));
  });
}

// ---------- telling each thing once ----------
const TOLD = path.join(os.homedir(), '.backchannel', 'notified.json');
const MAX_AT_ONCE = 3;
// The ids nobody was told about yet; remembers them. In a file, so a restart doesn't repeat everything.
function unheard(ids) {
  let told = [];
  try { told = JSON.parse(fs.readFileSync(TOLD, 'utf8')); } catch {}
  if (!Array.isArray(told)) told = [];
  const fresh = ids.filter((id) => !told.includes(id));
  if (fresh.length) {
    try {
      fs.mkdirSync(path.dirname(TOLD), { recursive: true, mode: 0o700 });
      fs.writeFileSync(TOLD, JSON.stringify([...told, ...fresh].slice(-500)), { mode: 0o600 });
    } catch (err) { say(`can't save ${tilde(TOLD)}: ${err.message}`); }
  }
  return fresh;
}

// For the wake-up hook, which waits beside idle Claude Code sessions and has no connection of its own. Only the background
// notifier writes it, so one opened and closed in a terminal can't leave it pointing at a process that's gone.
const noteNeeds = (needsYou) => { if (SERVICE) writeJson(NEEDS_FILE, { pid: process.pid, needsYou }); };

async function onEvent(ev) {
  if (ev.type === 'answer' && unheard([ev.answer.id]).length) return show(ev.answer.headline, ev.answer.title);
  if (!ev.needsYou) return;
  noteNeeds(ev.needsYou);
  const fresh = new Set(unheard(ev.needsYou.map((n) => n.id)));
  const items = ev.needsYou.filter((n) => fresh.has(n.id));
  if (items.length > MAX_AT_ONCE) return show(`${items.length} delegations need you`, 'See them with: backchannel pending');
  for (const n of items) await show(n.headline, n.title, n.todo);
}

// ---------- running ----------
let hub = hubFromEnv();
const SIGN_IN = 'Create a sign-in command on your hub\'s Connect page and run it.';
const NOT_SIGNED_IN = `This computer isn't signed in. ${SIGN_IN}`;

if (opt.service || opt.wake) {
  if (!service.supported()) die('Background notifications run on macOS and Linux. Here, keep `backchannel notify` open in a terminal.');
  // npx runs from a cache it may clear at any time, and the service would break without warning.
  if (fileURLToPath(import.meta.url).split(path.sep).includes('_npx')) die('Not from an npx run: npx may delete these files later. Install the command first, with the setup command on your hub\'s Connect page.');
  if (process.env.HUB_TOKEN) die('Background notifications use this computer\'s saved sign-in, not HUB_TOKEN. Unset HUB_TOKEN, and sign in with `backchannel login` if you haven\'t.');
  if (!loadConfig().token) die(NOT_SIGNED_IN);
  if (opt.wake && !wakeState().claude) die('Claude Code isn\'t installed on this computer, so there\'s nothing to wake. For desktop notifications only: backchannel notify --service');
  try {
    hub = hubFromEnv({ url: loadConfig().hub });
    await hub.req('GET', '/api/me/pending');
    const { log } = service.install({ id: service.NOTIFIER, cwd: os.homedir() });
    await show('Backchannel notifications are on', 'You\'ll hear when a delegation needs you.');
    console.log(`\nRunning in the background, and from now on whenever you log in.
  Didn't see a notification just now? Allow them for ${platform === 'darwin' ? 'Script Editor in System Settings → Notifications (macOS shows them under that name)' : 'your desktop, and check that notify-send is installed'}.
  Logs: ${tilde(log)}
  Check on it: backchannel notify --status    Stop it: backchannel notify --stop`);
    if (opt.wake) {
      console.log('');
      if (!setWake(true)) process.exit(1);
      console.log(`  Claude Code wakes up in the session you used last, if it's still open and idle, and tells you what needs you.
  Each time uses some of your Claude usage: at most once every five minutes. Turn it off: backchannel notify --no-wake`);
    }
    process.exit(0);
  } catch (err) { die(problem(err)); }
}

function problem(err) {
  if (err.status === 401) return `Your sign-in for ${hub.url} doesn't work. ${SIGN_IN}`;
  if (err.status === 404) return `The hub at ${hub.url} doesn't have notifications yet; it needs a newer version.`;
  return err.message;
}

if (!hub.token) die(NOT_SIGNED_IN);
let connected = false, backoff = 1000;
noteNeeds([]); // the last run may have left a list behind
for (;;) {
  try {
    await hub.stream('/api/me/events', async (ev) => {
      if (ev.type === 'hello') { if (!connected) say(`Listening as @${ev.user.handle} on ${hub.url}.${SERVICE ? '' : ' Ctrl-C stops it.'}`); connected = true; backoff = 1000; }
      await onEvent(ev);
    }).finally(() => noteNeeds([])); // what's settled while disconnected goes unheard, so nobody is woken for it
  } catch (err) {
    // Trying again can't fix these. In a terminal, say so and stop.
    if ([401, 403, 404].includes(err.status)) {
      if (!SERVICE) die(problem(err));
      // In the background, tell the person once and wait: for another sign-in, or for the hub to be updated.
      if (err.status === 401) await show('Backchannel notifications stopped', 'This computer was signed out. Sign it in again from the hub\'s Connect page.');
      else say(problem(err));
      const was = hub.token;
      do { await sleep(60_000); hub = hubFromEnv(); } while (err.status === 401 && hub.token === was);
      connected = false;
      continue;
    }
    if (connected) say(`hub unreachable (${err.message}), retrying…`);
    connected = false;
  }
  await sleep(backoff);
  backoff = Math.min(backoff * 2, 30_000);
  hub = hubFromEnv(); // this computer may have been signed in again meanwhile, or to another hub
}
