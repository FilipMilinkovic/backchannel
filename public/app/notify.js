// What needs the signed-in person, in any of their teams: the list above the delegations, the counts in the rail and
// the tab title, and browser notifications for what's new while they're looking elsewhere. The hub decides what's on
// it and pushes every change (server/pending.js).
import { openDelegation } from './main.js';
import { S } from './state.js';
import { $, esc, glyph, rel, store } from './util.js';

const MAX_ROWS = 4;   // before "Show all"
const MAX_POPUPS = 3; // more at once become a single notification
const SETTLE_MS = 400;

// ---------- the list ----------
let showAll = false;
export const needOf = (threadId) => S.needsYou.find((n) => n.teamId === S.team && n.threadId === threadId);

export function renderNeeds() {
  const list = S.needsYou, n = list.length;
  $('countNeeds').textContent = n ? `${n} need${n === 1 ? 's' : ''} you` : '';
  document.title = n && S.me ? `(${n}) Backchannel` : 'Backchannel';
  $('needs').hidden = !n;
  if (!n) { showAll = false; $('needsRows').innerHTML = ''; return; }
  $('nNeeds').textContent = n;
  const rows = showAll ? list : list.slice(0, MAX_ROWS);
  // Rendering replaces the rows, so keep the keyboard where it was.
  const focused = document.activeElement?.dataset?.need;
  $('needsRows').innerHTML = rows.map((x) => `<li><button type="button" class="row" data-need="${esc(x.id)}" aria-current="${x.teamId === S.team && x.threadId === S.selected}">
      <span class="glyph">${glyph(x.reason === 'waiting' ? 'queued' : 'approval')}</span>
      <span class="title">${esc(x.headline)}</span>
      <span class="time num">${rel(x.since)}</span>
      <span class="route"><b>${esc(x.title)}</b> · from @${esc(x.from)}${S.teams.length > 1 ? ` in ${esc(x.team)}` : ''}</span>
    </button></li>`).join('')
    + (n > rows.length ? `<li class="more"><button class="btn ghost" type="button" data-action="needs-all">Show all ${n}</button></li>` : '');
  if (focused) $('needsRows').querySelector(`[data-need="${CSS.escape(focused)}"]`)?.focus();
  $('needsNotify').hidden = notifyState() !== 'off';
}
export function showAllNeeds() { showAll = true; renderNeeds(); }
export function openNeed(id) {
  const n = S.needsYou.find((x) => x.id === id);
  if (n) openDelegation(n.teamId, n.threadId, { focusReply: !!n.replyTo });
}

// ---------- browser notifications ----------
// 'on', 'off', 'blocked' (the person refused them for this site) or 'unsupported' (browsers offer them only over https
// and on localhost).
export function notifyState() {
  if (!('Notification' in window) || !window.isSecureContext) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return Notification.permission === 'granted' && store.get('bc.notify', 'off') === 'on' ? 'on' : 'off';
}
export async function toggleNotify() {
  if (notifyState() === 'on') store.set('bc.notify', 'off');
  else if (await Notification.requestPermission() === 'granted') {
    store.set('bc.notify', 'on');
    popup({ tag: 'bc-on', title: 'Notifications are on', body: 'You\'ll hear when a delegation needs you.' });
  }
  renderNeeds(); renderNotifySetting();
}
export function renderNotifySetting() {
  const state = notifyState();
  $('notifyBtn').hidden = state === 'blocked' || state === 'unsupported';
  $('notifyBtn').textContent = state === 'on' ? 'Turn off in this browser' : 'Turn on in this browser';
  $('notifyBtn').className = state === 'on' ? 'btn' : 'btn primary';
  $('notifyMsg').textContent = {
    on: 'On. They arrive while Backchannel is open in a tab, when you\'re looking at something else.',
    off: 'Off in this browser. They arrive while Backchannel is open in a tab.',
    blocked: 'Your browser blocks notifications from this site. Allow them in its site settings, then reload.',
    unsupported: 'This browser can\'t show notifications here: it needs https (or localhost). The command below works either way.',
  }[state];
}

const shown = new Map(); // id -> Notification, to take down ones that were dealt with
function popup({ tag, title, body, open }) {
  if (notifyState() !== 'on') return;
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => { window.focus(); n.close(); open?.(); };
    n.onclose = () => shown.delete(tag);
    shown.set(tag, n);
  } catch {} // Chrome on Android has the API, but only service workers may use it
}

// Ids this browser already told its person about, shared by its tabs. Returns the new ones and remembers them.
function unheard(ids) {
  let told = [];
  try { told = JSON.parse(store.get('bc.told', '[]')); } catch {}
  const fresh = ids.filter((id) => !told.includes(id));
  if (fresh.length) store.set('bc.told', JSON.stringify([...told, ...fresh].slice(-500)));
  return fresh;
}
const looking = () => document.visibilityState === 'visible' && document.hasFocus();
// The tab being looked at marks things as heard at once; the others wait a moment, so they stay quiet then.
const whenAway = (fn) => (looking() ? fn() : setTimeout(fn, SETTLE_MS));

export function setNeedsYou(list) {
  S.needsYou = list;
  for (const [id, n] of shown) if (/^(approval|owner|waiting):/.test(id) && !list.some((x) => x.id === id)) n.close();
  if (!list.length) return;
  whenAway(() => {
    const fresh = unheard(S.needsYou.map((x) => x.id));
    if (!fresh.length || looking()) return;
    const items = S.needsYou.filter((x) => fresh.includes(x.id));
    if (items.length > MAX_POPUPS) return popup({ tag: 'bc-many', title: `${items.length} delegations need you`, body: items.slice(0, 3).map((x) => x.title).join('\n') });
    for (const x of items) popup({ tag: x.id, title: x.headline, body: `${x.title}\n${x.todo}`, open: () => openNeed(x.id) });
  });
}

export function heardAnswer(a) {
  whenAway(() => {
    if (!unheard([a.id]).length || looking()) return;
    popup({ tag: a.id, title: a.headline, body: a.title, open: () => openDelegation(a.teamId, a.threadId) });
  });
}
