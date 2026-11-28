import { formatLondonTime } from '@home/shared';
import { Link } from 'react-router';
import { useTodayReport } from '../api/settings.js';

/** Overview: this morning's report in one line; tap for the Reports tab (docs/11-reports.md). */
export function TodayReport() {
  const today = useTodayReport();
  const r = today.data?.report;
  if (!r) return null;
  return (
    <Link
      to={`/reports#${r.date}`}
      className="card report-line"
      aria-label={`Open the reports: ${r.headline}`}
    >
      <span className="small muted">
        {r.kind === 'weekly' ? 'Weekly report' : 'Morning report'} ·{' '}
        {formatLondonTime(new Date(r.createdAt))}
      </span>
      <span className="report-line-text">{r.headline}</span>
      <span className="report-line-go" aria-hidden="true">
        ›
      </span>
    </Link>
  );
}
