import { Link } from 'react-router';
import { useTodayReport } from '../api/settings.js';
import { Panel } from './Cards.js';
import { ReportView } from './ReportView.js';

/** Overview: this morning's report (from 07:00), with a link to the others. */
export function TodayReport() {
  const today = useTodayReport();
  const r = today.data?.report;
  if (!r) return null;
  return (
    <div className="row">
      <Panel
        id="report-today-h"
        title={r.kind === 'weekly' ? 'This week' : 'This morning'}
        flex="1 1 100%"
        meta={
          <Link to="/reports" className="small">
            All reports
          </Link>
        }
      >
        <ReportView report={r} />
      </Panel>
    </div>
  );
}
