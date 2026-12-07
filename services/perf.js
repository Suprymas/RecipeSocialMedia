// Time-behaviour measurement helpers (KD2, ISO/IEC 25010 "Time behaviour").
// Uses the global Performance API (performance.now()) that React Native and
// browsers both provide. Results are printed to the console as
//   [PERF] <name> items=<n> <ms> ms
// so they can be read from Metro / logcat / browser console.

const starts = new Map();

const now = () => globalThis.performance?.now?.() ?? Date.now();

export const perfStart = (name) => {
  starts.set(name, now());
};

export const perfEnd = (name, items) => {
  const t0 = starts.get(name);
  if (t0 == null) return null;
  starts.delete(name);
  const ms = now() - t0;
  console.log(`[PERF] ${name} items=${items} ${ms.toFixed(1)} ms`);
  return ms;
};
