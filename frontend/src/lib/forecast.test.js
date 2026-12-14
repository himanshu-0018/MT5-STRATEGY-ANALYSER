import { forecastMonth, percentile, rollingWindows } from "./forecast";

/** Build a portfolio with one day per weekday from `from` to `to`, value = fn(date). */
function makePortfolio(from, to, fn) {
  const days = [];
  let t = Date.UTC(...from);
  const end = Date.UTC(...to);
  while (t <= end) {
    const d = new Date(t);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) {
      const key = d.toISOString().slice(0, 10);
      const total = fn(d, key);
      days.push({ key, day: key, time: t, total, trades: 1, wins: total > 0 ? 1 : 0, losses: total < 0 ? 1 : 0, deals: [] });
    }
    t += 86400000;
  }
  const months = new Map();
  for (const d of days) {
    const mk = d.key.slice(0, 7);
    months.set(mk, (months.get(mk) || 0) + d.total);
  }
  return { start: 1000, days, months: [...months.entries()].map(([key, total]) => ({ key, total })) };
}

const spec = (d) => 0;

describe("percentile", () => {
  test("interpolates", () => {
    expect(percentile([1, 2, 3, 4, 5], 0)).toBe(1);
    expect(percentile([1, 2, 3, 4, 5], 1)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([10, 20], 0.5)).toBe(15);
  });
});

describe("rest-of-month forecast", () => {
  // full 2025 + Jan 2026 up to the 14th (a Wednesday)
  const p = makePortfolio([2025, 0, 1], [2026, 0, 14], (d, key) => {
    const dom = +key.slice(8);
    const wd = d.getUTCDay();
    // a simple repeatable pattern: Fridays bad, 13th terrible
    if (dom === 13) return -80;
    if (wd === 5) return -25;
    return 10;
  });
  const f = forecastMonth(p);

  test("forecasts the month of the last trade", () => {
    expect(f.monthKey).toBe("2026-01");
    expect(f.lastDayKey).toBe("2026-01-14");
    expect(f.daysLeft).toBeGreaterThan(10);
    expect(f.remaining.every((k) => k > "2026-01-14")).toBe(true);
    expect(f.remaining.every((k) => ![0, 6].includes(new Date(`${k}T00:00:00Z`).getUTCDay()))).toBe(true);
  });

  test("month-to-date is the actual sum, not an estimate", () => {
    const mtd = p.days.filter((d) => d.key.startsWith("2026-01")).reduce((s, d) => s + d.total, 0);
    expect(f.mtd).toBeCloseTo(mtd, 6);
  });

  test("scenarios are ordered worst < typical < best", () => {
    expect(f.scenarios.worst.total).toBeLessThanOrEqual(f.scenarios.typical.total);
    expect(f.scenarios.typical.total).toBeLessThanOrEqual(f.scenarios.best.total);
    expect(f.worst.total).toBe(f.scenarios.worst.total);
  });

  test("a worst case is a real stretch, not 15 red days in a row", () => {
    // the replayed window must contain the real mix of wins and losses
    const w = f.scenarios.worst;
    expect(w.days).toHaveLength(f.daysLeft);
    expect(w.wins + w.losses).toBeLessThanOrEqual(f.daysLeft);
    expect(w.bestDay).toBeGreaterThanOrEqual(Math.max(...w.days) - 1e-9);
    // at least some days of a real stretch are not losses
    expect(w.wins).toBeGreaterThan(0);
  });

  test("cells sum exactly to the scenario total", () => {
    for (const s of f.scenarioList) {
      const sum = Object.values(s.perDay).reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(s.delta, 6);
      expect(f.mtd + sum).toBeCloseTo(s.total, 6);
    }
  });

  test("every method projects from the same month-to-date base", () => {
    for (const m of f.methods) {
      expect(m.projected).toBeCloseTo(f.mtd + m.perDay * f.daysLeft, 6);
    }
  });

  test("rolling windows keep the real daily values", () => {
    const vals = [1, -2, 3, -4, 5];
    const w = rollingWindows(vals, 2);
    expect(w).toHaveLength(4);
    expect(w[0].days).toEqual([1, -2]);
    expect(w[3].days).toEqual([-4, 5]);
    expect(w[3].sum).toBe(1);
  });

  test("every remaining day has a value in every scenario", () => {
    expect(Object.keys(f.perDay)).toHaveLength(f.daysLeft);
    for (const s of f.scenarioList) {
      for (const k of f.remaining) expect(Number.isFinite(s.perDay[k])).toBe(true);
    }
  });

  test("a finished month has nothing left to forecast", () => {
    const done = makePortfolio([2025, 0, 1], [2025, 1, 28], () => 5);
    const g = forecastMonth(done, { monthKey: "2024-12" });
    expect(g).toBeNull(); // no days in that month at all
    const h = forecastMonth(done); // Feb 2025 - complete month
    expect(h.daysLeft).toBe(0);
    expect(h.methods.length).toBeGreaterThan(0);
  });

  test("says when the history is too short to trust", () => {
    const tiny = makePortfolio([2026, 0, 1], [2026, 0, 6], () => 4);
    const g = forecastMonth(tiny);
    expect(g.thin).toBe(true);
  });
});
