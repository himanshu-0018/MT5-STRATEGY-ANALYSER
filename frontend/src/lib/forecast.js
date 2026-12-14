/**
 * Rest-of-month forecasting.
 *
 * The calendar knows every past trading day. When a month is still running,
 * the interesting question is not "what did I make" but "what is the worst
 * realistic close". There is no single right way to answer that, so this module
 * runs several independent estimators and reports the spread:
 *
 *   sameDom   the worst result each remaining day-of-month has ever produced
 *   weekday   the worst result each remaining weekday has ever produced
 *   p5        the 5th percentile of all historical trading days
 *   worstMonth the daily average of the worst month on record
 *   streak    the worst run of exactly the remaining number of trading days
 *   pace      the current month's own pace (no pessimism, for reference)
 *
 * Everything is computed from trading days that actually traded, so a quiet
 * month does not get diluted by calendar days with no trades.
 */

const DAY_MS = 86400000;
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

/**
 * @param {object} p   portfolio (needs p.days and p.months)
 * @param {object} [opts] { monthKey } - defaults to the month of the last trade
 * @returns {object|null}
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
  if (!histValues.length) {
    return { monthKey, lastDayKey, mtd, mtdDays: mtdDays.length, remaining: remainingKeys, daysLeft, methods: [], worst: null, median: null, mean: null, perDay: {}, thin: true };
  }

  const p5 = percentile(histValues, 0.05);
  const byDom = new Map();
  const byWeekday = new Map();
  for (const d of hist) {
    const dom = dayNumber(d.key);
    if (!byDom.has(dom)) byDom.set(dom, []);
    byDom.get(dom).push(d.total);
    const wd = weekdayOf(d.key);
    if (!byWeekday.has(wd)) byWeekday.set(wd, []);
    byWeekday.get(wd).push(d.total);
  }

  // per remaining day: the most pessimistic of its own day-of-month, its
  // weekday and a bad generic day
  const perDay = {};
  const perDayValues = remainingKeys.map((key) => {
    const domWorst = byDom.has(dayNumber(key)) ? min(byDom.get(dayNumber(key))) : p5;
    const wdWorst = byWeekday.has(weekdayOf(key)) ? min(byWeekday.get(weekdayOf(key))) : p5;
    const est = Math.min(domWorst, wdWorst, p5);
    perDay[key] = est;
    return est;
  });

  const methods = [];
  const add = (key, label, perDayRate, note) => {
    if (!Number.isFinite(perDayRate)) return;
    methods.push({ key, label, perDay: perDayRate, projected: mtd + perDayRate * daysLeft, note });
  };

  // 1. day-of-month worst
  const domRates = remainingKeys.map((k) => (byDom.has(dayNumber(k)) ? min(byDom.get(dayNumber(k))) : p5));
  add("sameDom", "Worst same day-of-month", mean(domRates), `worst ${daysLeft} matching days in history`);

  // 2. weekday worst
  const wdRates = remainingKeys.map((k) => (byWeekday.has(weekdayOf(k)) ? min(byWeekday.get(weekdayOf(k))) : p5));
  add("weekday", "Worst same weekday", mean(wdRates), "Mondays vs Fridays differ");

  // 3. bad generic day
  add("p5", "5th percentile day", p5, `a day worse than 95% of ${histValues.length} days`);

  // 4. worst month's daily pace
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
  if (worstMonth) {
    add("worstMonth", "Worst month's daily pace", worstMonth.rate, `${MONTH_SHORT[+worstMonth.mk.slice(5, 7) - 1]} ${worstMonth.mk.slice(0, 4)} (${worstMonth.days} days)`);
  }

  // 5. worst run of exactly `daysLeft` trading days
  if (daysLeft > 0) {
    if (histValues.length >= daysLeft) {
      let worst = Infinity;
      let running = histValues.slice(0, daysLeft).reduce((s, v) => s + v, 0);
      worst = running;
      for (let i = daysLeft; i < histValues.length; i += 1) {
        running += histValues[i] - histValues[i - daysLeft];
        if (running < worst) worst = running;
      }
      add("streak", `Worst ${daysLeft}-day run`, worst / daysLeft, `the worst ${daysLeft} consecutive trading days on record`);
    } else {
      add("streak", `Worst ${daysLeft}-day run`, min(histValues), "history shorter than the remaining days");
    }
  }

  // 6. the dashed calendar days: each remaining day takes its own worst case
  const perDayEstimate = daysLeft ? perDayValues.reduce((s, v) => s + v, 0) / daysLeft : 0;
  add("perDay", "Worst day by day", perDayEstimate, "each remaining day takes its own worst case");

  // 7. neutral reference: how the month is actually going
  add("pace", "This month's pace (no pessimism)", mtd / mtdDays.length, `${mtdDays.length} trading days so far`);

  const projections = methods.map((m) => m.projected);

  return {
    monthKey,
    lastDayKey,
    mtd,
    mtdDays: mtdDays.length,
    remaining: remainingKeys,
    daysLeft,
    perDay,
    methods,
    // the calendar cells use the pessimistic per-day figure; the headline uses
    // the spread across methods so one weird estimator cannot dominate
    worst: { perDay: (Math.min(...projections) - mtd) / Math.max(1, daysLeft), total: Math.min(...projections) },
    median: { perDay: median(projections) === 0 ? 0 : (median(projections) - mtd) / Math.max(1, daysLeft), total: median(projections) },
    mean: { perDay: (mean(projections) - mtd) / Math.max(1, daysLeft), total: mean(projections) },
    best: { total: Math.max(...projections) },
    thin: histValues.length < 20,
  };
}
