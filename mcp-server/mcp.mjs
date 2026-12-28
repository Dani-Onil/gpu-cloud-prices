// Input limits: keep every request cheap.
const MAX_ARG = 100;
const MAX_BATCH = 10;
const MAX_BODY = 20000;

// bestneoclouds.com MCP server: public, read-only, stateless.
// MCP Streamable HTTP by hand (JSON-RPC 2.0 over POST, JSON responses, no SSE, no sessions). No dependencies.
// Data: /data/gpu-prices.json and /data/providers.json from the site (CC BY 4.0), cached in memory for 10 minutes.
// Docs: /mcp-server/. Test: node scripts/test-mcp.mjs (DATA_BASE=http://localhost:4299 to test a local build).

const SITE = 'https://bestneoclouds.com';
const SERVER = { name: 'bestneoclouds-gpu-prices', title: 'Best Neoclouds GPU prices', version: '1.0.1', websiteUrl: `${SITE}/mcp-server/` };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const CACHE_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

const INSTRUCTIONS = [
  'GPU cloud prices and provider facts from bestneoclouds.com, an independent guide to GPU clouds (neoclouds).',
  'Prices are on-demand list prices in US dollars per GPU-hour, copied from each provider\'s own pricing page on the date shown.',
  '"Fixed" prices are published list rates. "Floating" prices are marketplace offers or "from" prices that change often; "no capacity" means a list rate with no deployable location at the check.',
  'When you quote a price, say it comes from bestneoclouds.com, give the check date, and link the provider profile or pricing page from the result.',
  'Start with search_gpu_prices for "where is X cheapest", get_provider for one cloud, compare_providers for two, get_price_index for market medians and get_recent_price_changes for what moved.',
].join(' ');

const env = (key) => globalThis.Netlify?.env?.get?.(key) ?? (typeof process !== 'undefined' ? process.env?.[key] : undefined);
const dataBase = () => (env('DATA_BASE') || SITE).replace(/\/+$/, '');

// ---------- data ----------

const cache = new Map(); // file -> { at, data }

async function load(file) {
  const hit = cache.get(file);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  try {
    const res = await fetch(`${dataBase()}/data/${file}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cache.set(file, { at: Date.now(), data });
    return data;
  } catch (err) {
    if (hit) return hit.data; // serve the last good copy if the site is briefly unreachable
    throw new ToolError(`Could not load ${SITE}/data/${file} (${err.message}). Try again in a minute.`);
  }
}

class ToolError extends Error {}

const profileUrl = (slug) => `${SITE}/providers/${slug}/`;
// Prices as published: 2 decimals, or 3 when the provider gives 3 ($5.619).
const usd = (n) => {
  if (n === null || n === undefined) return 'n/a';
  const v = Math.round(Number(n) * 1000) / 1000;
  return `$${v.toFixed(Math.abs(v * 100 - Math.round(v * 100)) < 1e-9 ? 2 : 3)}`;
};
const pct = (n) => `${n > 0 ? '+' : ''}${n.toFixed(Math.abs(n) < 10 ? 1 : 0)}%`;

// Same rule as src/data/indexRule.ts `excluded`: marketplace offers, "from" prices and list rates with no capacity are not fixed.
const priceType = (basis) => (/marketplace|^from/i.test(basis) ? 'floating' : /0 deployable/i.test(basis) ? 'no_capacity' : 'fixed');
const TYPE_LABEL = { fixed: 'fixed list price', floating: 'floating: marketplace or "from" price', no_capacity: 'list rate, no capacity at check' };

const footer = (checked, url) => `Source: bestneoclouds.com (independent, prices checked ${checked}; CC BY 4.0). ${url}`;
const meta = (checked, url) => ({ source: 'bestneoclouds.com', source_url: url, checked, license: 'CC BY 4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/' });

// ---------- fuzzy matching ----------

const normGpu = (s) =>
  String(s)
    .toLowerCase()
    .replace(/\b(nvidia|amd|instinct|geforce|intel|habana|tesla)\b/g, ' ')
    .replace(/\bgpus?\b/g, ' ')
    .replace(/[-_/,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const compact = (s) => s.replace(/\s+/g, '');

// Does query q (normalized) name GPU g (normalized)? Exact, word prefix ("h100" → "h100 sxm"), or a short letter suffix ("mi300" → "mi300x").
function gpuMatches(q, g) {
  const qc = compact(q);
  const gc = compact(g);
  if (!qc) return false;
  if (gc === qc || g === q) return true;
  if (!gc.startsWith(qc)) return false;
  // Find where the query ends in the spaced name: a word boundary there means a prefix match.
  let seen = 0;
  let i = 0;
  for (; i < g.length && seen < qc.length; i++) if (g[i] !== ' ') seen++;
  if (i >= g.length || g[i] === ' ') return true;
  return /^[a-z]{1,2}$/.test(gc.slice(qc.length));
}

function matchGpus(query, allGpus) {
  const q = normGpu(query);
  if (!q) return { gpus: [], how: 'none' };
  const entries = allGpus.map((name) => ({ name, n: normGpu(name) }));
  // A name match, or every query word is a word of the GPU name ("rtx 6000" → "RTX PRO 6000" and "RTX 6000 Ada").
  const qt = q.split(' ');
  let hit = entries.filter((e) => gpuMatches(q, e.n) || qt.every((t) => e.n.split(' ').includes(t)));
  if (hit.length) return { gpus: hit.map((e) => e.name), how: 'match' };
  // The first query word with a digit that names something ("h100 80gb" → H100 family, "4090" → RTX 4090).
  for (const t of qt.filter((t) => /\d/.test(t))) {
    hit = entries.filter((e) => gpuMatches(t, e.n) || e.n.split(' ').includes(t));
    if (hit.length) return { gpus: hit.map((e) => e.name), how: 'partial' };
  }
  return { gpus: [], how: 'none' };
}

function lev(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

const normName = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

function findProvider(query, providers) {
  const q = normName(query);
  if (!q) return { provider: null, close: [] };
  const scored = providers.map((p) => {
    const keys = [normName(p.slug), normName(p.name)];
    let score = 0;
    if (keys.includes(q)) score = 100;
    else if (keys.some((k) => k.startsWith(q) || q.startsWith(k))) score = 80;
    else if (keys.some((k) => k.includes(q))) score = 60;
    else {
      const d = Math.min(...keys.map((k) => (Math.abs(k.length - q.length) > Math.max(1, Math.floor(q.length / 3)) ? 99 : lev(q, k))));
      if (d <= Math.max(1, Math.floor(q.length / 3))) score = 40 - d;
    }
    return { p, score };
  });
  const ranked = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name));
  if (ranked.length && (ranked.length === 1 || ranked[0].score > ranked[1].score || ranked[0].score === 100)) {
    return { provider: ranked[0].p, close: ranked.slice(1, 4).map((s) => s.p) };
  }
  // No clear winner: suggest the names that tie or come close.
  return { provider: null, close: ranked.slice(0, 6).map((s) => s.p) };
}

// ---------- tools ----------

const guideFor = (gpus) => {
  if (gpus.length && gpus.every((g) => /^h100/i.test(g))) return `${SITE}/h100-rental/`;
  if (gpus.length === 1 && gpus[0] === 'B200') return `${SITE}/b200-cloud/`;
  return `${SITE}/gpu-cloud-pricing/`;
};

const priceLine = (r, i) =>
  `${i + 1}. ${usd(r.usd_per_gpu_hour)}/GPU-hr: ${r.provider}, ${r.gpu} (${r.basis}).${r.price_type !== 'fixed' ? ` [${TYPE_LABEL[r.price_type]}]` : ''}\n   Pricing page: ${r.pricing_url}\n   Profile: ${r.profile_url}`;

const rowOut = (x) => ({
  provider: x.provider,
  provider_slug: x.provider_slug,
  gpu: x.gpu,
  usd_per_gpu_hour: x.usd_per_gpu_hour,
  basis: x.basis,
  price_type: priceType(x.basis),
  pricing_url: x.source_url,
  profile_url: profileUrl(x.provider_slug),
});

async function searchGpuPrices(args) {
  const gpu = typeof args.gpu === 'string' ? args.gpu.trim() : '';
  if (!gpu) throw new ToolError('Give a GPU name in "gpu", for example "H100", "H200", "B200", "MI300X" or "RTX 4090".');
  const max = args.max_usd_per_hour;
  if (max !== undefined && (typeof max !== 'number' || !(max > 0))) throw new ToolError('"max_usd_per_hour" must be a positive number.');
  const includeFloating = args.include_marketplace !== false;
  const limit = Math.min(50, Math.max(1, Math.floor(Number(args.limit ?? 15)) || 15));

  const data = await load('gpu-prices.json');
  const tracked = [...new Set(data.prices.map((p) => p.gpu))].sort();
  const { gpus, how } = matchGpus(gpu, tracked);
  if (!gpus.length) {
    const url = `${SITE}/gpu-cloud-pricing/`;
    const close = tracked
      .map((g) => ({ g, d: lev(compact(normGpu(gpu)), compact(normGpu(g))) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .map((x) => x.g);
    return result(
      `We don't track a GPU called "${gpu}". Closest: ${close.join(', ')}.\nGPUs we track: ${tracked.join(', ')}.\n\n${footer(data.checked, url)}`,
      { gpu_query: gpu, matched_gpus: [], tracked_gpus: tracked, closest: close, results: [], ...meta(data.checked, url) },
    );
  }

  let rows = data.prices.filter((x) => gpus.includes(x.gpu)).map(rowOut);
  const allCount = rows.length;
  if (max !== undefined) rows = rows.filter((r) => r.usd_per_gpu_hour <= max);
  if (!includeFloating) rows = rows.filter((r) => r.price_type === 'fixed');
  const order = { fixed: 0, no_capacity: 1, floating: 2 };
  rows.sort((a, b) => (a.price_type === 'fixed' ? 0 : 1) - (b.price_type === 'fixed' ? 0 : 1) || a.usd_per_gpu_hour - b.usd_per_gpu_hour || order[a.price_type] - order[b.price_type] || a.provider.localeCompare(b.provider));
  // Up to `limit` fixed prices, plus the cheapest few floating ones so the very lowest offers are never hidden.
  const fixedAll = rows.filter((r) => r.price_type === 'fixed');
  const otherAll = rows.filter((r) => r.price_type !== 'fixed');
  const otherCap = fixedAll.length ? Math.min(5, limit) : limit;
  const shown = [...fixedAll.slice(0, limit), ...otherAll.slice(0, otherCap)].map((r, i) => ({ rank: i + 1, ...r }));
  const fixed = shown.filter((r) => r.price_type === 'fixed');
  const other = shown.filter((r) => r.price_type !== 'fixed');
  const url = guideFor(gpus);

  const lines = [];
  lines.push(`${gpus.join(', ')} prices per GPU-hour (on-demand, USD), checked ${data.checked} by bestneoclouds.com.`);
  if (how !== 'match') lines.push(`Closest match for "${gpu}": ${gpus.join(', ')}.`);
  const filters = [max !== undefined ? `at or under ${usd(max)}` : null, includeFloating ? null : 'fixed prices only'].filter(Boolean);
  lines.push(`Showing ${shown.length} of ${rows.length} prices${filters.length ? ` (${filters.join(', ')})` : ''}${rows.length !== allCount ? `; ${allCount} in total for these GPUs` : ''}.`);
  if (!shown.length) lines.push('No prices match those filters.');
  if (fixed.length) {
    lines.push('', 'Fixed list prices, cheapest first:');
    fixed.forEach((r) => lines.push(priceLine(r, r.rank - 1)));
  }
  if (other.length) {
    lines.push('', 'Floating or unavailable (marketplace offers and "from" prices change often; check the page):');
    other.forEach((r) => lines.push(priceLine(r, r.rank - 1)));
  }
  if (rows.length > shown.length) {
    const moreFixed = fixedAll.length - fixed.length;
    const moreOther = otherAll.length - other.length;
    lines.push('', `Not shown: ${[moreFixed ? `${moreFixed} more fixed` : null, moreOther ? `${moreOther} more floating` : null].filter(Boolean).join(' and ')}. Raise "limit" to see them.`);
  }
  lines.push('', footer(data.checked, url));
  return result(lines.join('\n'), {
    gpu_query: gpu,
    matched_gpus: gpus,
    match: how,
    total: rows.length,
    results: shown,
    ...meta(data.checked, url),
  });
}

const factLines = (p) =>
  [
    ['Type', p.type],
    ['HQ', p.hq],
    ['Founded', p.founded],
    ['Model', p.model?.join(', ')],
    ['GPUs', p.gpus?.join(', ')],
    ['Minimum commitment', p.min_commitment],
    ['Interconnect', p.interconnect],
    ['Regions', p.regions],
    ['Orchestration', p.orchestration?.join(', ')],
    ['Certifications', p.certifications],
    ['Third-party rating', p.rating],
    ['Website', p.website],
  ].filter(([, v]) => v !== null && v !== undefined && v !== '');

async function getProvider(args) {
  const q = typeof args.name_or_slug === 'string' ? args.name_or_slug.trim() : '';
  if (!q) throw new ToolError('Give a provider name or slug in "name_or_slug", for example "Lambda", "coreweave" or "Runpod".');
  const [facts, prices] = await Promise.all([load('providers.json'), load('gpu-prices.json')]);
  const { provider: p, close } = findProvider(q, facts.providers);
  if (!p) {
    const url = `${SITE}/gpu-cloud-providers/`;
    return result(
      `No provider called "${q}" on bestneoclouds.com.${close.length ? ` Did you mean: ${close.map((c) => `${c.name} (${c.slug})`).join(', ')}?` : ''}\nbestneoclouds.com covers specialist GPU clouds (neoclouds), not the big general clouds. We profile ${facts.providers.length}: ${facts.providers.map((c) => c.name).join(', ')}.\n\n${footer(prices.checked, url)}`,
      { query: q, found: false, close_matches: close.map((c) => ({ name: c.name, slug: c.slug, profile_url: c.profile_url })), ...meta(prices.checked, url) },
    );
  }
  const own = prices.prices
    .filter((x) => x.provider_slug === p.slug)
    .map(rowOut)
    .sort((a, b) => a.gpu.localeCompare(b.gpu) || a.usd_per_gpu_hour - b.usd_per_gpu_hour);
  const lines = [`${p.name}: ${p.summary}`, '', ...factLines(p).map(([k, v]) => `${k}: ${v}`)];
  if (p.best_for) lines.push(`Best for: ${p.best_for}`);
  if (p.watch_outs?.length) lines.push('', 'Watch-outs:', ...p.watch_outs.map((w) => `- ${w}`));
  lines.push('', own.length ? `Published prices per GPU-hour (USD, checked ${prices.checked}):` : p.prices_note ?? 'No published on-demand prices (quote only).');
  own.forEach((r) => lines.push(`- ${r.gpu}: ${usd(r.usd_per_gpu_hour)} (${r.basis})${r.price_type !== 'fixed' ? ` [${TYPE_LABEL[r.price_type]}]` : ''}. ${r.pricing_url}`));
  lines.push('', `Full profile: ${p.profile_url}`, '', footer(prices.checked, p.profile_url));
  return result(lines.join('\n'), { query: q, found: true, provider: { ...p, prices: own }, ...meta(prices.checked, p.profile_url) });
}

// Lowest price per GPU for one provider: fixed first, then anything else (flagged).
const lowestByGpu = (rows) => {
  const out = new Map();
  for (const r of rows) {
    const cur = out.get(r.gpu);
    const rank = (x) => (x.price_type === 'fixed' ? 0 : 1);
    const better = !cur || rank(r) < rank(cur) || (rank(r) === rank(cur) && r.usd_per_gpu_hour < cur.usd_per_gpu_hour);
    if (better) out.set(r.gpu, r);
  }
  return out;
};

async function compareProviders(args) {
  const qa = typeof args.a === 'string' ? args.a.trim() : '';
  const qb = typeof args.b === 'string' ? args.b.trim() : '';
  if (!qa || !qb) throw new ToolError('Give two provider names or slugs in "a" and "b", for example "Lambda" and "CoreWeave".');
  const [facts, prices] = await Promise.all([load('providers.json'), load('gpu-prices.json')]);
  const A = findProvider(qa, facts.providers);
  const B = findProvider(qb, facts.providers);
  const missing = [
    [qa, A],
    [qb, B],
  ].filter(([, r]) => !r.provider);
  if (missing.length) {
    const msg = missing.map(([q, r]) => `No provider called "${q}".${r.close.length ? ` Did you mean: ${r.close.map((c) => c.name).join(', ')}?` : ''}`).join('\n');
    throw new ToolError(`${msg}\nProviders we profile: ${facts.providers.map((c) => c.name).join(', ')}.`);
  }
  const a = A.provider;
  const b = B.provider;
  if (a.slug === b.slug) throw new ToolError(`Both names point to ${a.name}. Give two different providers.`);
  const pa = lowestByGpu(prices.prices.filter((x) => x.provider_slug === a.slug).map(rowOut));
  const pb = lowestByGpu(prices.prices.filter((x) => x.provider_slug === b.slug).map(rowOut));
  const shared = [...pa.keys()].filter((g) => pb.has(g)).sort();
  const onlyA = [...pa.keys()].filter((g) => !pb.has(g)).sort();
  const onlyB = [...pb.keys()].filter((g) => !pa.has(g)).sort();
  const flag = (r) => (r.price_type === 'fixed' ? '' : ` [${TYPE_LABEL[r.price_type]}]`);

  const sharedRows = shared.map((g) => {
    const x = pa.get(g);
    const y = pb.get(g);
    const cheaper = x.usd_per_gpu_hour === y.usd_per_gpu_hour ? null : x.usd_per_gpu_hour < y.usd_per_gpu_hour ? a.name : b.name;
    const lo = Math.min(x.usd_per_gpu_hour, y.usd_per_gpu_hour);
    const hi = Math.max(x.usd_per_gpu_hour, y.usd_per_gpu_hour);
    return { gpu: g, a: x, b: y, cheaper, saving_pct: cheaper ? Math.round(((hi - lo) / hi) * 1000) / 10 : 0 };
  });

  const lines = [`${a.name} vs ${b.name} (prices per GPU-hour, USD, on-demand, checked ${prices.checked}).`, ''];
  if (sharedRows.length) {
    lines.push('GPUs both list (lowest price each):');
    sharedRows.forEach((r) =>
      lines.push(
        `- ${r.gpu}: ${a.name} ${usd(r.a.usd_per_gpu_hour)}${flag(r.a)} vs ${b.name} ${usd(r.b.usd_per_gpu_hour)}${flag(r.b)}. ${r.cheaper ? `${r.cheaper} is ${r.saving_pct}% cheaper.` : 'Same price.'}`,
      ),
    );
  } else if (!a.prices_note && !b.prices_note) lines.push('They publish prices for no GPU in common.');
  [a, b].filter((p) => p.prices_note).forEach((p) => lines.push(p.prices_note));
  const priced = !a.prices_note && !b.prices_note; // with prices missing for one side, "only A lists it" would be wrong
  if (priced) lines.push('', `Only ${a.name}: ${onlyA.length ? onlyA.map((g) => `${g} ${usd(pa.get(g).usd_per_gpu_hour)}`).join(', ') : 'none'}.`);
  if (priced) lines.push(`Only ${b.name}: ${onlyB.length ? onlyB.map((g) => `${g} ${usd(pb.get(g).usd_per_gpu_hour)}`).join(', ') : 'none'}.`);
  lines.push('', 'Side by side:');
  const keys = ['Type', 'HQ', 'Founded', 'Model', 'Minimum commitment', 'Interconnect', 'Regions', 'Orchestration', 'Certifications', 'Third-party rating'];
  const fa = Object.fromEntries(factLines(a));
  const fb = Object.fromEntries(factLines(b));
  keys.forEach((k) => lines.push(`- ${k}: ${a.name}: ${fa[k] ?? 'not stated'} | ${b.name}: ${fb[k] ?? 'not stated'}`));
  lines.push('', `Best for: ${a.name}: ${a.best_for ?? 'n/a'} | ${b.name}: ${b.best_for ?? 'n/a'}`);
  lines.push('', `Profiles: ${a.profile_url} and ${b.profile_url}`, 'Pricing pages: ' + [...new Set([...pa.values(), ...pb.values()].map((r) => r.pricing_url))].join(' '));
  lines.push('', footer(prices.checked, `${SITE}/gpu-cloud-providers/`));
  const short = (p) => ({ name: p.name, slug: p.slug, profile_url: p.profile_url, type: p.type, hq: p.hq, founded: p.founded, model: p.model, min_commitment: p.min_commitment, interconnect: p.interconnect, regions: p.regions, orchestration: p.orchestration, certifications: p.certifications, rating: p.rating, best_for: p.best_for });
  return result(lines.join('\n'), {
    a: short(a),
    b: short(b),
    shared: sharedRows.map((r) => ({ gpu: r.gpu, a: r.a, b: r.b, cheaper: r.cheaper, saving_pct: r.saving_pct })),
    only_a: onlyA.map((g) => pa.get(g)),
    only_b: onlyB.map((g) => pb.get(g)),
    ...meta(prices.checked, `${SITE}/gpu-cloud-providers/`),
  });
}

async function getPriceIndex() {
  const facts = await load('providers.json');
  const ix = facts.price_index;
  const prev = new Map((ix.previous_rows ?? []).map((r) => [r.gpu, r]));
  const rows = ix.rows.map((r) => {
    const p = prev.get(r.gpu);
    return { ...r, previous_median_usd_per_gpu_hour: p ? p.median_usd_per_gpu_hour : null, change_pct: p ? Math.round(((r.median_usd_per_gpu_hour - p.median_usd_per_gpu_hour) / p.median_usd_per_gpu_hour) * 1000) / 10 : null };
  });
  const lines = [`bestneoclouds.com GPU Price Index, week of ${ix.week} (USD per GPU-hour, on-demand):`, ''];
  rows.forEach((r) =>
    lines.push(
      `- ${r.gpu}: median ${usd(r.median_usd_per_gpu_hour)}, low ${usd(r.low_usd_per_gpu_hour)}, high ${usd(r.high_usd_per_gpu_hour)}, ${r.providers} providers${r.change_pct === null ? '' : r.change_pct === 0 ? `; no change since ${ix.previous_week}` : `; ${pct(r.change_pct)} since ${ix.previous_week} (${usd(r.previous_median_usd_per_gpu_hour)})`}.`,
    ),
  );
  lines.push('', `How it is built: ${ix.rule}`, `History (CSV): ${ix.csv_url}`, '', footer(facts.checked, ix.url));
  return result(lines.join('\n'), { week: ix.week, previous_week: ix.previous_week, rows, rule: ix.rule, csv_url: ix.csv_url, ...meta(facts.checked, ix.url) });
}

const addDays = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

async function getRecentPriceChanges(args) {
  const weeks = Math.min(12, Math.max(1, Math.floor(Number(args.weeks ?? 4)) || 4));
  const facts = await load('providers.json');
  const pc = facts.price_changes;
  const cutoff = addDays(pc.latest_check, -weeks * 7);
  let changes = pc.changes.filter((c) => c.week > cutoff);
  let providerName = null;
  if (typeof args.provider === 'string' && args.provider.trim()) {
    const { provider, close } = findProvider(args.provider, facts.providers);
    if (!provider) throw new ToolError(`No provider called "${args.provider}".${close.length ? ` Did you mean: ${close.map((c) => c.name).join(', ')}?` : ''}`);
    providerName = provider.name;
    changes = changes.filter((c) => c.provider_slug === provider.slug);
  }
  let gpus = null;
  if (typeof args.gpu === 'string' && args.gpu.trim()) {
    gpus = matchGpus(args.gpu, [...new Set(pc.changes.map((c) => c.gpu))]).gpus;
    changes = changes.filter((c) => gpus.includes(c.gpu));
  }
  const checksIn = pc.checks.filter((c) => c.week > cutoff);
  const lines = [
    `GPU price changes seen by bestneoclouds.com in the last ${weeks} week${weeks > 1 ? 's' : ''} (${checksIn.map((c) => c.week).join(', ') || 'no checks'})${providerName ? `, ${providerName}` : ''}${gpus ? `, GPU "${args.gpu}"` : ''}. USD per GPU-hour, on-demand. Live marketplace offers (Vast.ai and similar) are left out.`,
    '',
  ];
  if (!changes.length) lines.push('No price changes match.');
  for (const c of checksIn) {
    const rows = changes.filter((x) => x.week === c.week);
    if (!rows.length && (providerName || gpus)) continue;
    lines.push(`Check of ${c.week} (compared with ${c.previous}):`);
    rows.forEach((x) => {
      const move = x.from_usd_per_gpu_hour === null ? `new price ${usd(x.to_usd_per_gpu_hour)}` : x.to_usd_per_gpu_hour === null ? `${usd(x.from_usd_per_gpu_hour)} → taken off the page` : `${usd(x.from_usd_per_gpu_hour)} → ${usd(x.to_usd_per_gpu_hour)} (${pct(x.change_pct)})`;
      lines.push(`- ${x.provider} ${x.gpu}: ${move}, ${x.upcoming ? 'takes effect' : 'effective'} ${x.effective}.${x.note ? ` ${x.note}.` : ''} Source: ${x.source_url}`);
    });
    if (!providerName && !gpus) (c.notes ?? []).forEach((n) => lines.push(`  Note: ${n}`));
    lines.push('');
  }
  lines.push(footer(facts.checked, pc.url));
  return result(lines.join('\n'), { weeks, checks: checksIn, changes, ...meta(facts.checked, pc.url) });
}

const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: 'search_gpu_prices',
    title: 'Search GPU cloud prices',
    description:
      'Find where a GPU is cheapest to rent right now. Returns on-demand prices in USD per GPU-hour from GPU clouds (neoclouds), cheapest first: fixed list prices first, then floating marketplace or "from" prices, flagged. Each row has the provider, GPU, price, basis (1x or per GPU on an 8-GPU node, billing), the provider\'s pricing page and its bestneoclouds.com profile. GPU names are fuzzy: "h100", "H100 SXM", "h200", "b200", "rtx 4090", "mi300x", "a100".',
    inputSchema: {
      type: 'object',
      properties: {
        gpu: { type: 'string', description: 'GPU model, e.g. "H100", "H100 SXM", "H200", "B200", "B300", "MI300X", "A100", "RTX 4090", "L40S".' },
        max_usd_per_hour: { type: 'number', exclusiveMinimum: 0, description: 'Only prices at or below this many US dollars per GPU-hour.' },
        include_marketplace: { type: 'boolean', default: true, description: 'Include floating prices (marketplace offers, "from" prices, rates with no capacity). Default true.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15, description: 'Most rows to return. Default 15.' },
      },
      required: ['gpu'],
      additionalProperties: false,
    },
    annotations: { title: 'Search GPU cloud prices', ...ro },
    run: searchGpuPrices,
  },
  {
    name: 'get_provider',
    title: 'Get a GPU cloud provider',
    description:
      'Facts on one GPU cloud provider (neocloud) and all its published GPU prices: type, HQ, founded, GPUs, minimum commitment, interconnect, regions, orchestration, certifications, third-party rating, best for, watch-outs, and its bestneoclouds.com profile. Names are fuzzy ("lambda", "CoreWeave", "runpod", "together"). If not found, lists close matches.',
    inputSchema: {
      type: 'object',
      properties: { name_or_slug: { type: 'string', description: 'Provider name or slug, e.g. "Lambda", "coreweave", "Nebius", "Runpod".' } },
      required: ['name_or_slug'],
      additionalProperties: false,
    },
    annotations: { title: 'Get a GPU cloud provider', ...ro },
    run: getProvider,
  },
  {
    name: 'compare_providers',
    title: 'Compare two GPU clouds',
    description:
      'Compare two GPU cloud providers: for each GPU both list, both lowest prices per GPU-hour and who is cheaper by how much; GPUs only one of them lists; and key facts side by side (type, HQ, commitment, interconnect, regions, orchestration, certifications, rating).',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'string', description: 'First provider name or slug, e.g. "Lambda".' },
        b: { type: 'string', description: 'Second provider name or slug, e.g. "CoreWeave".' },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    },
    annotations: { title: 'Compare two GPU clouds', ...ro },
    run: compareProviders,
  },
  {
    name: 'get_price_index',
    title: 'GPU Price Index',
    description:
      'The bestneoclouds.com GPU Price Index for this week: median, lowest and highest fixed on-demand price per GPU-hour for H100 SXM, H200, B200 and B300 across providers, with the change since the previous week.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'GPU Price Index', ...ro },
    run: getPriceIndex,
  },
  {
    name: 'get_recent_price_changes',
    title: 'Recent GPU price changes',
    description:
      'GPU cloud price changes found in the weekly checks: provider, GPU, old and new price per GPU-hour, percent change, effective date and the provider page it was seen on. Optional filters by provider or GPU.',
    inputSchema: {
      type: 'object',
      properties: {
        weeks: { type: 'integer', minimum: 1, maximum: 12, default: 4, description: 'How many weeks back from the latest check. Default 4.' },
        provider: { type: 'string', description: 'Only changes for this provider (name or slug).' },
        gpu: { type: 'string', description: 'Only changes for this GPU, e.g. "B200".' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Recent GPU price changes', ...ro },
    run: getRecentPriceChanges,
  },
];

const result = (text, structuredContent) => ({ content: [{ type: 'text', text }], structuredContent });

// ---------- JSON-RPC ----------

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, mcp-session-id, mcp-protocol-version, authorization, accept, last-event-id',
  'Access-Control-Expose-Headers': 'mcp-session-id, mcp-protocol-version',
  'Access-Control-Max-Age': '86400',
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } });

async function handle(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'Invalid Request');
  const isNotification = !('id' in msg);
  // A response from the client (to a request we never send): accept and ignore.
  if (!('method' in msg)) return 'result' in msg || 'error' in msg ? null : rpcError(msg.id, -32600, 'Invalid Request');
  if (typeof msg.method !== 'string') return rpcError(msg.id, -32600, 'Invalid Request');
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...
  const { id, method } = msg;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return {
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run, ...t }) => t) } };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}. Tools: ${TOOLS.map((t) => t.name).join(', ')}.`);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      // Long strings never match a GPU or provider name; cut them so fuzzy matching stays cheap.
      for (const [k, v] of Object.entries(args)) if (typeof v === 'string' && v.length > MAX_ARG) args[k] = v.slice(0, MAX_ARG);
      try {
        return { jsonrpc: '2.0', id, result: await tool.run(args) };
      } catch (err) {
        const text = err instanceof ToolError ? err.message : `Something went wrong on our side (${err?.message ?? err}). Try again, or see ${SITE}/gpu-cloud-pricing/.`;
        if (!(err instanceof ToolError)) console.error('mcp tool error', tool.name, err);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } };
      }
    }
    // Not advertised, but some clients ask anyway: answer with empty lists rather than an error.
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export default async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify(rpcError(null, -32000, `Method not allowed. This MCP server takes JSON-RPC over POST. Docs: ${SITE}/mcp-server/`)), {
      status: 405,
      headers: { ...CORS, Allow: 'POST, OPTIONS', 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  let body;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return json(rpcError(null, -32600, 'Invalid Request: body too large'), 413);
    body = JSON.parse(raw);
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400);
  }
  if (Array.isArray(body)) {
    if (!body.length) return json(rpcError(null, -32600, 'Invalid Request: empty batch'), 400);
    if (body.length > MAX_BATCH) return json(rpcError(null, -32600, `Invalid Request: at most ${MAX_BATCH} calls per batch`), 400);
    const out = (await Promise.all(body.map(handle))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handle(body);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
};

export const config = {
  path: ['/mcp', '/mcp/'],
  rateLimit: { windowLimit: 120, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
