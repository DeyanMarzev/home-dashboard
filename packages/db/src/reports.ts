import type { Sql } from 'postgres';

/** A stored morning or weekly report (docs/11-reports.md, migration 007). */
export interface ReportRow {
  id: number;
  kind: 'daily' | 'weekly';
  /** The London morning it's for, YYYY-MM-DD. */
  date: string;
  createdAt: Date;
  headline: string;
  highlights: string[];
  attention: string[];
  tip: string | null;
  model: string | null;
}

export interface NewReport {
  kind: 'daily' | 'weekly';
  date: string;
  headline: string;
  highlights: string[];
  attention: string[];
  tip: string | null;
  digest: unknown;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

const COLUMNS = (sql: Sql) => sql`
  id, kind, date::text as date, created_at as "createdAt", headline, highlights, attention, tip, model`;

/** Saves (or replaces, if run again) the report for that kind and morning. */
export async function saveReport(sql: Sql, r: NewReport): Promise<ReportRow> {
  const [row] = await sql<ReportRow[]>`
    insert into reports (kind, date, headline, highlights, attention, tip, digest, model,
                         input_tokens, output_tokens)
    values (${r.kind}, ${r.date}::date, ${r.headline}, ${r.highlights}, ${r.attention}, ${r.tip},
            ${JSON.stringify(r.digest)}::text::jsonb, ${r.model}, ${r.inputTokens}, ${r.outputTokens})
    on conflict (kind, date) do update set
      created_at = now(), headline = excluded.headline, highlights = excluded.highlights,
      attention = excluded.attention, tip = excluded.tip, digest = excluded.digest,
      model = excluded.model, input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens
    returning ${COLUMNS(sql)}`;
  return row!;
}

export async function findReport(
  sql: Sql,
  kind: 'daily' | 'weekly',
  date: string,
): Promise<ReportRow | null> {
  const [row] = await sql<ReportRow[]>`
    select ${COLUMNS(sql)} from reports where kind = ${kind} and date = ${date}::date`;
  return row ?? null;
}

/** Newest first. */
export async function listReports(
  sql: Sql,
  opts: { kind?: 'daily' | 'weekly'; limit: number },
): Promise<ReportRow[]> {
  return sql<ReportRow[]>`
    select ${COLUMNS(sql)} from reports
    ${opts.kind ? sql`where kind = ${opts.kind}` : sql``}
    order by date desc, kind desc limit ${opts.limit}`;
}
