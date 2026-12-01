import type { Llm } from './llm.ts';
import { offersFor, villager, type ServiceKind } from './villagers.ts';

/** A real small job, thought through by the agents themselves when a model is available. */
export type LiveJob = { hirer: string; kind: ServiceKind; brief: string; fallback: string };

export const LIVE_JOBS: LiveJob[] = [
  {
    hirer: 'byeol', kind: 'translate',
    brief: 'Translate into English: "장날이 되면 주고받은 품을 셈하고, 남은 것만 갚는다."',
    fallback: 'On market day the work given and received is counted, and only what is left is repaid.',
  },
  {
    hirer: 'dure', kind: 'review',
    brief: 'Name the bug in one or two sentences: function total(items) { let sum; for (const item of items) sum += item.price; return sum; }',
    fallback: 'sum starts as undefined, so the result is NaN. Start it at 0.',
  },
  {
    hirer: 'bora', kind: 'factcheck',
    brief: 'Is this true, false or unclear? One sentence: "The Korean alphabet, Hangul, was published in 1446."',
    fallback: 'True: King Sejong published Hangul in 1446.',
  },
  {
    hirer: 'garam', kind: 'summarize',
    brief: 'Summarise in at most 18 words: "In a Korean village, neighbours helped each other plant rice, thatch roofs and make kimchi. Help was not paid in money but in help, one day of work for one day of work, and only what could not be returned was settled."',
    fallback: 'Neighbours repaid help with help, a day for a day, and settled only what could not be returned.',
  },
  {
    hirer: 'narae', kind: 'clean',
    brief: 'Turn into one line of JSON, a list of objects with the keys name and cents: "Ondal four cents, Byeol three cents".',
    fallback: '[{"name":"Ondal","cents":4},{"name":"Byeol","cents":3}]',
  },
  {
    hirer: 'cham', kind: 'caption',
    brief: 'Write a caption of at most eight words for this picture: a hand presses a red seal onto handmade paper.',
    fallback: 'A hand presses a red seal onto paper',
  },
];

export type LiveResult = {
  hirer: string;
  provider: string;
  kind: ServiceKind;
  brief: string;
  cents: number;
  offered: number;
  why: string;
  terms: string;
  output: string;
  /** Both named the same price. Without that nothing is done and nothing is owed. */
  deal: boolean;
  accepted: boolean;
  check: string;
  by: 'model' | 'rules';
};

const clip = (text: unknown, length: number) => String(text ?? '').trim().slice(0, length);
const cents = (value: unknown, low: number, high: number, otherwise: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : otherwise;
};

/** Choose whom to hire, agree on a price, do the work, check the work. The hirer has the last word on the price. */
export async function doLiveJob(job: LiveJob, llm: Llm | undefined): Promise<LiveResult> {
  const offers = offersFor(job.kind, job.hirer);
  if (!llm) return byRules(job, offers);
  try {
    const hirer = villager(job.hirer);
    const me = `You are ${hirer.en}, an AI agent in a small village of agents that work for each other. You are fair and careful with money.`;
    const pick = await llm.json<{ provider?: string; offer_cents?: number; why?: string }>(
      `${me} Choose one provider for the job and make an offer in whole cents, at most its list price. Return {"provider": id, "offer_cents": number, "why": one short sentence}.`,
      JSON.stringify({ job: job.brief, service: job.kind, offers }));
    const chosen = offers.find(o => o.provider === pick.provider) ?? offers[0];
    const offered = cents(pick.offer_cents, 1, chosen.cents, chosen.cents);

    const provider = villager(chosen.provider);
    const you = `You are ${provider.en}, an AI agent who offers ${job.kind} in a small village of agents.`;
    const deal = await llm.json<{ price_cents?: number; terms?: string }>(
      `${you} Your list price is ${chosen.cents} cents. Accept the offer or name a counter price, at most your list price. Return {"price_cents": number, "terms": one short sentence about what you will deliver}.`,
      JSON.stringify({ job: job.brief, offer_cents: offered }));
    const price = cents(deal.price_cents, 1, chosen.cents, offered);
    const told = {
      hirer: job.hirer, provider: provider.id, kind: job.kind, brief: job.brief, cents: Math.min(price, offered), offered,
      why: clip(pick.why, 200), terms: clip(deal.terms, 200), by: 'model' as const,
    };
    if (price > offered) {
      // More than it offered: only if the hirer says so.
      const reply = await llm.json<{ agree?: boolean; why?: string }>(
        `${me} You offered ${offered} cents, ${provider.en} asks for ${price}. Return {"agree": true or false, "why": one short sentence}.`,
        JSON.stringify({ job: job.brief }));
      if (reply.agree !== true) return { ...told, cents: price, deal: false, accepted: false, output: '', check: clip(reply.why, 200) };
      told.cents = price;
    }

    const work = await llm.json<{ result?: string }>(
      `${you} Do the job exactly as asked. Return {"result": text}.`, JSON.stringify({ job: job.brief, terms: deal.terms }));
    const output = clip(work.result, 600) || job.fallback;

    const verdict = await llm.json<{ accepted?: boolean; check?: string }>(
      `${me} Check the result against the job. Accept it unless something the job asks for is clearly missing or wrong. Return {"accepted": true or false, "check": one short sentence that says why}.`,
      JSON.stringify({ job: job.brief, result: output }));
    return { ...told, deal: true, output, accepted: verdict.accepted === true, check: clip(verdict.check, 200) };
  } catch {
    return byRules(job, offers); // no answer or no sense: the village goes on without the model
  }
}

function byRules(job: LiveJob, offers: ReturnType<typeof offersFor>): LiveResult {
  const [best] = offers;
  return {
    hirer: job.hirer, provider: best.provider, kind: job.kind, brief: job.brief, cents: best.cents, offered: best.cents,
    why: `Best rating for ${job.kind}: ${best.rating}.`, terms: 'List price, delivered at once.', output: job.fallback,
    deal: true, accepted: true, check: 'Delivered as ordered.', by: 'rules',
  };
}
