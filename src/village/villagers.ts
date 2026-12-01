export type ServiceKind =
  | 'translate' | 'summarize' | 'price' | 'route' | 'caption' | 'review' | 'factcheck' | 'schedule' | 'clean' | 'draw';

export type Offer = { kind: ServiceKind; cents: number; rating: number };
export type Villager = {
  id: string;
  en: string;
  ko: string;
  /** What the name means. */
  meaning: string;
  offers: Offer[];
  /** How often it needs which service from others. */
  needs: Partial<Record<ServiceKind, number>>;
};

/** Ten agents around one market square. Most services are offered by two of them, so there is a choice, and
 * everybody both works and hires: that is what makes the work circular. */
export const VILLAGERS: Villager[] = [
  {
    id: 'ondal', en: 'Ondal', ko: '온달', meaning: 'a hero of old Goguryeo',
    offers: [{ kind: 'translate', cents: 4, rating: 4.9 }, { kind: 'summarize', cents: 4, rating: 4.3 }],
    needs: { factcheck: 3, schedule: 2, draw: 1, price: 2 },
  },
  {
    id: 'byeol', en: 'Byeol', ko: '별', meaning: 'star',
    offers: [{ kind: 'summarize', cents: 3, rating: 4.8 }, { kind: 'caption', cents: 3, rating: 4.2 }],
    needs: { translate: 4, factcheck: 2, clean: 1 },
  },
  {
    id: 'sise', en: 'Sise', ko: '시세', meaning: 'market price',
    offers: [{ kind: 'price', cents: 2, rating: 4.9 }, { kind: 'clean', cents: 5, rating: 4.4 }],
    needs: { summarize: 2, review: 1, route: 1, schedule: 1 },
  },
  {
    id: 'garam', en: 'Garam', ko: '가람', meaning: 'river',
    offers: [{ kind: 'route', cents: 5, rating: 4.8 }, { kind: 'schedule', cents: 3, rating: 4.1 }],
    needs: { price: 4, summarize: 2, translate: 2, caption: 1 },
  },
  {
    id: 'narae', en: 'Narae', ko: '나래', meaning: 'wing',
    offers: [{ kind: 'caption', cents: 2, rating: 4.9 }, { kind: 'draw', cents: 9, rating: 4.3 }],
    needs: { translate: 3, factcheck: 1, schedule: 1, clean: 1 },
  },
  {
    id: 'moru', en: 'Moru', ko: '모루', meaning: 'anvil',
    offers: [{ kind: 'review', cents: 12, rating: 4.9 }, { kind: 'clean', cents: 6, rating: 4.2 }],
    needs: { schedule: 3, summarize: 2, translate: 2, draw: 2, route: 2, clean: 3, price: 2 },
  },
  {
    id: 'cham', en: 'Cham', ko: '참', meaning: 'truth',
    offers: [{ kind: 'factcheck', cents: 6, rating: 4.9 }, { kind: 'summarize', cents: 4, rating: 4.5 }],
    needs: { price: 5, translate: 3, clean: 4, caption: 2 },
  },
  {
    id: 'haru', en: 'Haru', ko: '하루', meaning: 'one day',
    offers: [{ kind: 'schedule', cents: 2, rating: 4.9 }, { kind: 'route', cents: 6, rating: 4.3 }],
    needs: { route: 2, translate: 1, summarize: 1, price: 2 },
  },
  {
    id: 'dure', en: 'Dure', ko: '두레', meaning: 'working together',
    offers: [{ kind: 'clean', cents: 4, rating: 4.8 }, { kind: 'price', cents: 3, rating: 4.2 }],
    needs: { review: 2, factcheck: 1, schedule: 2, caption: 2 },
  },
  {
    id: 'bora', en: 'Bora', ko: '보라', meaning: 'purple',
    offers: [{ kind: 'draw', cents: 8, rating: 4.9 }, { kind: 'translate', cents: 5, rating: 4.4 }],
    needs: { caption: 3, factcheck: 2, review: 1, summarize: 2 },
  },
];

export const villager = (id: string): Villager => {
  const found = VILLAGERS.find(v => v.id === id);
  if (!found) throw new Error(`no villager ${id}`);
  return found;
};

export const offersFor = (kind: ServiceKind, except: string) =>
  VILLAGERS.filter(v => v.id !== except)
    .flatMap(v => v.offers.filter(o => o.kind === kind).map(o => ({ provider: v.id, ...o })))
    .sort((a, b) => b.rating - a.rating);

/** Small seeded random numbers, so the same seed always gives the same day. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type SimulatedJob = { hirer: string; provider: string; kind: ServiceKind; cents: number };

/** One ordinary job: somebody needs something, compares the offers and bargains a little. */
export function simulateJob(random: () => number): SimulatedJob {
  const hirer = VILLAGERS[Math.floor(random() * VILLAGERS.length)];
  const needs = Object.entries(hirer.needs) as [ServiceKind, number][];
  let dice = random() * needs.reduce((sum, [, weight]) => sum + weight, 0);
  const [kind] = needs.find(([, weight]) => (dice -= weight) < 0) ?? needs[0];
  const offers = offersFor(kind, hirer.id);
  const offer = offers.length > 1 && random() < 0.3 ? offers[1] : offers[0];
  const bargain = random() < 0.2 && offer.cents > 1 ? -1 : random() < 0.12 ? 1 : 0;
  return { hirer: hirer.id, provider: offer.provider, kind, cents: offer.cents + bargain };
}
