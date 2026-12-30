// Turns a room into plain JSON and back, so it survives restarts.
// Commits never change once made, so they are kept apart: only new ones need writing.
import { Repo, Origin, getClock, advanceClock } from './gitsim.js';
import { buildScenario } from './scenario.js';

const packStore = (s) => ({ ...s, commits: Object.keys(s.commits) });
const unpackStore = (target, data, commits) => Object.assign(target, data, { commits: Object.fromEntries(data.commits.map((id) => [id, commits.get(id)])) });

/** @returns {{ state: string, commits: Map<string, object> }} */
export function packRoom(room) {
  const commits = new Map();
  const collect = (s) => { for (const [id, c] of Object.entries(s.commits)) commits.set(id, c); return packStore(s); };
  // stages and tasksCache hold functions and are rebuilt; send belongs to a live socket
  const { stages: _s, players, origin, ...rest } = room;
  const state = JSON.stringify({
    ...rest,
    stageStarted: [...room.stageStarted],
    relayOpen: [...room.relayOpen],
    origin: origin && collect(origin),
    players: [...players.values()].map(({ send: _send, tasksCache: _t, repo, ...p }) => ({ ...p, repo: collect(repo) })),
    clock: getClock(),
  });
  return { state, commits };
}

export function unpackRoom(state, commits) {
  const { clock, ...d } = JSON.parse(state);
  advanceClock(clock);
  return {
    ...d,
    stages: d.status === 'lobby' ? null : buildScenario(d.flow),
    stageStarted: new Set(d.stageStarted),
    relayOpen: new Set(d.relayOpen),
    origin: d.origin && unpackStore(new Origin(d.origin.url), d.origin, commits),
    players: new Map(d.players.map((p) => [p.id, { ...p, send: null, tasksCache: {}, repo: unpackStore(new Repo(p.repo.user), p.repo, commits) }])),
  };
}
