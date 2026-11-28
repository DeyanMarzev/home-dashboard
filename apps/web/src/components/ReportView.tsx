import { formatLondonTime, type Report } from '@home/shared';
import { Status } from './Status.js';

const MODEL_NAMES: Record<string, string> = {
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-5-5': 'Claude Opus 5.5',
};

/** Who wrote it: the AI (by name) or the dashboard's own plain version. */
function reportByline(r: Report): string {
  const at = formatLondonTime(new Date(r.createdAt));
  if (!r.model) return `Written by the dashboard at ${at} (no AI)`;
  return `Written by ${MODEL_NAMES[r.model] ?? r.model} at ${at} from the dashboard's data`;
}

/** A report's body: what needs doing, the highlights, the tip (docs/11-reports.md). */
export function ReportView({ report: r }: { report: Report }) {
  return (
    <div className="stack" style={{ gap: 10 }}>
      <p className="report-headline">{r.headline}</p>
      {r.attention.length > 0 && (
        <ul className="report-list">
          {r.attention.map((a) => (
            <li key={a}>
              <Status tone="warn">{a}</Status>
            </li>
          ))}
        </ul>
      )}
      {r.highlights.length > 0 && (
        <ul className="report-list report-list--dots">
          {r.highlights.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      )}
      {r.tip && (
        <p className="small">
          <strong>Tip:</strong> {r.tip}
        </p>
      )}
      <p className="small muted">{reportByline(r)}</p>
    </div>
  );
}
