// Cache the formatter when pricing hundreds of requests across a session.
const formatters = new Map();

export function zonedParts(date, timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', weekday: 'long',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }));
  }
  const parts = Object.fromEntries(formatters.get(timeZone).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hm: `${parts.hour}:${parts.minute}`,
    label: `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`,
  };
}

export function isPeak(date, pricing) {
  const t = zonedParts(date, pricing.timeZone || 'Asia/Shanghai');
  if (!(pricing.peakDays || []).includes(t.weekday)) return false;
  if ((pricing.holidays || []).includes(t.date)) return false;
  return (pricing.peakHours || []).some((w) => {
    const [from, to] = w.split('-');
    return t.hm >= from && t.hm < to;
  });
}

// hit = cache-hit input tokens, miss = cache-miss input tokens (incl. cache writes), out = output tokens.
export function estimateCost({ hit, miss, out }, date, pricing) {
  const peak = isPeak(date, pricing);
  const p = peak ? pricing.peak : pricing.offPeak;
  const hitCost = (hit * p.cacheHit) / 1e6;
  const missCost = (miss * p.cacheMiss) / 1e6;
  const outCost = (out * p.output) / 1e6;
  const tz = pricing.timeZone || 'Asia/Shanghai';
  return { peak, hitCost, missCost, outCost, total: hitCost + missCost + outCost, local: zonedParts(date, tz).label, timeZone: tz, checked: pricing.checked };
}
