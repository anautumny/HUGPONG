'use strict';

const { auditOperationPricing } = require('./auditReportLayout');

function operationCostBreakdown(operation, periodKey) {
  const totalCost = Number(operation.totalCost ?? operation.cost ?? 0);
  const cents = value => Math.round(Number(value) * 100);
  let laborIndex = 0;
  const components = auditOperationPricing(operation).flatMap(item => {
    if (item.kind === 'unrecorded' || (item.kind === 'direct' && item.amount === 0)) return [];
    const subtotal = cents(item.amount) / 100;
    if (item.kind === 'labor') {
      const entry = operation.laborEntries[laborIndex++];
      return [{ kind: 'labor', description: 'Worker payment', workerCount: entry.workerCount ?? entry.workers ?? null,
        days: entry.days ?? entry.quantity ?? null, rate: item.rate, subtotal }];
    }
    return [{ kind: item.kind, description: item.kind === 'direct' ? 'Base operation cost' : item.description,
      quantity: item.quantity, unit: item.unit, rate: item.kind === 'direct' ? item.baseRate : item.rate, subtotal }];
  });
  const difference = cents(totalCost) - components.reduce((total, item) => total + cents(item.subtotal), 0);
  if (difference || !components.length) components.push({ kind: 'unitemized',
    description: difference < 0 ? 'Difference from the saved total' : 'Recorded cost without itemized details', subtotal: difference / 100 });
  return { operationLogId: operation.operationLogId || operation.id, operationName: operation.operationName || operation.name || 'Recorded operation',
    childOperationName: operation.childOperationName || null, fieldId: operation.fieldId, performedOn: operation.performedOn || null,
    periodKey, totalCost, components };
}

function costBreakdownPage(entries, query = {}) {
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error('The cost breakdown page is invalid.'), { status: 400 });
  const page = entries.slice(offset, offset + 25);
  return { data: page.map(entry => operationCostBreakdown(entry.operation, entry.periodKey)),
    nextOffset: offset + page.length < entries.length ? offset + page.length : null };
}

module.exports = { operationCostBreakdown, costBreakdownPage };
