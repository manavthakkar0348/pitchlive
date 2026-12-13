// Cloudflare Worker: GET /api/matches, everything else serves the files in /public
// Fetches real scores server-side (keys stay private) and returns one normalized list.
const TTL = { football: 60, cricket: 1800, cricketAll: 7200, f1: 3600 }; // seconds; keeps free API quotas safe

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
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const r = await fetch('https://api.football-data.org/v4/matches?dateFrom=' + day(-3) + '&dateTo=' + day(6), { headers: { 'X-Auth-Token': env.FOOTBALL_KEY } });
  if (!r.ok) throw new Error('football: HTTP ' + r.status);
  const j = await r.json();
  return (j.matches || []).filter(m => !['POSTPONED', 'CANCELLED', 'SUSPENDED'].includes(m.status)).map(m => {
    const live = m.status === 'IN_PLAY' || m.status === 'PAUSED';
    const done = m.status === 'FINISHED' || m.status === 'AWARDED';
    const ft = (m.score && m.score.fullTime) || {}, ht = (m.score && m.score.halfTime) || {};
    return {
      id: 'f' + m.id, sport: 'football', lg: m.competition.name,
      a: m.homeTeam.shortName || m.homeTeam.name, b: m.awayTeam.shortName || m.awayTeam.name,
      ga: ft.home == null ? 0 : ft.home, gb: ft.away == null ? 0 : ft.away, h1: ht.home, h2: ht.away, md: m.matchday,
      done: done ? 1 : 0, ht: m.status === 'PAUSED', up: live || done ? '' : m.utcDate, t: m.utcDate
    };
  });
}

const cmap = m => {
  const t = m.teams || [], sc = m.score || [];
  const lab = x => (x.inning || '').replace(/\s+Inning\s+\d+\s*$/i, '').trim();
  const fmt = x => x.r + '/' + x.w + ' (' + x.o + ')';
  const same = (p, q) => { p = (p || '').toLowerCase(); q = (q || '').toLowerCase(); return !!p && !!q && (p === q || p.indexOf(q) > -1 || q.indexOf(p) > -1); };
  const f = n => sc.filter(x => same(lab(x), n)).map(fmt).join(' & ');
  const series = (m.name || '').split(',').slice(1).join(',').trim();
  return {
    id: 'c' + m.id, cid: m.id, sport: 'cricket', lg: ((m.matchType || '').toUpperCase() + ' ' + series).trim(),
    a: t[0] || '', b: t[1] || '', sa: f(t[0]), sb: f(t[1]), sc: sc.map(x => lab(x) + ' ' + fmt(x)), st: m.status || '',
    done: m.matchEnded ? 1 : 0, up: !m.matchStarted && !m.matchEnded ? m.dateTimeGMT + 'Z' : '', t: m.dateTimeGMT + 'Z'
  };
};
const cfetch = async (env, ep) => {
  if (!env.CRICKET_KEY) throw new Error('cricket: add CRICKET_KEY');
  const r = await fetch('https://api.cricapi.com/v1/' + ep + '?offset=0&apikey=' + env.CRICKET_KEY);
  if (!r.ok) throw new Error('cricket: HTTP ' + r.status);
  const j = await r.json();
  if (j.status !== 'success') throw new Error('cricket: ' + (j.reason || 'request failed'));
  return j.data || [];
};
const keep = m => { const d = Date.parse(m.dateTimeGMT + 'Z'); return isNaN(d) || (d > Date.now() - 14 * 864e5 && d < Date.now() + 30 * 864e5); };
const cricket = env => cfetch(env, 'currentMatches').then(a => a.filter(keep).map(cmap));
const cricketAll = env => cfetch(env, 'matches').then(a => a.filter(keep).map(cmap));

const v = x => (x == null ? '' : x);
async function scorecard(env, id) {
  if (!env.CRICKET_KEY) throw new Error('Add CRICKET_KEY');
  const r = await fetch('https://api.cricapi.com/v1/match_scorecard?apikey=' + env.CRICKET_KEY + '&id=' + encodeURIComponent(id));
  if (!r.ok) throw new Error('Scorecard request failed (HTTP ' + r.status + ')');
  const j = await r.json();
  if (j.status !== 'success') throw new Error(j.reason || 'Scorecard is not available for this match on your plan');
  const d = j.data || {}, sc = d.score || [];
  return {
    status: d.status || '',
    innings: (d.scorecard || []).map(s => {
      const t = sc.filter(x => x.inning === s.inning)[0];
      return {
        title: s.inning || '',
        total: t ? t.r + '/' + t.w + ' (' + t.o + ' ov)' : '',
        batting: (s.batting || []).map(b => ({ n: (b.batsman && b.batsman.name) || '', out: b['dismissal-text'] || b.dismissal || '', r: v(b.r), b: v(b.b), f: v(b['4s']), s: v(b['6s']), sr: v(b.sr) })),
        bowling: (s.bowling || []).map(o => ({ n: (o.bowler && o.bowler.name) || '', o: v(o.o), m: v(o.m), r: v(o.r), w: v(o.w), e: v(o.eco) }))
      };
    })
  };
}
async function scRoute(env, id) {
  const key = 'sc' + id, h = MEM[key];
  if (h && Date.now() - h.t < h.ttl * 1000) return h.v;
  let val, ttl = 300;
  try { val = await scorecard(env, id); } catch (e) { val = { error: e.message }; ttl = 120; }
  MEM[key] = { v: val, t: Date.now(), ttl };
  return val;
}
const JSONH = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

async function f1() {
  const get = async p => { const r = await fetch('https://api.jolpi.ca/ergast/f1/' + p); if (!r.ok) throw new Error('f1: HTTP ' + r.status); return (await r.json()).MRData; };
  const [sched, last] = await Promise.all([get('current.json?limit=100'), get('current/last/results.json').catch(() => null)]);
  const iso = r => r.date + 'T' + (r.time || '12:00:00Z'), now = Date.now(), out = [];
  (sched.RaceTable.Races || []).forEach(r => {
    if (Date.parse(iso(r)) > now && out.length < 4) out.push({ id: 'rr' + r.season + '-' + r.round, sport: 'f1', lg: r.raceName + ' · ' + r.Circuit.Location.locality + ', ' + r.Circuit.Location.country, a: '', b: '', d: [], up: iso(r), t: iso(r) });
  });
  const L = last && last.RaceTable.Races[0];
  if (L) out.push({
    id: 'rl' + L.season + '-' + L.round, sport: 'f1', lg: L.raceName + ' ' + L.season, a: '', b: '', done: 1, t: iso(L),
    d: L.Results.map(x => x.Driver.givenName.charAt(0) + '. ' + x.Driver.familyName),
    res: L.Results.map(x => ({ p: x.position, n: x.Driver.givenName + ' ' + x.Driver.familyName, c: x.Constructor.name, t: (x.Time && x.Time.time) || x.status, pt: x.points }))
  });
  return out;
}

export async function onRequest(ctx) {
  const src = { football, cricket, cricketAll, f1 }, all = [], errors = [];
  await Promise.all(Object.keys(src).map(async k => {
    try { all.push(...await cached(ctx, k, TTL[k], () => src[k](ctx.env))); }
    catch (e) { if (errors.indexOf(e.message) < 0) errors.push(e.message); }
  }));
  const seen = {};
  all.forEach(x => { const o = seen[x.id]; if (!o || (!(o.sa || o.sb) && (x.sa || x.sb))) seen[x.id] = x; });
  return new Response(JSON.stringify({ matches: Object.values(seen), errors, at: Date.now() }), { headers: JSONH });
}

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    if (u.pathname === '/api/matches') return onRequest({ env });
    if (u.pathname === '/api/scorecard') {
      const id = u.searchParams.get('id') || '';
      if (!/^[\w-]{8,60}$/.test(id)) return new Response(JSON.stringify({ error: 'Bad match id' }), { status: 400, headers: JSONH });
      return new Response(JSON.stringify(await scRoute(env, id)), { headers: JSONH });
    }
    return env.ASSETS.fetch(request);
  }
};
