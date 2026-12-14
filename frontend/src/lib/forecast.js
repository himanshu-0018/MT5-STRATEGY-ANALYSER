/**
 * Rest-of-month forecasting.
 *
 * The first version estimated each remaining day independently as the worst of
 * its day-of-month / weekday / a bad generic day. That is not a "worst case",
 * it is "every day is its own worst day ever": a profitable book showed 15 red
 * cells in a row, which never happens in real trading.
 *
 * This version replays REAL historical stretches instead. Take the length of the
 * rest of the month (N trading days) and slide a window of that length over the
 * whole history. Each window is a real run of days - the mix of wins and losses
 * you actually get - and the scenarios are windows picked by their total:
 *
 *   worst    the 5th percentile window  (a bad stretch, still realistic)
 *   typical  the median window
 *   best     the 95th percentile window
 *
 * The per-day numbers are the actual daily results of the chosen window, laid
 * onto the remaining weekdays, so the cells always sum exactly to the scenario
 * total and they carry the real win/loss rhythm.
 *
 * A handful of single-day estimators are still reported alongside the scenarios
 * for reference (median and worst day-of-month, percentile days, worst month's
 * pace, current pace).
 */

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const dayNumber = (key) => Number(key.slice(8, 10));
const monthOfKey = (key) => key.slice(0, 7);
const weekdayOf = (key) => new Date(Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10))).getUTCDay();
const isWeekday = (key) => { const w = weekdayOf(key); return w !== 0 && w !== 6; };

/** Every weekday from `fromKey` (exclusive) to the end of that month. */
function weekdaysAfter(fromKey) {
  const out = [];
  const y = +fromKey.slice(0, 4);
  const m = +fromKey.slice(5, 7) - 1;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  for (let d = dayNumber(fromKey) + 1; d <= lastDay; d += 1) {
    const key = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (isWeekday(key)) out.push(key);
  }
  return out;
}

/** Linear-interpolated percentile of a sorted-ish array (does not mutate). */
export function percentile(values, q) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const pos = q * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

const min = (a) => a.reduce((m, v) => (v < m ? v : m), Infinity);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const median = (a) => (a.length ? percentile(a, 0.5) : 0);

/** Sliding windows of exactly `n` daily results: [{ sum, days }]. */
export function rollingWindows(values, n) {
  if (n <= 0 || !values.length) return [];
  if (values.length <= n) return [{ sum: values.reduce((s, v) => s + v, 0), days: values.slice() }];
  const out = [];
  let sum = values.slice(0, n).reduce((s, v) => s + v, 0);
  out.push({ sum, days: values.slice(0, n) });
  for (let i = n; i < values.length; i += 1) {
    sum += values[i] - values[i - n];
    out.push({ sum, days: values.slice(i - n + 1, i + 1) });
  }
  return out;
}

const windowAt = (list, q) => {
  const sorted = [...list].sort((a, b) => a.sum - b.sum);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
};

export const SCENARIOS = [
  { key: "worst", label: "Worst case", q: 0.05, hint: "5th percentile stretch - a bad run, but one that actually happened" },
  { key: "typical", label: "Typical", q: 0.5, hint: "median stretch of the same length" },
  { key: "best", label: "Best case", q: 0.95, hint: "95th percentile stretch - a good run" },
];

/**
 * @param {object} p   portfolio (needs p.days)
 * @param {object} [opts] { monthKey } - defaults to the month of the last trade
 */
export function forecastMonth(p, opts = {}) {
  const allDays = (p && p.days) || [];
  if (!allDays.length) return null;

  const lastDay = allDays[allDays.length - 1];
  const monthKey = opts.monthKey || monthOfKey(lastDay.key);
  const mtdDays = allDays.filter((d) => monthOfKey(d.key) === monthKey);
  if (!mtdDays.length) return null;

  const lastDayKey = mtdDays[mtdDays.length - 1].key;
  const remainingKeys = weekdaysAfter(lastDayKey);
  const mtd = mtdDays.reduce((s, d) => s + d.total, 0);
  const daysLeft = remainingKeys.length;

  // history = everything outside the month being forecast
  const hist = allDays.filter((d) => monthOfKey(d.key) !== monthKey);
  const histValues = hist.map((d) => d.total);
  const empty = {
    monthKey, lastDayKey, mtd, mtdDays: mtdDays.length, remaining: remainingKeys, daysLeft,
    scenarios: {}, scenarioList: [], methods: [], perDay: {}, worst: null, median: null, mean: null, thin: true,
  };
  if (!histValues.length) return empty;

  // ── scenarios: real stretches of exactly the remaining length ─────────────
  const wins = daysLeft > 0 ? rollingWindows(histValues, daysLeft) : [];
  const scenarios = {};
  for (const s of (daysLeft > 0 ? SCENARIOS : [])) {
    const w = windowAt(wins, s.q);
    const perDay = {};
    remainingKeys.forEach((key, i) => { perDay[key] = w.days[i % w.days.length]; });
    scenarios[s.key] = {
      key: s.key,
      label: s.label,
      hint: s.hint,
      total: mtd + w.sum,
      delta: w.sum,
      perDay,
      days: w.days,
      wins: w.days.filter((v) => v > 0).length,
      losses: w.days.filter((v) => v < 0).length,
      bestDay: Math.max(...w.days),
      worstDay: Math.min(...w.days),
    };
  }

  // ── single-day reference estimators ──────────────────────────────────────
  const p5 = percentile(histValues, 0.05);
  const p25 = percentile(histValues, 0.25);
  const byDom = new Map();
  for (const d of hist) {
    const dom = dayNumber(d.key);
    if (!byDom.has(dom)) byDom.set(dom, []);
    byDom.get(dom).push(d.total);
  }

  const methods = [];
  const add = (key, label, perDayRate, note) => {
    if (!Number.isFinite(perDayRate)) return;
    methods.push({ key, label, perDay: perDayRate, projected: mtd + perDayRate * daysLeft, note });
  };
  const domMedians = remainingKeys.map((k) => (byDom.has(dayNumber(k)) ? median(byDom.get(dayNumber(k))) : p5));
  const domWorst = remainingKeys.map((k) => (byDom.has(dayNumber(k)) ? min(byDom.get(dayNumber(k))) : p5));
  add("sameDom", "Median day-of-month", mean(domMedians), "how these dates usually go");
  add("worstDom", "Worst day-of-month (old method)", mean(domWorst), "the all-red method, kept for comparison");
  add("p5", "5th percentile day", p5, `a day worse than 95% of ${histValues.length} days`);
  add("p25", "25th percentile day", p25, "a below-average day");

  const byMonth = new Map();
  for (const d of hist) {
    const mk = monthOfKey(d.key);
    if (!byMonth.has(mk)) byMonth.set(mk, []);
    byMonth.get(mk).push(d);
  }
  let worstMonth = null;
  for (const [mk, list] of byMonth) {
    const total = list.reduce((s, d) => s + d.total, 0);
    const rate = total / list.length;
    if (!worstMonth || rate < worstMonth.rate) worstMonth = { mk, total, rate, days: list.length };
  }
  if (worstMonth) add("worstMonth", "Worst month's daily pace", worstMonth.rate, `${MONTH_SHORT[+worstMonth.mk.slice(5, 7) - 1]} ${worstMonth.mk.slice(0, 4)} (${worstMonth.days} days)`);
  add("pace", "This month's pace (no pessimism)", mtd / mtdDays.length, `${mtdDays.length} trading days so far`);

  const scenarioList = (daysLeft > 0 ? SCENARIOS : []).map((s) => scenarios[s.key]).filter(Boolean);
  const totals = scenarioList.map((s) => s.total);

  return {
    monthKey,
    lastDayKey,
    mtd,
    mtdDays: mtdDays.length,
    remaining: remainingKeys,
    daysLeft,
    scenarios,
    scenarioList,
    methods,
    // kept for callers that want a single number
    worst: scenarios.worst ? { perDay: scenarios.worst.delta / daysLeft, total: scenarios.worst.total } : { perDay: 0, total: mtd },
    median: scenarios.typical ? { perDay: scenarios.typical.delta / daysLeft, total: scenarios.typical.total } : { perDay: 0, total: mtd },
    mean: totals.length ? { perDay: (mean(totals) - mtd) / daysLeft, total: mean(totals) } : { perDay: 0, total: mtd },
    best: { total: totals.length ? Math.max(...totals) : mtd },
    // default per-day view (the worst realistic stretch)
    perDay: scenarios.worst ? scenarios.worst.perDay : {},
    thin: histValues.length < 20,
  };
}
