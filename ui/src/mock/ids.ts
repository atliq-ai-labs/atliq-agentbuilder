const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A small deterministic random generator (mulberry32). */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `run_01HX...`-style ids: a 10-character time part and 16 random characters. */
export function createIdFactory(rng: () => number): (prefix: string, at?: number) => string {
  let counter = 0;
  return (prefix, at = Date.now()) => {
    let time = "";
    let t = at;
    for (let i = 0; i < 10; i++) {
      time = (CROCKFORD[t % 32] as string) + time;
      t = Math.floor(t / 32);
    }
    let rand = "";
    counter += 1;
    for (let i = 0; i < 16; i++) rand += CROCKFORD[Math.floor(rng() * 32)] as string;
    // make the last characters unique even with a repeating generator
    rand = rand.slice(0, 13) + (CROCKFORD[(counter >> 10) % 32] as string) + (CROCKFORD[(counter >> 5) % 32] as string) + (CROCKFORD[counter % 32] as string);
    return `${prefix}_${time}${rand}`;
  };
}
