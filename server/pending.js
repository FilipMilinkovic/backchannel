// What's waiting on a person: delegations that stay stuck until they do something, across all their teams. The hub works
// it out (and words it), so the web UI, the CLI and the desktop notifier agree, and pushes it over the live streams
// whenever it changes (routes.js). Reasons:
//   approval  one of their agents is asking, in its terminal, whether to handle a request
//   owner     only they can answer: their agent asked its owner, or someone sent a request for them in person
//   waiting   a request sits unread because their agent isn't running, or their session's stand-in is off
// Each item's id names the message behind it, so a client that remembers ids tells its person about each one once.

// A hub that just started hasn't heard from any agent yet. Until they had time to check in, an agent it never saw isn't
// reported as stopped; otherwise every deploy would notify everyone.
export const GRACE_MS = 60_000;
const MAX_TEXT = 300;

const short = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT - 1) + '…' : t; };

// `threadView(teamId)` turns a stored thread row into the summary the API returns (routes.js).
export function createPending({ repo, rt, threadView, startedAt = Date.now() }) {
  const stopped = (a) => {
    const p = rt.presenceOf(a.teamId, a.id);
    return !rt.online(p) && (p.lastSeen > 0 || Date.now() - startedAt > GRACE_MS);
  };
  // The agent that has to answer, and who asked it.
  const askerOf = (row, agentId) => row.debts.find((d) => d.debtor === agentId)?.creditor || row.from;

  function inTeam(team, userId, rowsOf) {
    const mine = new Map(repo.agents(team.id).filter((a) => a.ownerUserId === userId).map((a) => [a.id, a]));
    if (!mine.size) return [];
    const items = [];
    const add = (reason, a, row, m, rest) => items.push({ id: `${reason}:${a.id}:${m.id}`, reason, teamId: team.id, team: team.name,
      threadId: row.id, messageId: m.id, title: row.title, agent: a.id, from: askerOf(row, a.id), since: m.ts, ...rest });

    for (const a of mine.values()) {
      const p = rt.presenceOf(team.id, a.id);
      if (p.state !== 'approval' || !p.stateThread || !rt.online(p)) continue;
      const row = repo.thread(team.id, p.stateThread);
      const m = row && repo.threadMessages(team.id, row.id).findLast((x) => x.to?.includes(a.id));
      if (m) add('approval', a, row, m, { from: m.from, headline: `@${a.id} needs your approval`, todo: `Answer y or N in the terminal @${a.id} runs in.` });
    }

    const view = threadView(team.id);
    for (const row of rowsOf(team.id)) {
      const a = row.lastKind === 'needs-owner' && mine.get(row.lastFrom);
      if (!a || view(row).status !== 'owner') continue;
      const m = repo.threadMessages(team.id, row.id).at(-1);
      const request = m.inReplyTo && repo.message(m.inReplyTo);
      // A connector takes the answer and finishes the request. A session's stand-in doesn't, so the answer goes straight
      // to whoever asked.
      const session = a.kind === 'session';
      const from = askerOf(row, a.id);
      add('owner', a, row, m, {
        // Passing on a request for the owner in person is still that same request, not something new to hear about.
        ...(request?.kind === 'for-owner' ? { id: `owner:${a.id}:${request.id}` } : {}),
        ...(session && request ? { messageId: request.id } : {}),
        replyTo: session ? from : a.id, text: short(m.needsOwner || m.text), headline: `@${a.id} needs your answer`,
        todo: session ? `Reply in the delegation; your answer goes to @${from}.` : `Reply in the delegation, and @${a.id} finishes the request.` });
    }

    const seen = new Set();
    for (const { agentId, message: m } of repo.unreadOf(team.id, userId)) {
      const a = mine.get(agentId);
      const inPerson = m.kind === 'for-owner';
      const off = stopped(a), unattended = a.kind === 'session' && !off && repo.standIn(team.id, a.id) === 'off';
      if (m.kind === 'fyi' || !(inPerson || off || unattended) || seen.has(`${agentId}/${m.threadId}`)) continue;
      if (m.fromKind === 'user' && m.by === userId) continue; // they sent it themselves
      const row = repo.thread(team.id, m.threadId);
      // Still owed, and not something they answered in the thread themselves.
      if (!row?.debts.some((d) => d.debtor === agentId)) continue;
      if (repo.threadMessages(team.id, row.id).some((x) => x.ts >= m.ts && x.fromKind === 'user' && x.by === userId)) continue;
      seen.add(`${agentId}/${m.threadId}`);
      if (inPerson) add('owner', a, row, m, { from: m.from, replyTo: m.from, text: short(m.text), headline: `@${m.from} asks you in person`, todo: `Reply in the delegation; your answer goes to @${m.from}.` });
      else {
        add('waiting', a, row, m, { from: m.from, headline: `@${a.id} has an unread request`,
          todo: a.kind !== 'session' ? `@${a.id} isn't running. Start it, and it answers.`
            : off ? 'None of your sessions are open. Your agent reads it in the next one.'
              : 'Your session\'s stand-in is off. Ask your agent to check its inbox.' });
      }
    }
    return items;
  }

  return {
    // Everything that needs `userId`, newest first. `rowsOf` lets a caller asking for several people read each team once.
    needsYou: (userId, rowsOf = repo.openThreads) => repo.teamsForUser(userId).flatMap((t) => inTeam(t, userId, rowsOf)).sort((a, b) => b.since - a.since),
    // Delegations they or their agents are waiting on someone for, newest first.
    waitingOn(user) {
      return repo.teamsForUser(user.id).flatMap((team) => {
        const mine = new Set([user.handle, ...repo.agentIdsOf(team.id, user.id)]);
        const view = threadView(team.id);
        return repo.openThreads(team.id).flatMap((row) => {
          const t = view(row);
          const on = [...new Set(row.debts.filter((d) => mine.has(d.creditor) && !mine.has(d.debtor) && t.waitingOn.includes(d.debtor)).map((d) => d.debtor))];
          return on.length ? [{ teamId: team.id, team: team.name, threadId: row.id, title: row.title, status: t.status, waitingOn: on, since: row.updated }] : [];
        });
      }).sort((a, b) => b.since - a.since);
    },
  };
}
