import React, { useState } from 'react';
import { authenticatedRequest } from '../../services/apiClient';

const money = value => Number(value || 0).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' });

function componentCalculation(item) {
  if (item.kind === 'labor' && item.workerCount != null && item.days != null && item.rate != null) {
    return `${item.workerCount} workers × ${item.days} days × ${money(item.rate)}`;
  }
  if (item.quantity != null && item.rate != null) return `${item.quantity} ${item.unit} × ${money(item.rate)}`;
  return '';
}

export function monthlyBreakdownPath(report) {
  const id = report?.reportId || report?.id;
  return id ? `/api/audit-reports/${encodeURIComponent(id)}?costBreakdown=1` : '';
}

export const monthlyCostExplanation = 'Monthly total for recorded labor, materials, and other operation expenses included in this report.';

function CostRows({ path }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [nextOffset, setNextOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    if (busy || nextOffset == null) return;
    setBusy(true);
    setError('');
    try {
      const separator = path.includes('?') ? '&' : '?';
      const result = await authenticatedRequest(`${path}${separator}offset=${nextOffset}`);
      setRows(current => [...current, ...result.data]);
      setNextOffset(result.nextOffset);
    } catch (failure) { setError(failure.message || 'The cost breakdown could not be loaded.'); }
    finally { setBusy(false); }
  };

  return <details className="print:hidden no-print rounded-xl border border-border p-3" onToggle={event => {
    const expanded = event.currentTarget.open;
    setOpen(expanded);
    if (expanded && nextOffset === 0 && !busy && !error) void load();
  }}>
    <summary className="cursor-pointer text-sm font-bold text-hug-text">View cost breakdown</summary>
    {open && <div className="mt-3 space-y-2">
      {rows.map(operation => <details key={operation.operationLogId} className="rounded-lg border border-border p-3">
        <summary className="cursor-pointer text-sm font-semibold text-hug-text">
          {operation.operationName}{operation.childOperationName ? ` · ${operation.childOperationName}` : ''} · {money(operation.totalCost)}
          <span className="ml-2 text-xs font-normal text-hug-muted">{[operation.fieldId, operation.performedOn || operation.periodKey].filter(Boolean).join(' · ')}</span>
        </summary>
        <ul className="mt-2 space-y-2 text-sm">
          {operation.components.map((item, index) => <li key={index} className="flex justify-between gap-3 border-t border-border pt-2">
            <span>{item.description}{componentCalculation(item) && <small className="block text-hug-muted">{componentCalculation(item)}</small>}</span>
            <strong>{money(item.subtotal)}</strong>
          </li>)}
        </ul>
      </details>)}
      {busy && <p role="status" className="text-sm text-hug-muted">Loading operation costs…</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {!busy && nextOffset == null && !rows.length && <p className="text-sm text-hug-muted">No operation costs are available.</p>}
      {!busy && nextOffset != null && (error || rows.length > 0) && <button type="button" className="text-sm font-semibold text-primary underline" onClick={load}>{error ? 'Retry' : 'Load more operations'}</button>}
    </div>}
  </details>;
}

export default function AuditCostBreakdown({ path }) {
  return path ? <CostRows key={path} path={path} /> : null;
}
