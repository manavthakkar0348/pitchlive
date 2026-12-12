// Cloudflare Worker: GET /api/matches, everything else serves the files in /public
// Fetches real scores server-side (keys stay private) and returns one normalized list.
const TTL = { football: 30, cricket: 900, f1: 20 }; // seconds; keeps free API quotas safe

const MEM = {}; // in-memory cache (the Cache API does not work on workers.dev addresses)
async function cached(ctx, key, ttl, fn) {
  const hit = MEM[key];
  if (hit && Date.now() - hit.t < ttl * 1000) return hit.v;
  const v = await fn();
  MEM[key] = { v, t: Date.now() };
  return v;
}

async function football(env) {
  if (!env.FOOTBALL_KEY) throw new Error('football: add FOOTBALL_KEY');
  const r = await fetch('https://api.football-data.org/v4/matches', { headers: { 'X-Auth-Token': env.FOOTBALL_KEY } });
  if (!r.ok) throw new Error('football: HTTP ' + r.status);
  const j = await r.json();
  return (j.matches || []).filter(m => !['POSTPONED', 'CANCELLED', 'SUSPENDED'].includes(m.status)).map(m => {
    const live = m.status === 'IN_PLAY' || m.status === 'PAUSED';
    const done = m.status === 'FINISHED' || m.status === 'AWARDED';
    const ft = (m.score && m.score.fullTime) || {};
    return {
      id: 'f' + m.id, sport: 'football', lg: m.competition.name,
      a: m.homeTeam.shortName || m.homeTeam.name, b: m.awayTeam.shortName || m.awayTeam.name,
      ga: ft.home == null ? 0 : ft.home, gb: ft.away == null ? 0 : ft.away,
      done: done ? 1 : 0, ht: m.status === 'PAUSED', up: live || done ? '' : m.utcDate
    };
  });
}

async function cricket(env) {
  if (!env.CRICKET_KEY) throw new Error('cricket: add CRICKET_KEY');
  const r = await fetch('https://api.cricapi.com/v1/currentMatches?offset=0&apikey=' + env.CRICKET_KEY);
  if (!r.ok) throw new Error('cricket: HTTP ' + r.status);
  const j = await r.json();
  if (j.status !== 'success') throw new Error('cricket: ' + (j.reason || 'request failed'));
  return (j.data || []).map(m => {
    const t = m.teams || [], sc = m.score || [];
    const f = n => sc.filter(x => x.inning && n && x.inning.indexOf(n) === 0).map(x => x.r + '/' + x.w + ' (' + x.o + ')').join(' & ');
    const series = (m.name || '').split(',').slice(1).join(',').trim();
    return {
      id: 'c' + m.id, sport: 'cricket', lg: ((m.matchType || '').toUpperCase() + ' ' + series).trim(),
      a: t[0] || '', b: t[1] || '', sa: f(t[0]), sb: f(t[1]), st: m.status || '',
      done: m.matchEnded ? 1 : 0, up: !m.matchStarted && !m.matchEnded ? m.dateTimeGMT + 'Z' : ''
    };
  });
}

async function f1() {
  const base = 'https://api.openf1.org/v1/';
  const get = async p => { const r = await fetch(base + p); if (!r.ok) throw new Error('f1: HTTP ' + r.status); return r.json(); };
  const [s] = await get('sessions?session_key=latest');
  if (!s) return [];
  const [drv, pos] = await Promise.all([get('drivers?session_key=' + s.session_key), get('position?session_key=' + s.session_key)]);
  const last = {};
  pos.forEach(x => { if (!last[x.driver_number] || x.date > last[x.driver_number].date) last[x.driver_number] = x; });
  const name = {};
  drv.forEach(x => { name[x.driver_number] = x.full_name || x.name_acronym; });
  const d = Object.values(last).sort((x, y) => x.position - y.position).map(x => name[x.driver_number] || '#' + x.driver_number);
  const now = Date.now();
  return [{
    id: 'r' + s.session_key, sport: 'f1', lg: s.year + ' ' + s.country_name + ' · ' + s.session_name,
    a: '', b: '', d, done: now > Date.parse(s.date_end) ? 1 : 0, up: now < Date.parse(s.date_start) ? s.date_start : ''
  }];
}

export async function onRequest(ctx) {
  const src = { football, cricket, f1 }, matches = [], errors = [];
  await Promise.all(Object.keys(src).map(async k => {
    try { matches.push(...await cached(ctx, k, TTL[k], () => src[k](ctx.env))); }
    catch (e) { errors.push(e.message); }
  }));
  return new Response(JSON.stringify({ matches, errors, at: Date.now() }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/api/matches') return onRequest({ env });
    return env.ASSETS.fetch(request);
  }
};
