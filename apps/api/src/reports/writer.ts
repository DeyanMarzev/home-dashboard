import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { ReportTextSchema, type ReportText } from '@home/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { ReportDigest } from './digest.js';

/**
 * Writes the report text from the digest (docs/11-reports.md): Claude when an API key is
 * set, else (or when the call fails) a plain version the dashboard writes itself, so a
 * report always goes out.
 */

export const DEFAULT_REPORT_MODEL = 'claude-haiku-5-5';

/** Stable, so it can be reviewed in one place; the digest goes in the user message. */
export const SYSTEM_PROMPT = `You write a short report about a family home in the UK, for the people who live there, from a JSON digest of facts their home dashboard measured.

Use only facts in the digest. Never invent or estimate numbers, and never give advice the data doesn't support. British English, plain and friendly, no jargon, no emoji, no exclamation marks.

Keep it short:
- headline: one sentence of at most 90 characters, the single most useful thing to know this morning.
- highlights: 3 to 6 short sentences, most important first. Pick what's notable (changes against the usual, anything unusual, what's coming today) rather than listing every number.
- attention: only things that need doing or watching (a fault, an open warning, bins to put out); an empty list when all is well.
- tip: at most one practical suggestion grounded in the data, or null.

Durations come written out ("7 hours and 48 minutes"): keep them in hours and minutes, never turn them into a number of minutes.

Each section says how fresh its data is ("data"). Energy arrives a day late and water three days late: name the day a figure is for instead of calling it last night's. Ignore sections that are null or empty. Temperatures in °C, money in £, energy in kWh, water in litres. Use room names as given.

For a weekly report, sum up the week and compare it with the week before where the digest has both.`;

/** The part of the SDK client used here (tests pass a fake). */
export interface ReportModelClient {
  messages: Pick<Anthropic['messages'], 'parse'>;
}

export interface WrittenReport {
  text: ReportText;
  /** Null when the dashboard wrote it itself. */
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** Keeps a model's answer within the shape the app shows, whatever it sent. */
function tidy(t: ReportText): ReportText {
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
  return {
    headline: clean(t.headline).slice(0, 140),
    highlights: t.highlights.map(clean).filter(Boolean).slice(0, 6),
    attention: t.attention.map(clean).filter(Boolean).slice(0, 4),
    tip: t.tip ? clean(t.tip) || null : null,
  };
}

export async function writeReport(
  digest: ReportDigest,
  opts: { client: ReportModelClient | null; model: string; log: FastifyBaseLogger },
): Promise<WrittenReport> {
  if (opts.client) {
    try {
      const response = await opts.client.messages.parse({
        model: opts.model,
        max_tokens: 16000,
        system: SYSTEM_PROMPT,
        output_config: { effort: 'medium', format: zodOutputFormat(ReportTextSchema) },
        messages: [
          {
            role: 'user',
            content: `Write the ${digest.kind === 'weekly' ? 'weekly' : 'morning'} report for ${digest.date}. The digest:\n\n${digestForModel(digest)}`,
          },
        ],
      });
      if (response.stop_reason === 'refusal') {
        opts.log.warn(
          { category: response.stop_details?.category ?? null },
          'report: model declined; plain report instead',
        );
      } else if (response.stop_reason === 'max_tokens' || !response.parsed_output) {
        opts.log.warn(
          { stop: response.stop_reason },
          'report: no usable answer; plain report instead',
        );
      } else {
        return {
          text: tidy(response.parsed_output),
          model: response.model,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        };
      }
    } catch (err) {
      // Status, type and Anthropic's reason only: never the request (it holds the digest) or the key.
      if (err instanceof Anthropic.APIError) {
        // Anthropic's own explanation ("credit balance is too low", "model not found"…):
        // it never contains the key or the request.
        opts.log.warn(
          { status: err.status, type: err.name, reason: apiReason(err) },
          'report: AI call failed; plain report instead',
        );
      } else {
        opts.log.warn(
          { error: (err as Error).message.slice(0, 200) },
          'report: AI call failed; plain report instead',
        );
      }
    }
  }
  return { text: plainReport(digest), model: null, inputTokens: null, outputTokens: null };
}

/** The message inside an API error body, e.g. "Your credit balance is too low…". */
export function apiReason(err: { error?: unknown; message: string }): string {
  const body = err.error as { error?: { message?: unknown } } | undefined;
  const message = typeof body?.error?.message === 'string' ? body.error.message : err.message;
  return message.replace(/sk-ant-[\w-]+/g, '[key]').slice(0, 300);
}

// --- Durations --------------------------------------------------------------------------------

/** 468 → "7 hours and 48 minutes", 95 → "1 hour and 35 minutes", 120 → "2 hours", 45 → "45 minutes". */
export function minutesInWords(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  const hours = `${h} ${h === 1 ? 'hour' : 'hours'}`;
  const mins = `${m} ${m === 1 ? 'minute' : 'minutes'}`;
  if (h === 0) return mins;
  return m === 0 ? hours : `${hours} and ${mins}`;
}

/**
 * The digest as the model reads it: every minutes field (`boilerMinutes`, `minutesAbove1000`,
 * a day's `minutes`…) written out in hours and minutes, so the report never says "888 min".
 * The stored digest keeps the numbers.
 */
export function digestForModel(digest: ReportDigest): string {
  return JSON.stringify(digest, (key, value: unknown) =>
    typeof value === 'number' && /minutes/i.test(key) ? minutesInWords(value) : value,
  );
}

// --- The dashboard's own version -------------------------------------------------------------

interface Today {
  weather: {
    summary: string | null;
    minC: number | null;
    maxC: number | null;
    rainChancePercent: number | null;
  } | null;
  metOfficeWarnings: string[];
  binCollections: { when: string; bins: string[] }[];
}

/** A short factual report from the digest alone, no AI. */
export function plainReport(d: ReportDigest): ReportText {
  const highlights: string[] = [];
  const attention: string[] = [];
  const today = d.today as Today | null;

  const w = today?.weather;
  const weatherLine =
    w && w.maxC !== null
      ? `Today: ${w.summary ? `${w.summary.toLowerCase()}, ` : ''}${Math.round(w.minC ?? w.maxC)}–${Math.round(w.maxC)} °C${w.rainChancePercent !== null ? `, ${Math.round(w.rainChancePercent)}% chance of rain` : ''}.`
      : null;
  if (weatherLine) highlights.push(weatherLine);

  const stuffy = d.rooms.filter((r) => (r.co2Ppm?.minutesAbove1000 ?? 0) >= 30);
  for (const r of stuffy) {
    highlights.push(
      `${r.room}: CO₂ above 1000 ppm for ${minutesInWords(r.co2Ppm!.minutesAbove1000)} (peak ${r.co2Ppm!.max} ppm).`,
    );
  }
  const temps = d.rooms.filter((r) => r.temperatureC);
  if (temps.length) {
    highlights.push(
      `Rooms ranged ${Math.min(...temps.map((r) => r.temperatureC!.min))}–${Math.max(...temps.map((r) => r.temperatureC!.max))} °C over ${d.period.description}.`,
    );
  }

  const e = d.energy as {
    latestDay?: {
      date: string;
      electricityKwh: number | null;
      gasKwh: number | null;
      cost: string | null;
    };
  } | null;
  if (e?.latestDay) {
    const parts = [
      e.latestDay.electricityKwh !== null ? `${e.latestDay.electricityKwh} kWh electricity` : null,
      e.latestDay.gasKwh !== null ? `${e.latestDay.gasKwh} kWh gas` : null,
    ].filter(Boolean);
    if (parts.length)
      highlights.push(
        `Energy on ${e.latestDay.date}: ${parts.join(', ')}${e.latestDay.cost ? ` (${e.latestDay.cost})` : ''}.`,
      );
  }

  const h = d.heating as { boilerMinutes?: number; period?: string } | null;
  if (h?.boilerMinutes !== undefined)
    highlights.push(
      `Boiler on for ${minutesInWords(h.boilerMinutes)} ${h.period?.startsWith('yesterday') ? 'yesterday' : 'over the last 7 days'}.`,
    );

  const open = d.alerts.filter((a) => a.ended === null);
  for (const a of open.slice(0, 3)) attention.push(a.what.replace(' · ', ': '));
  for (const warning of today?.metOfficeWarnings ?? [])
    attention.push(warning.replace(' · ', ': '));
  for (const b of today?.binCollections ?? []) {
    attention.push(`Bins ${b.when}: ${b.bins.join(', ')}.`);
  }
  const water = d.water as { leakCheck?: string } | null;
  if (water?.leakCheck === 'leak' || water?.leakCheck === 'watch') {
    attention.push(
      `Water leak check: ${water.leakCheck === 'leak' ? 'possible leak' : 'worth watching'}.`,
    );
  }

  const headline =
    attention[0] ??
    (stuffy[0]
      ? `${stuffy[0].room} was stuffy: CO₂ above 1000 ppm for ${minutesInWords(stuffy[0].co2Ppm!.minutesAbove1000)}.`
      : (weatherLine ?? 'All quiet at home.'));
  return {
    headline: headline.slice(0, 140),
    highlights: highlights.slice(0, 6),
    attention: attention.slice(0, 4),
    tip: null,
  };
}
