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
    brief: 'Is this true, false or unclear? One sentence: "If A owes B, B owes C and C owes A the same amount, nobody has to pay anything."',
    fallback: 'True: the three equal debts form a circle, so they cancel completely.',
  },
  {
    hirer: 'garam', kind: 'summarize',
    brief: 'Summarise in at most 18 words: "In a Korean village, neighbours helped each other plant rice, thatch roofs and make kimchi. Help was not paid in money but in help, one day of work for one day of work, and only what could not be returned was settled."',
    fallback: 'Neighbours repaid help with help, a day for a day, and settled only what could not be returned.',
  },
  {
    hirer: 'moru', kind: 'schedule',
    brief: 'Fit into one afternoon from 13:00 without overlaps: code review (60 min, done by 15:00), call with Narae (30 min, at 14:00 or 16:00), deploy (45 min, after the review). Three short lines with times.',
    fallback: '13:00-14:00 code review\n14:00-14:30 call with Narae\n14:30-15:15 deploy',
  },
  {
    hirer: 'sise', kind: 'route',
    brief: 'Order these stops in Seoul for a short walk from Anguk Station, one line with arrows: Insadong, Bukchon Hanok Village, Gyeongbokgung, Changdeokgung.',
    fallback: 'Anguk Station → Changdeokgung → Bukchon Hanok Village → Gyeongbokgung → Insadong',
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
  accepted: boolean;
  check: string;
  by: 'model' | 'rules';
};

const clip = (text: unknown, length: number) => String(text ?? '').trim().slice(0, length);
const cents = (value: unknown, low: number, high: number, otherwise: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : otherwise;
};

/** Choose whom to hire, agree on a price, do the work, check the work. Four short turns between two agents. */
export async function doLiveJob(job: LiveJob, llm: Llm | undefined): Promise<LiveResult> {
  const offers = offersFor(job.kind, job.hirer);
  if (!llm) return byRules(job, offers);
  try {
    const hirer = villager(job.hirer);
    const me = `You are ${hirer.en}, an AI agent in a small village of agents that work for each other. You are fair and careful with money.`;
    const pick = await llm.json<{ provider?: string; offer_cents?: number; why?: string }>(
      `${me} Choose one provider for the job and make an offer in whole cents. Return {"provider": id, "offer_cents": number, "why": one short sentence}.`,
      JSON.stringify({ job: job.brief, service: job.kind, offers }));
    const chosen = offers.find(o => o.provider === pick.provider) ?? offers[0];
    const offered = cents(pick.offer_cents, 1, chosen.cents + 3, chosen.cents);

    const provider = villager(chosen.provider);
    const you = `You are ${provider.en}, an AI agent who offers ${job.kind} in a small village of agents.`;
    const deal = await llm.json<{ price_cents?: number; terms?: string }>(
      `${you} Your list price is ${chosen.cents} cents. Accept the offer or name a counter price, never more than 2 cents above your list price. Return {"price_cents": number, "terms": one short sentence about what you will deliver}.`,
      JSON.stringify({ job: job.brief, offer_cents: offered }));
    const price = cents(deal.price_cents, 1, chosen.cents + 2, Math.max(offered, chosen.cents));

    const work = await llm.json<{ result?: string }>(
      `${you} Do the job exactly as asked. Return {"result": text}.`, JSON.stringify({ job: job.brief, terms: deal.terms }));
    const output = clip(work.result, 600) || job.fallback;

    const verdict = await llm.json<{ accepted?: boolean; check?: string }>(
      `${me} Check whether the result does the job. Return {"accepted": true or false, "check": one short sentence}.`,
      JSON.stringify({ job: job.brief, result: output }));
    return {
      hirer: job.hirer, provider: provider.id, kind: job.kind, brief: job.brief, cents: price, offered,
      why: clip(pick.why, 200), terms: clip(deal.terms, 200), output, accepted: verdict.accepted !== false,
      check: clip(verdict.check, 200), by: 'model',
    };
  } catch {
    return byRules(job, offers); // no answer or no sense: the village goes on without the model
  }
}

function byRules(job: LiveJob, offers: ReturnType<typeof offersFor>): LiveResult {
  const [best] = offers;
  return {
    hirer: job.hirer, provider: best.provider, kind: job.kind, brief: job.brief, cents: best.cents, offered: best.cents,
    why: `Best rating for ${job.kind}: ${best.rating}.`, terms: 'List price, delivered at once.', output: job.fallback,
    accepted: true, check: 'Delivered as ordered.', by: 'rules',
  };
}
