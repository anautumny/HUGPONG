import React, { useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { AppText as Text } from './Typography';
import { authenticatedRequest } from '../services/authService';
import { COLORS } from '../theme';

const money = value => `₱${Number(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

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
  const [operationId, setOperationId] = useState(null);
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

  return <View style={styles.card}>
    <TouchableOpacity accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => {
      setOpen(!open);
      if (!open && nextOffset === 0 && !error) void load();
    }}><Text style={styles.label}>{open ? 'Hide cost breakdown' : 'View cost breakdown'}</Text></TouchableOpacity>
    {open && <View style={styles.content}>
      {rows.map(operation => <View key={operation.operationLogId} style={styles.row}>
        <TouchableOpacity accessibilityRole="button" accessibilityState={{ expanded: operationId === operation.operationLogId }}
          onPress={() => setOperationId(current => current === operation.operationLogId ? null : operation.operationLogId)}>
          <Text style={styles.label}>{operation.operationName}{operation.childOperationName ? ` · ${operation.childOperationName}` : ''} · {money(operation.totalCost)}</Text>
          <Text style={styles.note}>{[operation.fieldId, operation.performedOn || operation.periodKey].filter(Boolean).join(' · ')}</Text>
        </TouchableOpacity>
        {operationId === operation.operationLogId && operation.components.map((item, index) => <View key={index} style={styles.item}>
          <View style={{ flex: 1 }}><Text>{item.description}</Text>{!!componentCalculation(item) && <Text style={styles.note}>{componentCalculation(item)}</Text>}</View>
          <Text style={styles.label}>{money(item.subtotal)}</Text>
        </View>)}
      </View>)}
      {busy && <Text style={styles.note}>Loading operation costs…</Text>}
      {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {!busy && nextOffset == null && !rows.length && <Text style={styles.note}>No operation costs are available.</Text>}
      {!busy && nextOffset != null && (!!error || rows.length > 0) && <TouchableOpacity accessibilityRole="button" onPress={load}>
        <Text style={styles.label}>{error ? 'Retry' : 'Load more operations'}</Text>
      </TouchableOpacity>}
    </View>}
  </View>;
}

export default function AuditCostBreakdown({ path }) {
  return path ? <CostRows key={path} path={path} /> : null;
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, padding: 12, backgroundColor: COLORS.surface },
  content: { marginTop: 10, gap: 8 },
  row: { borderTopWidth: 1, borderColor: COLORS.border, paddingVertical: 8 },
  item: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingTop: 8 },
  label: { color: COLORS.text, fontWeight: '700' },
  note: { color: COLORS.textSecondary, fontSize: 12 },
  error: { color: COLORS.danger || '#B91C1C' }
});
