import { findReport, openEvent, saveReport, type ReportRow, type Sql } from '@home/db';
import { londonDateString, londonParts, type Registry, type ReportKind } from '@home/shared';
import { Cron } from 'croner';
import type { FastifyBaseLogger } from 'fastify';
import type { FreshnessService } from '../freshness.js';
import { buildDigest } from './digest.js';
import { writeReport, type ReportModelClient } from './writer.js';

/** The rule (config/alerts.yaml) and event kind that carry each report to phones. */
export const REPORT_RULE: Record<ReportKind, string> = {
  daily: 'daily_report',
  weekly: 'weekly_report',
};
const TITLE: Record<ReportKind, string> = { daily: 'Morning report', weekly: 'Weekly report' };

/** Every morning at 07:00 London time; on Sundays the weekly report takes the daily's place. */
export const REPORT_CRON = '0 7 * * *';
/** After a restart, a morning's missing report is still written until noon. */
const CATCH_UP_UNTIL_HOUR = 12;

export function reportKindFor(date: string): ReportKind {
  return new Date(`${date}T12:00:00Z`).getUTCDay() === 0 ? 'weekly' : 'daily';
}

export interface ReportServiceOptions {
  db: Sql;
  registry: Registry;
  freshness: FreshnessService;
  miscFile?: string;
  /** Null: no ANTHROPIC_API_KEY, so the dashboard writes the reports itself. */
  client: ReportModelClient | null;
  model: string;
  log: FastifyBaseLogger;
}

/** Builds, writes, stores and announces the reports (docs/11-reports.md). */
export class ReportService {
  private cron: Cron | null = null;

  constructor(private readonly o: ReportServiceOptions) {}

  /** One report now: the digest, the text, the row, and the push to whoever wants it. */
  async run(kind: ReportKind, now: Date = new Date()): Promise<ReportRow> {
    const { db, log } = this.o;
    const digest = await buildDigest(this.o, kind, now);
    const written = await writeReport(digest, { client: this.o.client, model: this.o.model, log });
    const row = await saveReport(db, {
      kind,
      date: digest.date,
      ...written.text,
      digest,
      model: written.model,
      inputTokens: written.inputTokens,
      outputTokens: written.outputTokens,
    });
    await this.announce(row);
    log.info(
      {
        kind,
        date: row.date,
        model: written.model ?? 'plain',
        inputTokens: written.inputTokens,
        outputTokens: written.outputTokens,
        problems: digest.problems.length,
      },
      'report written',
    );
    return row;
  }

  /**
   * One open event per kind (the newest report): a reminder for phones, left off the
   * Overview's alerts strip. Yesterday's closes without a push (resolvedNotice: false).
   */
  private async announce(row: ReportRow): Promise<void> {
    const kind = REPORT_RULE[row.kind];
    await this.o
      .db`update events set resolved_at = now() where kind = ${kind} and resolved_at is null`;
    await openEvent(this.o.db, {
      level: 'warning',
      sourceId: null,
      kind,
      entity: row.date,
      ruleId: kind,
      title: TITLE[row.kind],
      message: `${TITLE[row.kind]} · ${row.headline}`,
      data: { reminder: true, reportId: row.id },
    });
  }

  /** This morning's report, unless it's already written. */
  async runDue(now: Date = new Date()): Promise<ReportRow | null> {
    const today = londonDateString(now);
    const kind = reportKindFor(today);
    if (await findReport(this.o.db, kind, today)) return null;
    return this.run(kind, now);
  }

  start(): void {
    this.cron = new Cron(
      REPORT_CRON,
      {
        timezone: 'Europe/London',
        protect: true,
        catch: (err) => this.o.log.error({ err }, 'report failed'),
      },
      async () => {
        await this.runDue();
      },
    );
    // Restarted after 07:00 (a deploy, a reboot)? Write this morning's report now.
    const { hour } = londonParts(new Date());
    if (hour >= 7 && hour < CATCH_UP_UNTIL_HOUR) {
      void this.runDue().catch((err: unknown) => this.o.log.error({ err }, 'report failed'));
    }
  }

  stop(): void {
    this.cron?.stop();
  }
}
