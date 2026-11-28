import { findReport, listReports, type ReportRow, type Sql } from '@home/db';
import { londonDateString, type Report } from '@home/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../errors.js';
import { reportKindFor, type ReportService } from '../reports/service.js';
import { requireAdmin, requirePerson } from '../users.js';
import { parseInput } from '../validate.js';

const ListQuery = z.object({
  kind: z.enum(['daily', 'weekly']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const RunBody = z.strictObject({ kind: z.enum(['daily', 'weekly']) });

const toItem = (r: ReportRow): Report => ({
  id: r.id,
  kind: r.kind,
  date: r.date,
  createdAt: r.createdAt.toISOString(),
  headline: r.headline,
  highlights: r.highlights,
  attention: r.attention,
  tip: r.tip,
  model: r.model,
});

/** Morning and weekly reports (docs/04, docs/11-reports.md). */
export function registerReportRoutes(
  app: FastifyInstance,
  deps: { db: Sql; reports: ReportService | null; now: () => Date },
): void {
  const { db } = deps;

  app.get('/api/reports', async (request) => {
    requirePerson(request);
    const q = parseInput(ListQuery, request.query);
    return { items: (await listReports(db, q)).map(toItem) };
  });

  /** This morning's report (the weekly one on Sundays), or null before 07:00. */
  app.get('/api/reports/today', async (request) => {
    requirePerson(request);
    const today = londonDateString(deps.now());
    const row = await findReport(db, reportKindFor(today), today);
    return { report: row ? toItem(row) : null };
  });

  /** Admins: write one now (to try it out). Uses the AI, so it costs a little. */
  app.post('/api/reports/run', async (request) => {
    requireAdmin(request);
    const { kind } = parseInput(RunBody, request.body);
    if (!deps.reports) throw new HttpError(503, 'REPORTS_OFF', 'Reports are not set up on the Pi');
    return toItem(await deps.reports.run(kind));
  });
}
