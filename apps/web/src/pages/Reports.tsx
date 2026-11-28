import { addLondonDays, formatLongDate, londonDateString, type Report } from '@home/shared';
import { useState } from 'react';
import { useLocation } from 'react-router';
import { useReports } from '../api/settings.js';
import { Empty, Panel, Skeleton } from '../components/Cards.js';
import { PageHeader } from '../components/PageHeader.js';
import { ReportView } from '../components/ReportView.js';
import { Chip } from '../components/Status.js';
import { useNow } from '../lib/now-context.js';

const DAYS_SHOWN = 31;

/** "Today", "Yesterday", else "Fri 27 Nov". */
function dayName(date: string, today: string): string {
  if (date === today) return 'Today';
  if (date === addLondonDays(today, -1)) return 'Yesterday';
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

/**
 * The Reports tab (docs/11-reports.md): the last month like an inbox, newest first, one line
 * each; tap one to read it. A notification links to `#<date>`, which opens that day's.
 */
export function ReportsPage() {
  const now = useNow();
  const today = londonDateString(now);
  const reports = useReports();
  const { hash } = useLocation();
  const [open, setOpen] = useState<number | null>(null);
  const since = addLondonDays(today, -DAYS_SHOWN);
  const items = (reports.data?.items ?? []).filter((r) => r.date > since);
  const linked = decodeURIComponent(hash.slice(1));
  const openId = open ?? items.find((r) => r.date === linked)?.id ?? null;

  return (
    <div className="page">
      <PageHeader title="Reports" subtitle={formatLongDate(now)} />
      <div className="row">
        <Panel id="reports-h" title="The last month" flex="1 1 100%">
          {reports.isPending ? (
            <Skeleton height={240} />
          ) : reports.isError ? (
            <Empty>{reports.error.message}</Empty>
          ) : items.length === 0 ? (
            <Empty>No reports yet: the next one comes at 07:00.</Empty>
          ) : (
            <ul className="inbox">
              {items.map((r) => (
                <InboxRow
                  key={r.id}
                  report={r}
                  today={today}
                  open={r.id === openId}
                  onToggle={() => setOpen(r.id === openId ? -1 : r.id)}
                />
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

function InboxRow({
  report: r,
  today,
  open,
  onToggle,
}: {
  report: Report;
  today: string;
  open: boolean;
  onToggle: () => void;
}) {
  const bodyId = `report-${r.id}`;
  return (
    <li id={r.date} className={`inbox-item${open ? ' inbox-item--open' : ''}`}>
      <button
        type="button"
        className="inbox-row"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
      >
        <span className="inbox-date">{dayName(r.date, today)}</span>
        <span className="inbox-subject">
          {r.kind === 'weekly' && (
            <>
              <Chip>Weekly</Chip>{' '}
            </>
          )}
          {r.headline}
        </span>
        {r.attention.length > 0 && (
          <span className="inbox-count" title="Things to do or watch">
            {r.attention.length}
            <span className="sr-only"> to do or watch</span>
          </span>
        )}
      </button>
      {open && (
        <div id={bodyId} className="inbox-body">
          <ReportView report={r} />
        </div>
      )}
    </li>
  );
}
