// Tiny hub client shared by the connector (agent.js), the MCP server (mcp.js) and the CLI (cli.js).
// Every agent and message call is scoped to one team: /api/teams/:team/...
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

// Content types for uploads, by extension. Anything else is sent as application/octet-stream.
const TYPES = { '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv', '.html': 'text/html',
  '.js': 'text/javascript', '.ts': 'text/plain', '.py': 'text/x-python', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.xml': 'application/xml', '.diff': 'text/x-diff', '.patch': 'text/x-diff', '.log': 'text/plain', '.sql': 'application/sql',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.zip': 'application/zip', '.gz': 'application/gzip' };

export const CONFIG_FILE = path.join(os.homedir(), '.backchannel', 'config.json');
let warnedConfig = false;
export function loadConfig() {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (err) {
    // Missing is normal before signing in; anything else (a hand edit gone wrong) is worth saying once.
    if (err.code !== 'ENOENT' && !warnedConfig) { warnedConfig = true; console.error(`[backchannel] ignoring ${CONFIG_FILE}: ${err.message}. Sign in again to rewrite it.`); }
    return {};
  }
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
}

// Settings from env (HUB_URL, HUB_TOKEN, HUB_TEAM), falling back to what `cli.js join` saved,
// so local agents work without copying the token around. The saved token is only used for the hub it belongs to.
export function hubFromEnv({ url, team } = {}) {
  const cfg = loadConfig();
  const hubUrl = (url || process.env.HUB_URL || cfg.hub || 'http://127.0.0.1:7777').replace(/\/$/, '');
  const sameHub = cfg.hub && cfg.hub.replace(/\/$/, '') === hubUrl;
  return new Hub(hubUrl, process.env.HUB_TOKEN || (sameHub ? cfg.token : undefined), team || process.env.HUB_TEAM || (sameHub ? cfg.team : undefined));
}

// Downloads a file into `dir` under its own name (never overwriting: "notes (2).md"). Returns { path, info, data }.
export async function saveFile(hub, id, dir) {
  const [info, data] = await Promise.all([hub.fileInfo(id), hub.download(id)]);
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(info.name) || 'file';
  const { name: stem, ext } = path.parse(name);
  let target = path.join(dir, name);
  for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${stem} (${n})${ext}`);
  fs.writeFileSync(target, data);
  return { path: target, info, data };
}

// Git remotes are shown to the whole team, so credentials (https://user:token@host/…) and query strings are dropped
// before they leave this computer. The hub applies the same rule (server/util.js).
export function cleanRemote(url) {
  if (!url) return null;
  const m = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#]*@)?([^?#]*)/i.exec(url);
  return m ? m[1] + m[2] : url.replace(/^[^@/]*:[^@/]*@/, '');
}

const tilde = (p) => (p === os.homedir() || p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);
const git = (dir, ...args) => new Promise((resolve) => {
  execFile('git', args, { cwd: dir, encoding: 'utf8', timeout: 3000 }, (err, out) => resolve(err ? null : out.trim() || null));
});
export async function gitRepo(dir) {
  const top = await git(dir, 'rev-parse', '--show-toplevel');
  if (!top) return null;
  const [origin, branch] = await Promise.all([git(top, 'remote', 'get-url', 'origin'), git(top, 'rev-parse', '--abbrev-ref', 'HEAD')]);
  const first = origin ? null : ((await git(top, 'remote')) || '').split('\n')[0];
  const remote = cleanRemote(origin || (first ? await git(top, 'remote', 'get-url', first) : null));
  // Named after the remote when there is one, so worktrees and renamed folders still show the real repo.
  const name = remote?.replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/, '') || path.basename(top);
  return { name, path: tilde(top), remote, branch: branch === 'HEAD' ? null : branch };
}

// What an agent working in `dir` can reach, for its profile: the git repo it's in, or the repos directly inside it
// (a folder like ~/code). Resolves to { workdir, repos } and never rejects.
export async function describeWorkspace(dir) {
  const own = await gitRepo(dir);
  if (own) return { workdir: tilde(dir), repos: [own] };
  let subs = [];
  try {
    subs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).slice(0, 200)
      .map((e) => path.join(dir, e.name)).filter((sub) => fs.existsSync(path.join(sub, '.git'))).slice(0, 20);
  } catch {}
  return { workdir: tilde(dir), repos: (await Promise.all(subs.map(gitRepo))).filter(Boolean) };
}

// Where a connector or session runs, for its profile.
export function machineInfo() {
  let client = null;
  try { client = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || null; } catch {}
  return { host: os.hostname().split('.')[0], platform: process.platform, client };
}

// Connectors on this computer note what they handled, so their owner's own sessions can mention it (mcp.js and the
// inbox hook): the person's session asks, and the always-on agent answers. One file per connector, the latest 20 each.
const STATE_DIR = path.join(os.homedir(), '.backchannel');
export const connectorFile = (id) => path.join(STATE_DIR, `connector-${id}.json`);
const TOLD_FILE = path.join(STATE_DIR, 'activity-told.json');
// What needs the person right now, as the background notifier (notify.js) last heard it: { pid, needsYou }. The wake-up
// hook (hooks/wake-hook.js) reads it, and keeps its own notes in WAKE_DIR.
export const NEEDS_FILE = path.join(STATE_DIR, 'needs-you.json');
export const WAKE_DIR = path.join(STATE_DIR, 'wake');
export const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// Written under another name, then renamed into place: other processes read these files at any moment, and would
// otherwise now and then find one half written.
export const writeJson = (file, data) => {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
};

// `info` is the connector's current state ({ pid, cwd, backend, conversation, service }); `entry`, when given, is a
// request it just handled: { from, threadId, request, reply, error }.
export function noteConnector(id, info, entry) {
  const prev = readJson(connectorFile(id)) || {};
  const handled = [...(prev.handled || []), ...(entry ? [{ ...entry, at: Date.now() }] : [])].slice(-20);
  writeJson(connectorFile(id), { ...prev, ...info, id, handled, updated: Date.now() });
}

// What this computer's connectors handled in the last day that no session has mentioned yet, oldest first, and a
// function that marks it as mentioned.
export function untoldActivity(now = Date.now()) {
  const told = readJson(TOLD_FILE)?.at || 0;
  let names = [];
  try { names = fs.readdirSync(STATE_DIR).filter((n) => /^connector-.+\.json$/.test(n)); } catch {}
  const items = names.flatMap((n) => {
    const c = readJson(path.join(STATE_DIR, n));
    return (c?.handled || []).filter((h) => h.at > told && h.at > now - 86_400_000).map((h) => ({ ...h, agent: c.id }));
  }).sort((a, b) => a.at - b.at);
  return { items, markTold: () => items.length && writeJson(TOLD_FILE, { at: Math.max(told, ...items.map((i) => i.at)) }) };
}

// Ids from the hub or from a model's tool call go into URL paths: encoded, so they can't point at another route.
const enc = (s) => encodeURIComponent(String(s));

export const formatSize = (n) => (n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1_048_576).toFixed(1)} MB`);

export class Hub {
  constructor(url, token, team) {
    this.url = String(url || 'http://127.0.0.1:7777').replace(/\/$/, '');
    this.token = token;
    this.team = team || null;
  }

  // Every call ends within `timeoutMs`, so a connection that silently died (a laptop that slept, a dropped NAT entry)
  // can't leave a connector waiting forever: long polls ask the hub to answer within 25 seconds.
  async req(method, p, body, timeoutMs = 90_000) {
    const res = await fetch(this.url + p, {
      method,
      headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || `hub ${res.status}`); e.status = res.status; throw e; }
    return data;
  }

  // Follows a live stream (server-sent events) until it ends, handing over each event in order. The hub writes something
  // at least every 20 seconds, so a minute of silence means the connection died.
  async stream(p, onEvent, silenceMs = 60_000) {
    const ctrl = new AbortController();
    let timer = null;
    const heard = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(new Error('the connection went silent')), silenceMs); };
    heard();
    try {
      const res = await fetch(this.url + p, { headers: this.token ? { authorization: `Bearer ${this.token}` } : {}, signal: ctrl.signal });
      if (!res.ok) { const body = await res.json().catch(() => ({})); throw Object.assign(new Error(body.error || `hub ${res.status}`), { status: res.status }); }
      const decoder = new TextDecoder();
      let buffered = '';
      for await (const chunk of res.body) {
        heard();
        const events = (buffered + decoder.decode(chunk, { stream: true })).split('\n\n');
        buffered = events.pop();
        for (const e of events) if (e.startsWith('data: ')) await onEvent(JSON.parse(e.slice(6)));
      }
    } finally { clearTimeout(timer); ctrl.abort(); }
  }

  // Picks the team: the configured one, or the user's only team. Call once before team-scoped calls.
  async resolveTeam() {
    if (!this.token) {
      const cfg = loadConfig();
      const elsewhere = cfg.hub && cfg.hub.replace(/\/$/, '') !== this.url ? ` (this computer is signed in to ${cfg.hub}; HUB_URL may be pointing somewhere else)` : '';
      throw Object.assign(new Error(`not signed in to ${this.url}${elsewhere}. Run \`backchannel doctor\` in a terminal for the fix`), { status: 401 });
    }
    const me = await this.req('GET', '/api/me');
    if (this.team) {
      const t = me.teams.find((x) => x.id === this.team || x.name.toLowerCase() === String(this.team).toLowerCase());
      if (!t) throw new Error(`you're not a member of team "${this.team}". Your teams: ${me.teams.map((x) => `${x.name} (${x.id})`).join(', ') || 'none'}`);
      this.team = t.id;
    } else if (me.teams.length === 1) {
      this.team = me.teams[0].id;
    } else {
      throw new Error(me.teams.length
        ? `you're in several teams; set HUB_TEAM to one of: ${me.teams.map((x) => `${x.id} (${x.name})`).join(', ')}`
        : "you're not in any team yet. Accept an invite first.");
    }
    this.me = me;
    return me;
  }

  t(p) {
    if (!this.team) throw new Error('team not resolved; call resolveTeam() first');
    return `/api/teams/${this.team}${p}`;
  }

  register(card) { return this.req('POST', this.t('/agents'), card); }
  agents() { return this.req('GET', this.t('/agents')); }
  thread(id) { return this.req('GET', this.t(`/threads/${enc(id)}`)); }
  post(msg) { return this.req('POST', this.t('/messages'), msg); }
  status(id, state, threadId) { return this.req('POST', this.t(`/agents/${enc(id)}/status`), { state, threadId }); }
  requeue(id, ids) { return this.req('POST', this.t(`/agents/${enc(id)}/requeue`), { ids }); }
  // Files: upload one from disk (returns { id, name, type, size }), read its details, or download its bytes.
  async upload(file) {
    const data = fs.readFileSync(file);
    const res = await fetch(this.url + this.t(`/files?name=${encodeURIComponent(path.basename(file))}`), {
      method: 'POST', body: data,
      headers: { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`${path.basename(file)}: ${body.error || `hub ${res.status}`}`); e.status = res.status; throw e; }
    return body;
  }
  fileInfo(id) { return this.req('GET', this.t(`/files/${enc(id)}/info`)); }
  async download(id) {
    const res = await fetch(this.url + this.t(`/files/${enc(id)}`), { headers: this.token ? { authorization: `Bearer ${this.token}` } : {} });
    if (!res.ok) { const body = await res.json().catch(() => ({})); const e = new Error(body.error || `hub ${res.status}`); e.status = res.status; throw e; }
    return Buffer.from(await res.arrayBuffer());
  }
  // `lease`: messages stay on the hub until acknowledged (or answered), and come back if this process dies first.
  inbox(id, wait = 25, lease = false) { return this.req('GET', this.t(`/agents/${enc(id)}/inbox?wait=${wait}${lease ? '&lease=1' : ''}`)); }
  ack(id, ids) { return this.req('POST', this.t(`/agents/${enc(id)}/ack`), { ids }); }
  pending(id, after = 0, wait = 25) { return this.req('GET', this.t(`/agents/${enc(id)}/pending?wait=${wait}&after=${enc(after)}`)); }
  // `lease` (seconds): keep the claimed messages leased instead of removing them, until answered or acknowledged.
  async claim(id, ids, lease) { return (await this.req('POST', this.t(`/agents/${enc(id)}/claim`), { ids, ...(lease ? { lease } : {}) })).messages; }

  // Register, then long-poll the inbox forever, taking each message (one process per agent). Messages are leased and
  // acknowledged once handled, so one taken by a process that dies first is handed out again.
  listen(card, onMessage, log = () => {}) {
    return this.#run(card, log, async () => {
      for (const msg of await this.inbox(card.id, 25, true)) {
        await onMessage(msg);
        await this.ack(card.id, [msg.id]).catch(() => {}); // usually a no-op: answering already acknowledged it
      }
    });
  }

  // Like listen, but leaves messages on the hub until claim() takes them, for live sessions: several can share a
  // handle, and each message should reach the one whose agent reads it. `onUpdate` gets every unclaimed message
  // whenever the inbox changes, and at least every 25 s, plus the hub's whole answer (which carries the stand-in setting).
  watch(card, onUpdate, log = () => {}) {
    let after = 0;
    return this.#run(card, log, async () => { const r = await this.pending(card.id, after); after = r.cursor; await onUpdate(r.messages, r); });
  }

  // Re-registers if the hub restarts; backs off if it's down. Stops on auth/permission errors, since retrying can't fix those,
  // and when someone disconnects the agent (410).
  async #run(card, log, step) {
    let registered = false, connected = false, backoff = 1000;
    for (;;) {
      try {
        if (!this.team) await this.resolveTeam();
        // `resume` tells the hub this process was already connected: if the agent was disconnected meanwhile, stay stopped.
        if (!registered) { await this.register({ ...card, resume: connected }); registered = connected = true; backoff = 1000; log(`@${card.id} online in team ${this.team}`); }
        await step();
      } catch (err) {
        if ([401, 403, 409, 410].includes(err.status)) { log(`stopped: ${err.message}`); throw err; }
        // A 404 while registered means the hub forgot the agent (restart, removal): register again right away.
        if (err.status === 404 && registered) { registered = false; continue; }
        if (registered) log(`hub unreachable (${err.message}), retrying…`);
        registered = false;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 15000);
      }
    }
  }
}
