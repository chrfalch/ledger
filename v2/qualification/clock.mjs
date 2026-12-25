// A shared, movable clock for the LLP 0023 qualification runs. Loaded with
// `node --import`, it adds the number of milliseconds in the file that
// QUALIFY_CLOCK names to Date, plus QUALIFY_SKEW for a dispatcher whose clock
// is off. The host and every dispatcher process read the same file, so the
// harness can move them past a deadline together without waiting.
import { readFileSync } from 'node:fs';

const file = process.env.QUALIFY_CLOCK;
const skew = Number(process.env.QUALIFY_SKEW ?? 0) || 0;
if (file) {
  const Real = Date;
  const realNow = Real.now.bind(Real);
  const offset = () => { try { return (Number(readFileSync(file, 'utf8')) || 0) + skew; } catch { return skew; } };
  class Shifted extends Real {
    constructor(...args) { if (args.length) super(...args); else super(realNow() + offset()); }
    static now() { return realNow() + offset(); }
  }
  globalThis.Date = Shifted;
}
