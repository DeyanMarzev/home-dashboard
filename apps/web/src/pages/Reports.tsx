import { formatLongDate } from '@home/shared';
import { useReports } from '../api/settings.js';
import { Empty, Panel, Skeleton } from '../components/Cards.js';
import { PageHeader } from '../components/PageHeader.js';
import { ReportView } from '../components/ReportView.js';
import { useNow } from '../lib/now-context.js';

const TITLE = { daily: 'Morning report', weekly: 'Weekly report' } as const;

/** Every morning's report, newest first (docs/11-reports.md). A push links to `#<date>`. */
export function ReportsPage() {
  const now = useNow();
  const reports = useReports();
  return (
    <div className="page">
      <PageHeader title="Reports" subtitle={formatLongDate(now)} />
      {reports.isPending ? (
        <Skeleton height={240} />
      ) : reports.isError ? (
        <Empty>{reports.error.message}</Empty>
      ) : reports.data.items.length === 0 ? (
        <Empty>No reports yet: the first one comes at 07:00 tomorrow morning.</Empty>
      ) : (
        <div className="stack">
          {reports.data.items.map((r, i) => {
            const firstOfDay = reports.data.items.findIndex((x) => x.date === r.date) === i;
            return (
              <div key={r.id} id={firstOfDay ? r.date : undefined}>
                <Panel
                  id={`report-${r.id}`}
                  title={`${TITLE[r.kind]} · ${formatLongDate(new Date(`${r.date}T12:00:00Z`))}`}
                  flex="1 1 100%"
                >
                  <ReportView report={r} />
                </Panel>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
