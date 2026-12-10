import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, ScrollView, TouchableOpacity, StyleSheet, Modal, Dimensions, Alert, ActivityIndicator, Platform, Linking, BackHandler } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Crypto from 'expo-crypto';
import { exportQrImageFile } from '../services/pdfFileService';
import { COLORS, SPACING, RADIUS, SHADOW } from '../theme';
import AppHeader from '../components/AppHeader';
import { SearchableSelect, ScreenHeader } from '../components/ui';
import { subscribe, getCurrentSession, setSynced, setSession, updateSessionFieldId, updateFieldStageAndCycle, requestFieldCropCycleRollover, approveFieldCropCycleRollover, rejectFieldCropCycleRollover, getIsSynced, getFieldSyncState, getOperationSyncState, getRelevantAuditSyncState, fetchAuditHistoryPage, getSraCertifiedAuditHistory, getSraOfflineSnapshotStatus, fields, cropCycles, operationLogs, draftLogs as draftLogsStore, notifyDataUpdate, updateFieldCustomStages, performMobileSync, commitExplicitMutation, getFieldCustomOperations, saveFieldCustomOperations, auditLogs, auditReports, blockFarms, users, resolveFieldBlockFarm, resolveFieldMember, findUserByIdOrContact, updateOperationLogWithSecurity, isLogLocked, getLogAuditTrail, pendingUsers, approvePendingRegistration, saveFieldPlot, deleteDraftLogs, clearAllDraftsForField, saveDraftLogs, saveLocalOperationDraft, validateLocalDraftForSubmission, validateLocalDraftContentForSubmission, claimLocalDraftSubmission, releaseLocalDraftSubmission, logSystemEvent, verifyCurrentPassword } from '../data/dataStore';
import { getOperationCapabilities, fieldTakeoverSession, rememberFieldTakeover, forgetFieldTakeover, pruneFieldTakeovers } from '../domain/operationAuthorization';
import { getItem, saveItem, STORAGE_KEYS, lastScannedAuditStorageKey, pendingAuditReferenceStorageKey } from '../services/storageService';
import { generateLogId, generateDraftId, generateSubItemId, generateCustomOpId } from '../services/syncEngine';
import { getNetworkStatus, subscribeToNetwork } from '../services/networkService';
import { fetchAuditReadiness, fetchAuditReport, importAuditQr, verifyAuditQr } from '../services/mutationService';
import { archivedFields } from '../data/dataStore';
import { subscribeToCloudChanges } from '../data/dataStore';
import { useTranslation } from '../services/i18n';
import AuditHistoryModal from '../components/AuditHistoryModal';
import CropYearCompilationScreen from '../components/CropYearCompilationScreen';
import AuditCostBreakdown, { monthlyBreakdownPath, monthlyCostExplanation } from '../components/AuditCostBreakdown';
import AuditQrSheet from '../components/AuditQrSheet';
import ArchiveFilters from '../components/ArchiveFilters';
import LiveQRScanner from '../components/LiveQRScanner';
import ProvisionUserModal from '../components/ProvisionUserModal';
import RecoveryReviewQueue from '../components/RecoveryReviewQueue';
import TakeoverAuthorizationModal from '../components/TakeoverAuthorizationModal';
import AnimatedBottomSheet from '../components/AnimatedBottomSheet';
import AuditMemberReviewSheet from '../components/AuditMemberReviewSheet';
import Pagination, { usePagination } from '../components/ui/Pagination';
import { hapticFeedback } from '../utils/haptics';
import {
  AUDIT_STATUS, AUDIT_QR_SCHEMA_VERSION, canonicalAuditStatus, createAuditQrPayload, createLegacyAuditQrPayload,
  decodeAuditQrPayload, decodeAuditQrPart, assembleAuditQrParts,
  buildAuditFieldSnapshots, auditCropYearCycles, validateCanonicalAuditReport,
  businessPeriodKey, displayPeriod, auditReportsForFarmPeriod, reportedOperationIds, operationAuditCoverage
} from '../domain/auditWorkflow';
import { safeAlert } from '../utils/dialogs';
import { canonicalStoredCropYear, cleanDataForFirestore, cleanupDuplicateLogs, formatDisplayDate, normalizeCalendarDate, toISODateString, sortOperationsNewestFirst, sortNewestFirst, cropYearCycleForDate, formatCropYearDisplay, nextCropYearCycle, uniqueCropYears, uniqueRecordsById } from '../utils/dataHelpers';
import {
  canonicalRole,
  fromAuditReportDocument,
  operationSnapshot,
  toOperationLogDocument,
  toReportPeriod
} from '../data/firestoreSchema';
import { INITIAL_CROP_STAGES } from '../constants/cropStages';
import { SRA_OPERATIONS_CATALOGUE, getOperationDefinition, getOperationsForStage } from '../domain/operationCatalogue';
import { SUGARCANE_VARIETIES } from '../domain/sugarcaneVarieties';
import { OPERATION_UNITS, canonicalOperationUnit } from '../domain/operationUnits';
import { operationPresentation, STAGE_DISPLAY_LABELS } from '../domain/presentationContract';
import { amendmentEditor, amendmentSummary, formatAmendmentChanges, formatDate as formatAmendmentDate } from '../domain/amendmentPresentation';
import {
  appendUniqueArchiveRecords,
  fetchArchivedOperations,
  getArchiveClearViewPreferenceScope,
  readArchiveClearViewPreference,
  writeArchiveClearViewPreference
} from '../services/archiveViewService';
import { exportAuditReportPdf } from '../services/auditPdfService';
import { AppText as Text, AppTextInput as TextInput } from '../components/Typography';
import { accountBlockFarmId, blockFarmDisplayName, managedBlockFarmIds } from '../domain/assignmentPresentation';
import {
  DEFAULT_PHONE_VERIFICATION_REASON,
  PHONE_VERIFICATION_REASONS,
  isOtherPhoneVerificationReason
} from '../domain/phoneVerification';

const { height, width } = Dimensions.get('window');
const INITIAL_STAGES = INITIAL_CROP_STAGES;

const canonicalLineItemId = value => String(value || '')
  .trim()
  .toUpperCase()
  .replace(/^SI-SRA-(\d+)-(\d+)$/, 'SI-$1-$2');

const hasSubmittedLineItem = (logs, { fieldId, cycleId, operationDefinitionId, lineItemId }) => {
  const targetItemId = canonicalLineItemId(lineItemId);
  if (!targetItemId) return false;
  const targetFieldId = String(fieldId || '').trim().toUpperCase();
  const targetCycleId = String(cycleId || '').trim().toUpperCase();
  const targetOperationId = String(operationDefinitionId || '').trim().toUpperCase();
  return (logs || []).some(log => (
    log?.status === 'ACTIVE'
    && String(log.fieldId || '').trim().toUpperCase() === targetFieldId
    && (!targetCycleId || String(log.cycleId || '').trim().toUpperCase() === targetCycleId)
    && String(log.operationDefinitionId || log.sraOperationId || '').trim().toUpperCase() === targetOperationId
    && canonicalLineItemId(log.childOperationDefinitionId) === targetItemId
  ));
};

const ledgerBadgeCount = value => Number(value || 0) > 99 ? '99+' : String(Number(value || 0));

function LedgerCountBadges({ submittedCount = 0, draftCount = 0, showDrafts = false }) {
  if (submittedCount <= 0 && (!showDrafts || draftCount <= 0)) return null;
  return (
    <View style={s.topbarLedgerBadgeStack} pointerEvents="none" accessibilityElementsHidden>
      {submittedCount > 0 && (
        <View style={[s.topbarLedgerCountBadge, s.topbarSubmittedBadge]}>
          <Ionicons name="checkmark" size={8} color="#fff" />
          <Text variant="badge" numberOfLines={1} style={s.topbarLedgerBadgeText}>{ledgerBadgeCount(submittedCount)}</Text>
        </View>
      )}
      {showDrafts && draftCount > 0 && (
        <View style={[s.topbarLedgerCountBadge, s.topbarDraftBadge]}>
          <Ionicons name="document-text" size={8} color="#fff" />
          <Text variant="badge" numberOfLines={1} style={s.topbarLedgerBadgeText}>{ledgerBadgeCount(draftCount)}</Text>
        </View>
      )}
    </View>
  );
}

const verifyLocalAuditIntegrity = async report => {
  const canonical = JSON.stringify({
    reportId: report?.reportId || report?.id,
    blockFarmId: report?.blockFarmId,
    period: report?.periodKey || report?.period,
    operationSnapshots: report?.operationSnapshots || []
  });
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, canonical);
  return `HUG-${digest.slice(0, 24).toUpperCase()}` === (report?.integrityHash || report?.qrHash);
};

// Standard sugarcane six-stage templates
const CROP_CYCLE_STAGES_BY_TYPE = {
  'Plant Cane (New Plant)': [
    {
      id: 'S1',
      stageNumber: 1,
      name: 'Pre-Planting & Land Preparation',
      monthRange: 'Month 0–1',
      description: 'Soil sampling, mechanical disc plowing, harrowing, and seedbed furrowing (tudling).',
      benchmarkCost: 12100,
      icon: 'construct',
      color: '#8F3A8F',
      done: false,
      active: true,
      operations: getOperationsForStage(1)
    },
    {
      id: 'S2',
      stageNumber: 2,
      name: 'Planting & Crop Establishment',
      monthRange: 'Month 1–2',
      description: 'Cane points acquisition (patdan), hauling, selection, and furrow planting crew.',
      benchmarkCost: 20000,
      icon: 'leaf',
      color: '#4A7C2F',
      done: false,
      active: false,
      operations: getOperationsForStage(2)
    },
    {
      id: 'S3',
      stageNumber: 3,
      name: 'Basal Nutrition & Early Care',
      monthRange: 'Month 2–3',
      description: 'Basal fertilizer application (Urea+DAP+MOP), rock phosphate, and initial off-barring.',
      benchmarkCost: 20800,
      icon: 'flask',
      color: '#1A6B9A',
      done: false,
      active: false,
      operations: getOperationsForStage(3)
    },
    {
      id: 'S4',
      stageNumber: 4,
      name: 'Cultivation & Weed Management',
      monthRange: 'Month 3–5',
      description: 'Ridge busting, off-barring & on-barring passes, 1st, 2nd, and 3rd round manual weeding.',
      benchmarkCost: 9000,
      icon: 'git-branch',
      color: '#F5A623',
      done: false,
      active: false,
      operations: getOperationsForStage(4)
    },
    {
      id: 'S5',
      stageNumber: 5,
      name: 'Crop Maintenance & Final Hilling-Up',
      monthRange: 'Month 5–8',
      description: '2nd dose top-dress fertilization, final hilling-up (pasandig), and canal drainage maintenance.',
      benchmarkCost: 5000,
      icon: 'water',
      color: '#0284C7',
      done: false,
      active: false,
      operations: getOperationsForStage(5)
    },
    {
      id: 'S6',
      stageNumber: 6,
      name: 'Harvesting & Post-Harvest Transport',
      monthRange: 'Month 10–12',
      description: 'Cane cutting (tapas), truck loading (karga), carabao bull cart, and freight transport to sugar mill.',
      benchmarkCost: 51000,
      icon: 'bus',
      color: '#D9534F',
      done: false,
      active: false,
      operations: getOperationsForStage(6)
    }
  ],
  '1st Ratoon (Ratoon 1)': [
    {
      id: 'S1',
      stageNumber: 1,
      name: 'Pre-Planting & Land Preparation',
      monthRange: 'Month 0–1',
      description: 'Stubble shaving, trash blanketing/farming, and field clearing.',
      benchmarkCost: 4000,
      icon: 'construct',
      color: '#8F3A8F',
      done: false,
      active: true,
      operations: getOperationsForStage(1)
    },
    {
      id: 'S2',
      stageNumber: 2,
      name: 'Planting & Crop Establishment',
      monthRange: 'Month 1–2',
      description: 'Stool rehabilitation, replanting missing hills (gap filling), and seedbed loosening.',
      benchmarkCost: 6000,
      icon: 'leaf',
      color: '#4A7C2F',
      done: false,
      active: false,
      operations: getOperationsForStage(2)
    },
    {
      id: 'S3',
      stageNumber: 3,
      name: 'Basal Nutrition & Early Care',
      monthRange: 'Month 2–3',
      description: 'Ratoon basal fertilization (Urea + DAP + MOP), off-barring & furrow cleaning.',
      benchmarkCost: 14000,
      icon: 'flask',
      color: '#1A6B9A',
      done: false,
      active: false,
      operations: getOperationsForStage(3)
    },
    {
      id: 'S4',
      stageNumber: 4,
      name: 'Cultivation & Weed Management',
      monthRange: 'Month 3–5',
      description: 'Off-barring & on-barring passes, inter-row cultivation, and weeding rounds.',
      benchmarkCost: 7000,
      icon: 'git-branch',
      color: '#F5A623',
      done: false,
      active: false,
      operations: getOperationsForStage(4)
    },
    {
      id: 'S5',
      stageNumber: 5,
      name: 'Crop Maintenance & Final Hilling-Up',
      monthRange: 'Month 5–8',
      description: '2nd dose top-dress fertilizer application, final hilling-up, and canal drainage maintenance.',
      benchmarkCost: 4500,
      icon: 'water',
      color: '#0284C7',
      done: false,
      active: false,
      operations: getOperationsForStage(5)
    },
    {
      id: 'S6',
      stageNumber: 6,
      name: 'Harvesting & Post-Harvest Transport',
      monthRange: 'Month 10–12',
      description: 'Cane cutting (tapas), truck loading (karga), and freight transport to sugar mill.',
      benchmarkCost: 48000,
      icon: 'bus',
      color: '#D9534F',
      done: false,
      active: false,
      operations: getOperationsForStage(6)
    }
  ],
  '2nd Ratoon (Ratoon 2)': [
    {
      id: 'S1',
      stageNumber: 1,
      name: 'Pre-Planting & Land Preparation',
      monthRange: 'Month 0–1',
      description: 'Stubble shaving, trash blanketing, and field clearing.',
      benchmarkCost: 4500,
      icon: 'construct',
      color: '#8F3A8F',
      done: false,
      active: true,
      operations: getOperationsForStage(1)
    },
    {
      id: 'S2',
      stageNumber: 2,
      name: 'Planting & Crop Establishment',
      monthRange: 'Month 1–2',
      description: 'Stool rehabilitation, gap filling, and soil aeration.',
      benchmarkCost: 6500,
      icon: 'leaf',
      color: '#4A7C2F',
      done: false,
      active: false,
      operations: getOperationsForStage(2)
    },
    {
      id: 'S3',
      stageNumber: 3,
      name: 'Basal Nutrition & Early Care',
      monthRange: 'Month 2–3',
      description: '2nd Ratoon basal fertilization, off-barring & furrow clearing.',
      benchmarkCost: 14000,
      icon: 'flask',
      color: '#1A6B9A',
      done: false,
      active: false,
      operations: getOperationsForStage(3)
    },
    {
      id: 'S4',
      stageNumber: 4,
      name: 'Cultivation & Weed Management',
      monthRange: 'Month 3–5',
      description: 'Off-barring & on-barring passes, inter-row cultivation, and weeding.',
      benchmarkCost: 7000,
      icon: 'git-branch',
      color: '#F5A623',
      done: false,
      active: false,
      operations: getOperationsForStage(4)
    },
    {
      id: 'S5',
      stageNumber: 5,
      name: 'Crop Maintenance & Final Hilling-Up',
      monthRange: 'Month 5–8',
      description: 'Top-dress fertilization, weed management, and drainage upkeep.',
      benchmarkCost: 4500,
      icon: 'water',
      color: '#0284C7',
      done: false,
      active: false,
      operations: getOperationsForStage(5)
    },
    {
      id: 'S6',
      stageNumber: 6,
      name: 'Harvesting & Post-Harvest Transport',
      monthRange: 'Month 10–12',
      description: 'Cane cutting, hauling to mill, and cycle conclusion.',
      benchmarkCost: 48000,
      icon: 'bus',
      color: '#D9534F',
      done: false,
      active: false,
      operations: getOperationsForStage(6)
    }
  ]
};

// Preset colour palette for custom stages
const STAGE_COLORS = [
  '#8F3A8F', '#4A7C2F', '#1A6B9A', '#F5A623', '#0284C7', '#D9534F',
  '#267326', '#C97A00', '#5B4DA7', '#8A9B7A',
];

// Returns the active stage list for a field based on its active crop cycle
const getFieldStages = (fieldId) => {
  const field = fields.find(f => f.id === fieldId);
  const cycleType = field?.cycleType || 'Plant Cane (New Plant)';
  const stages = (field?.customStages && field.customStages.length > 0)
    ? field.customStages.map(s => ({ ...s }))
    : (CROP_CYCLE_STAGES_BY_TYPE[cycleType] || CROP_CYCLE_STAGES_BY_TYPE['Plant Cane (New Plant)']).map(s => ({ ...s }));
  
  // stageNumber is the SINGLE authoritative source of cycle position.
  // Never trust s.done from customStages — those flags can be stale from a previous
  // crop cycle when customStages wasn't fully reset before a sync snapshot overwrote them.
  const currentStageNum = Number(field?.stageNumber) || 1;
  const fieldStageName = (field?.stage || '').toLowerCase();

  // Cycle is complete ONLY when on Stage 6 AND explicitly flagged
  const isCycleCompleted = currentStageNum >= 6 && (
    field?.isCompleted === true ||
    fieldStageName.includes('complete') ||
    fieldStageName.includes('milling')
  );

  return stages.map((s, idx) => {
    const sNum = s.stageNumber || s.stageNum || (idx + 1);
    if (isCycleCompleted) {
      return { ...s, stageNumber: sNum, done: true, active: false };
    }
    // Derive done/active purely from the field's stageNumber — ignore s.done
    if (sNum < currentStageNum) {
      return { ...s, stageNumber: sNum, done: true, active: false };
    } else if (sNum === currentStageNum) {
      return { ...s, stageNumber: sNum, done: false, active: true };
    } else {
      return { ...s, stageNumber: sNum, done: false, active: false };
    }
  });
};

// Memoized Log Item Card to prevent re-rendering the entire list on expand/edit
const CompactLogItem = React.memo(function CompactLogItem({
  log,
  isDraft,
  isSelectMode = false,
  isSelected = false,
  onToggleSelect,
  isNewlyAdded = false,
  isExpanded,
  onToggleExpand,
  formatOperationName,
  formatStageName,
  t,
  editDraft,
  submitDraft,
  deleteDraft,
  editSubmittedLog,
  onViewAuditTrail,
  canEdit = true,
  cropYear,
  auditCoverage,
  s,
}) {
  const archivedLog = log.status === 'ARCHIVED';
  const isLocked = !isDraft && (archivedLog || isLogLocked(log));
  const isAmended = Array.isArray(log.amendments) && log.amendments.length > 0;
  const editCount = isAmended ? log.amendments.length : 0;
  const latestEdit = isAmended ? log.amendments[log.amendments.length - 1] : null;
  const latestAmendmentSummary = amendmentSummary(log.amendments, users);
  const semanticPresentation = operationPresentation(log);
  const operationSyncState = isDraft ? { status: 'DRAFT', isSynced: false } : getOperationSyncState(log.id);
  const isNew = Boolean(isNewlyAdded || log.isNew);

  return (
    <View style={[
      s.compactLogCard, 
      isDraft && { borderColor: COLORS.border, backgroundColor: '#FFFFFF', borderWidth: 1.5 },
      isNew && { 
        backgroundColor: '#F6FAF3',
        borderColor: COLORS.primaryBorder,
        borderWidth: 1.5
      },
      isSelected && { borderColor: COLORS.primary, borderWidth: 1.5, backgroundColor: '#F4FAF0' }
    ]}>
      <TouchableOpacity
        style={s.compactLogHeader}
        onPress={isDraft && isSelectMode ? onToggleSelect : onToggleExpand}
        activeOpacity={0.7}
      >
        {isDraft && isSelectMode ? (
          <TouchableOpacity
            onPress={(e) => {
              if (e && e.stopPropagation) e.stopPropagation();
              onToggleSelect && onToggleSelect();
            }}
            style={{ paddingRight: 8, paddingVertical: 4 }}
            activeOpacity={0.7}
          >
            <Ionicons
              name={isSelected ? "checkbox" : "square-outline"}
              size={20}
              color={isSelected ? COLORS.primary : COLORS.textMuted}
            />
          </TouchableOpacity>
        ) : isNew ? (
          <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: COLORS.primary, marginRight: 2 }} />
        ) : null}

        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {isDraft && (
              <View style={{ backgroundColor: '#F3F4F6', borderWidth: 1, borderColor: '#E5E7EB', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs }}>
                <Text style={{ fontSize: 9, fontWeight: '800', color: '#4B5563' }}>DRAFT</Text>
              </View>
            )}
            {log.sraOperationId && (
              <View style={{ backgroundColor: COLORS.primaryBg, paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs }}>
                <Text style={{ fontSize: 10, fontWeight: '900', color: COLORS.primary }}>{log.sraOperationId}</Text>
              </View>
            )}
            <Text style={s.compactLogTitle}>
              {formatOperationName ? formatOperationName(log.operationName || log.activity) : log.operationName || log.activity}
            </Text>

            {semanticPresentation.isSupplemental && (
              <View style={{ backgroundColor: '#FEF3C7', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#FEF0D0' }}>
                <Text style={{ fontSize: 9.5, fontWeight: '800', color: '#92400E' }}>Supplemental</Text>
              </View>
            )}
            {semanticPresentation.isManagerTakeover && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: '#F7F4ED', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#DED5C3' }}>
                <Ionicons name="shield-checkmark" size={10} color="#6B5735" />
                <Text style={{ fontSize: 9.5, fontWeight: '800', color: '#6B5735' }}>Manager Takeover</Text>
              </View>
            )}
            {semanticPresentation.isAmended && (
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: '#EBF3FB', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#CCE0F5' }}
                onPress={() => onViewAuditTrail && onViewAuditTrail(log)}
                activeOpacity={0.7}
              >
                <Ionicons name="shield-checkmark" size={10} color="#0B63B7" />
                <Text style={{ fontSize: 9.5, fontWeight: '800', color: '#0B63B7' }}>
                  {`Amended (${editCount}x)`}
                </Text>
              </TouchableOpacity>
            )}

            {!isDraft && auditCoverage && (
              <View style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 3,
                backgroundColor: auditCoverage.status === AUDIT_STATUS.CERTIFIED ? '#EBF7EE' : auditCoverage.status === AUDIT_STATUS.PENDING_REVIEW ? '#EFF6FF' : auditCoverage.status === AUDIT_STATUS.RETURNED ? '#FEF3C7' : COLORS.primaryBg,
                paddingHorizontal: 6,
                paddingVertical: 1.5,
                borderRadius: RADIUS.xs,
                borderWidth: 1,
                borderColor: auditCoverage.status === AUDIT_STATUS.CERTIFIED ? '#B7DEC0' : auditCoverage.status === AUDIT_STATUS.PENDING_REVIEW ? '#BFDBFE' : auditCoverage.status === AUDIT_STATUS.RETURNED ? '#FDE68A' : COLORS.primaryBorder
              }}>
                <Ionicons name="document-text-outline" size={10} color={auditCoverage.status === AUDIT_STATUS.CERTIFIED ? COLORS.success : auditCoverage.status === AUDIT_STATUS.PENDING_REVIEW ? '#1D4ED8' : auditCoverage.status === AUDIT_STATUS.RETURNED ? '#92400E' : COLORS.primary} />
                <Text style={{ fontSize: 9.5, fontWeight: '800', color: auditCoverage.status === AUDIT_STATUS.CERTIFIED ? COLORS.success : auditCoverage.status === AUDIT_STATUS.PENDING_REVIEW ? '#1D4ED8' : auditCoverage.status === AUDIT_STATUS.RETURNED ? '#92400E' : COLORS.primary }}>
                  {auditCoverage.label}
                </Text>
              </View>
            )}

            {/* Operation-log lifecycle is independent of audit-report certification. */}
            {archivedLog ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: '#F3F4F6', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#E5E7EB' }}>
                <Ionicons name="archive-outline" size={10} color="#4B5563" />
                <Text style={{ fontSize: 9.5, fontWeight: '800', color: '#4B5563' }}>
                  Archived
                </Text>
              </View>
            ) : isLocked ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: '#F3F4F6', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#E5E7EB' }}>
                <Ionicons name="lock-closed" size={10} color="#4B5563" />
                <Text style={{ fontSize: 9.5, fontWeight: '800', color: '#4B5563' }}>
                  Locked
                </Text>
              </View>
            ) : null}
          </View>

          {log.childOperationName ? (
            <Text style={{ marginTop: 3, fontSize: 11.5, fontWeight: '700', color: COLORS.textSecondary, flexShrink: 1 }}>
              Child operation: {log.childOperationName}
            </Text>
          ) : null}
          
          {/* Connected Parent Stage Badge */}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2, flexWrap: 'wrap' }}>
            <Ionicons name="git-branch-outline" size={11} color={COLORS.primary} />
            <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.primary, flexShrink: 1 }}>
              {formatStageName ? formatStageName(log.stageName || `Stage ${log.stageNumber}`, true) : log.stageName || `Stage ${log.stageNumber}`}
            </Text>
          </View>

          <Text style={[s.compactLogSub, { marginTop: 2 }]}>
            {formatDisplayDate(log.date || log.period)} · {log.hectares} Ha · {log.people} Workers{log.subItems?.length ? ` · ${log.subItems.length} ${t('child_items_lbl', 'Items')}` : ''}
          </Text>
        </View>

        <View style={{ alignItems: 'flex-end', marginLeft: 8, flexShrink: 0 }}>
          <Text style={[s.compactLogCost, { color: COLORS.text, fontWeight: '800' }]}>
            ₱{Number(log.cost || log.totalCost || 0).toLocaleString()}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 3 }}>
            {log.isOffline && <Ionicons name="cloud-offline-outline" size={12} color={COLORS.textMuted} />}
            <Ionicons name={isExpanded ? "chevron-up" : "chevron-down"} size={14} color={COLORS.textMuted} />
          </View>
        </View>
      </TouchableOpacity>

      {/* Expandable Details Drawer with Child Sub-Items */}
      {isExpanded && (
        <View style={s.compactLogDrawer}>
          <View style={s.compactLogDivider} />

          {/* Stage & Scope Context Card */}
          <View style={{ backgroundColor: '#F8FAF5', borderRadius: RADIUS.md, padding: 10, borderWidth: 1, borderColor: '#E4EEE1', gap: 4 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 6 }}>
              <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 5, flexGrow: 1, flexBasis: 190, minWidth: 0 }}>
                <Ionicons name="leaf-outline" size={13} color={COLORS.primary} />
                <Text style={{ fontSize: 12.5, fontWeight: '800', color: COLORS.primary, flexShrink: 1 }}>
                  Stage at Recording: {semanticPresentation.stageLabel || 'Unknown'}
                </Text>
              </View>
              {!isDraft && (
                <View style={[s.receiptStatusBadge, { backgroundColor: operationSyncState.isSynced ? '#F2FBF2' : '#FFFBF0', borderColor: operationSyncState.isSynced ? '#D5ECD5' : '#FEF0D0', paddingVertical: 2.5, paddingHorizontal: 7 }]}>
                  <Ionicons name={operationSyncState.isSynced ? 'checkmark-circle' : (operationSyncState.status === 'SYNCING' ? 'sync-outline' : 'cloud-offline-outline')} size={11} color={operationSyncState.isSynced ? '#16A34A' : '#C97A00'} />
                  <Text style={[s.receiptStatusText, { fontSize: 10, fontWeight: '800', color: operationSyncState.isSynced ? '#16A34A' : '#C97A00' }]}>
                    {operationSyncState.status === 'SYNCING' ? 'Syncing...' : operationSyncState.status === 'FAILED' ? 'Sync Failed' : operationSyncState.isSynced ? 'Synced' : 'Pending Sync'}
                  </Text>
                </View>
              )}
            </View>
            <Text style={{ fontSize: 11.5, color: COLORS.textSecondary, marginTop: 2 }}>
              {formatDisplayDate(log.date || log.period)} · {log.hectares} {t('hectares_unit', 'Hectares')} · {log.people} {t('workers_unit', 'Workers')}
            </Text>
            {!isDraft && (
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary }}>
                Crop Year Cycle: {formatCropYearDisplay(log.cropYearCycle || cropYear)}
              </Text>
            )}
            {log.variety ? (
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary }}>
                Sugarcane Variety: {log.variety}
              </Text>
            ) : null}
            {!isDraft && (
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary }}>
                Recorded By: {log.submittedByUserId || log.loggedById || 'Unknown'}
              </Text>
            )}
            {!isDraft && log.updatedAt && (
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary }}>
                Last Modified: {formatDisplayDate(log.updatedAt)}
              </Text>
            )}
            {!isDraft && auditCoverage && (
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary }}>
                Audit Report: <Text style={{ fontWeight: '800', color: COLORS.text }}>{auditCoverage.reportId}</Text> · {auditCoverage.label}
              </Text>
            )}
            {archivedLog && log.archivedAt && (
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary }}>
                Archived: {formatDisplayDate(log.archivedAt)}
              </Text>
            )}
          </View>

          {/* Child Items / Materials & Inputs Breakdown (Senior Accessible 2-Line Layout) */}
          {log.subItems && log.subItems.length > 0 && (
            <View style={{ backgroundColor: '#FFFFFF', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, padding: 10, marginVertical: 4 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: '#F0F4EC' }}>
                <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.primary, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                  {t('op_children_materials_lbl', 'Activities & Materials')} ({log.subItems.length})
                </Text>
                <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>
                  Amount
                </Text>
              </View>

              <View style={{ gap: 8 }}>
                {log.subItems.map((si, idx) => (
                  <View key={si.id || idx} style={{ paddingBottom: idx < log.subItems.length - 1 ? 8 : 0, borderBottomWidth: idx < log.subItems.length - 1 ? 1 : 0, borderBottomColor: '#F5F5F5' }}>
                    {/* Line 1: Full un-truncated description with comfortable typography */}
                    <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, lineHeight: 18 }}>
                      {si.description}
                    </Text>
                    {/* Line 2: Clearly spaced calculation and bold subtotal */}
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 3 }}>
                      <Text style={{ fontSize: 12, color: COLORS.textSecondary, fontWeight: '500' }}>
                        {si.qty} {si.unit} × ₱{Number(si.unitCost || 0).toLocaleString()} / {si.unit}
                      </Text>
                      <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text }}>
                        ₱{Number(si.subTotal || (Number(si.qty || 0) * Number(si.unitCost || 0))).toLocaleString()}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            </View>
          )}

          {/* Direct Operation Input (if no child sub-items) */}
          {Boolean(log.inputQty) && (!log.subItems || log.subItems.length === 0) && (
            <View style={{ backgroundColor: '#FFFFFF', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, padding: 10, marginVertical: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.primary, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
                {t('direct_op_input_lbl', 'Direct Operation Input')}
              </Text>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 }}>
                <Text style={{ fontSize: 12, color: COLORS.textSecondary, fontWeight: '500', flexGrow: 1, flexBasis: 160, minWidth: 0 }}>
                  {log.inputQty} {log.inputUnit || 'HA'} {log.directRate ? `× ₱${Number(log.directRate).toLocaleString()} / ${log.inputUnit || 'HA'}` : ''}
                </Text>
                <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text }}>
                  ₱{Number(log.totalCost != null ? log.totalCost : (log.cost || 0)).toLocaleString()}
                </Text>
              </View>
            </View>
          )}

          {/* Total Cost Highlight Card */}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, backgroundColor: '#F4FAF0', borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#D7ECD0', paddingHorizontal: 12, paddingVertical: 10, marginVertical: 2 }}>
            <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text, flexGrow: 1, flexBasis: 150, minWidth: 0 }}>
              {t('stat_total_cost', 'Total Recorded Cost')}
            </Text>
            <Text style={{ fontSize: 16, fontWeight: '900', color: COLORS.primary }}>
              ₱{Number(log.totalCost != null ? log.totalCost : (log.cost || 0)).toLocaleString()}
            </Text>
          </View>

          {/* Subtle Technical Reference ID (Moved down away from primary line of sight) */}
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'flex-start', gap: 4, marginTop: 2, paddingHorizontal: 2 }}>
            <Ionicons name="receipt-outline" size={11} color={COLORS.textMuted} />
            <Text selectable style={{ fontSize: 10.5, lineHeight: 15, color: COLORS.textMuted, fontFamily: 'monospace', flex: 1, minWidth: 0 }}>
              Ref #{log.id}
            </Text>
          </View>

          {/* Manager Revision & Correction Box in Drawer if amended */}
          {isAmended && (
            <View style={{ backgroundColor: '#F0F6FC', borderWidth: 1, borderColor: '#CCE0F5', borderRadius: RADIUS.sm, padding: 10, marginVertical: 6, gap: 6 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: '#DCEBFA', paddingBottom: 5 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                  <Ionicons name="shield-checkmark" size={13} color="#0B63B7" />
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: '#0B63B7' }}>
                    Amendment Summary
                  </Text>
                </View>
                {latestEdit?.amendedAt && (
                  <Text style={{ fontSize: 10, color: COLORS.textMuted }}>{latestAmendmentSummary.editedAt}</Text>
                )}
              </View>

              {latestEdit && (
                <>
                  <Text style={{ fontSize: 12, color: COLORS.text, fontWeight: '800' }}>
                    Amended {editCount} time{editCount === 1 ? '' : 's'}
                  </Text>
                  <Text style={{ fontSize: 11, color: COLORS.textSecondary }}>
                    Last edited by <Text style={{ fontWeight: '800' }}>{latestAmendmentSummary.editor?.name}</Text> · {latestAmendmentSummary.editor?.role}
                  </Text>
                  {latestEdit.reason && (
                    <View style={{ backgroundColor: '#FFFFFF', padding: 6, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#E1EDF8' }}>
                      <Text style={{ fontSize: 10, fontWeight: '700', color: '#0B63B7' }}>Reason</Text>
                      <Text style={{ fontSize: 11.5, color: COLORS.text, marginTop: 1 }}>{latestEdit.reason}</Text>
                    </View>
                  )}
                  {latestEdit.changes && formatAmendmentChanges(latestEdit.changes).length > 0 && (
                    <View style={{ backgroundColor: '#FFFFFF', padding: 6, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#E1EDF8', gap: 3 }}>
                      <Text style={{ fontSize: 10, fontWeight: '700', color: COLORS.textMuted, textTransform: 'uppercase' }}>Changes</Text>
                      <Text style={{ fontSize: 10.5, color: COLORS.text }}>
                        Open the amendment history to review {formatAmendmentChanges(latestEdit.changes).length} meaningful change(s).
                      </Text>
                    </View>
                  )}
                </>
              )}

              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#CCE0F5', borderRadius: RADIUS.xs, paddingVertical: 6, marginTop: 2 }}
                onPress={() => onViewAuditTrail && onViewAuditTrail(log)}
                activeOpacity={0.75}
              >
                <Ionicons name="document-text-outline" size={13} color="#0B63B7" />
                <Text style={{ fontSize: 11, fontWeight: '700', color: '#0B63B7' }}>
                  View Amendment History
                </Text>
                <Ionicons name="chevron-forward" size={12} color="#0B63B7" />
              </TouchableOpacity>
            </View>
          )}

          {/* Locked Notice */}
          {archivedLog ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#F9FAFB', borderWidth: 1, borderColor: '#E5E7EB', borderRadius: RADIUS.sm, paddingHorizontal: 10, paddingVertical: 6, marginVertical: 4 }}>
              <Ionicons name="archive-outline" size={13} color="#6B7280" />
              <Text style={{ fontSize: 11, fontWeight: '600', color: '#4B5563', flex: 1 }}>
                Past Crop Year Cycle Record — Archived historical data.
              </Text>
            </View>
          ) : isLocked ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#F9FAFB', borderWidth: 1, borderColor: '#E5E7EB', borderRadius: RADIUS.sm, paddingHorizontal: 10, paddingVertical: 6, marginVertical: 4 }}>
              <Ionicons name="lock-closed" size={13} color="#6B7280" />
              <Text style={{ fontSize: 11, fontWeight: '600', color: '#4B5563', flex: 1 }}>
                Locked Record — Protected against modifications.
              </Text>
            </View>
          ) : null}

          {/* Actions inside drawer */}
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: COLORS.border }}>
            {isDraft ? (
              <>
                <TouchableOpacity
                  style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: '#fff', borderWidth: 1.5, borderColor: COLORS.primary, borderRadius: RADIUS.sm, paddingVertical: 7 }}
                  onPress={() => editDraft(log)}
                >
                  <Ionicons name="create-outline" size={14} color={COLORS.primary} />
                  <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.primary }}>{t('btn_edit_draft', 'Edit Draft')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{ flex: 1.3, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: COLORS.primary, borderRadius: RADIUS.sm, paddingVertical: 7 }}
                  onPress={() => submitDraft(log)}
                >
                  <Ionicons name="paper-plane-outline" size={14} color="#fff" />
                  <Text style={{ fontSize: 11, fontWeight: '800', color: '#fff' }}>{t('btn_submit_draft', 'Submit Draft')}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{ width: 36, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFF5F5', borderRadius: RADIUS.sm, borderWidth: 1, borderColor: '#FECACA' }}
                  onPress={() => deleteDraft(log.id)}
                >
                  <Ionicons name="trash-outline" size={15} color="#DC2626" />
                </TouchableOpacity>
              </>
            ) : archivedLog ? (
              <TouchableOpacity
                style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#F3F4F6', borderWidth: 1, borderColor: '#E5E7EB', borderRadius: RADIUS.sm, paddingVertical: 8 }}
                onPress={() => Alert.alert('Archived Crop Year Cycle', 'This operation log belongs to a previous Crop Year Cycle and is permanently preserved in the historical archive for regulatory compliance.')}
              >
                <Ionicons name="archive-outline" size={13} color="#6B7280" />
                <Text style={{ fontSize: 11.5, fontWeight: '700', color: '#6B7280' }}>Past Crop Year Cycle Record (Archived)</Text>
              </TouchableOpacity>
            ) : isLocked ? (
              <TouchableOpacity
                style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#F3F4F6', borderWidth: 1, borderColor: '#E5E7EB', borderRadius: RADIUS.sm, paddingVertical: 8 }}
                onPress={() => Alert.alert('Locked Record', 'This operation log is locked against direct modifications.')}
              >
                <Ionicons name="lock-closed" size={13} color="#6B7280" />
                <Text style={{ fontSize: 11.5, fontWeight: '700', color: '#6B7280' }}>Locked Record</Text>
              </TouchableOpacity>
            ) : canEdit ? (
              <>
                <TouchableOpacity
                  style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: '#F8FAF5', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingVertical: 7 }}
                  onPress={() => editSubmittedLog(log)}
                >
                  <Ionicons name="create-outline" size={14} color={COLORS.primary} />
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.primary }}>
                    {t('btn_edit', 'Edit')}
                  </Text>
                </TouchableOpacity>

              </>
            ) : null}
          </View>
        </View>
      )}
    </View>
  );
});

export default function FieldOpsScreen({ navigation, route }) {
  const { t, formatSyncTime, formatOperationName, formatStageName, formatPhaseMonth } = useTranslation();
  const [synced, setSyncedState] = useState(getIsSynced());
  const [session, setSessionLocal] = useState(() => getCurrentSession() || {});
  const [activeRole, setActiveRole] = useState(getCurrentSession().role);
  const [deviceOnline, setDeviceOnline] = useState(getNetworkStatus());
  const [dataRevision, setDataRevision] = useState(0);
  const canonicalBlockFarms = React.useMemo(() => uniqueRecordsById(blockFarms), [dataRevision]);
  const pendingAuditReports = React.useMemo(() => auditReports.filter(report => canonicalAuditStatus(report.status) === AUDIT_STATUS.PENDING_REVIEW), [dataRevision]);
  const pendingAuditPage = usePagination(pendingAuditReports, {
    resetKey: session?.employeeId || session?.id,
  });
  const [managerFieldFilter, setManagerFieldFilter] = useState('all');
  const sessionUserId = session?.employeeId || session?.id || '';

  useEffect(() => {
    const unsubNet = subscribeToNetwork((online) => {
      setDeviceOnline(online);
    });
    return () => {
      if (typeof unsubNet === 'function') unsubNet();
    };
  }, []);

  const managedFarmIds = React.useMemo(() => managedBlockFarmIds(canonicalBlockFarms, sessionUserId), [canonicalBlockFarms, sessionUserId]);

  const accessibleFields = React.useMemo(() => (fields || []).filter(field => {
    if (activeRole === 'Farm Member') {
      return (
        field.memberUserId === sessionUserId ||
        (session?.fieldId && field.id === session?.fieldId)
      );
    }
    if (activeRole === 'Farm Manager') {
      // In OFFLINE mode: Farm Manager managed fields CANNOT be seen.
      // Only their OWN personal field plot can be accessed (if they have one).
      if (!deviceOnline) {
        return (
          field.memberUserId === sessionUserId ||
          (session?.fieldId && field.id === session?.fieldId)
        );
      }
      return (
        managedFarmIds.has(field.blockFarmId) || field.memberUserId === sessionUserId
      );
    }
    return true;
  }), [dataRevision, activeRole, sessionUserId, session?.fieldId, deviceOnline, managedFarmIds]);
  const personalFields = React.useMemo(() => accessibleFields.filter(field => (
    field.memberUserId === sessionUserId || (session?.fieldId && field.id === session.fieldId)
  )), [accessibleFields, sessionUserId, session?.fieldId]);
  const scopedFields = activeRole === 'Farm Manager' && deviceOnline && managerFieldFilter === 'my'
    ? personalFields
    : accessibleFields;
  const targetFarm = blockFarmDisplayName([...managedFarmIds][0], canonicalBlockFarms, 'Unassigned Block Farm');
  const [selectedFarm, setSelectedFarm] = useState('All');
  const [selectedField, setSelectedField] = useState(() => {
    const curSess = getCurrentSession() || {};
    const userId = curSess.employeeId || curSess.id || '';
    const isNet = getNetworkStatus();
    // In offline mode: Farm Manager and Farm Member only find their OWN personal field plot!
    if (curSess.role === 'Farm Member' || !isNet) {
      const myField = (fields || []).find(f => 
        f && (
          f.memberUserId === userId ||
          (curSess.fieldId && f.id === curSess.fieldId)
        )
      );
      return myField || null;
    }
    if (curSess.role === 'Farm Manager') {
      const ownField = (fields || []).find(field => field?.memberUserId === userId || (curSess.fieldId && field?.id === curSess.fieldId));
      if (ownField) return ownField;
      const farmIds = managedBlockFarmIds(canonicalBlockFarms, userId);
      const foundField = (fields || []).find(field => 
        farmIds.has(field.blockFarmId)
      );
      return foundField || null;
    }
    return (fields && fields.length > 0 ? fields[0] : null);
  });

  const scopedSelectedField = selectedField && scopedFields.find(field => field.id === selectedField.id);
  const safeField = scopedSelectedField || scopedFields[0] || {
    id: 'Unassigned',
    ha: '0.0',
    member: session?.name || 'Farm Member',
    memberName: session?.name || 'Farm Member',
    stage: 'Pre-Planting & Land Preparation',
    stageNumber: 1,
    cycleType: 'Plant Cane (New Plant)',
    cropYear: '',
    synced: false,
    lastSync: 'Never'
  };
  const [showAuditHistoryModal, setShowAuditHistoryModal] = useState(false);
  const [showCropYearCompilation, setShowCropYearCompilation] = useState(false);
  const [auditHistoryReports, setAuditHistoryReports] = useState([]);
  const [auditHistoryCursor, setAuditHistoryCursor] = useState(null);
  const [auditHistoryHasMore, setAuditHistoryHasMore] = useState(false);
  const [isLoadingAuditHistory, setIsLoadingAuditHistory] = useState(false);
  const [exportingAuditId, setExportingAuditId] = useState(null);
  const currentRealMonth = displayPeriod(businessPeriodKey());
  const [compileMonth, setCompileMonth] = useState(currentRealMonth);
  const [managerLedgerScope, setManagerLedgerScope] = useState('selected');
  const [logs, setLogs] = useState(() => Array.isArray(operationLogs) ? [...operationLogs] : []);

  React.useEffect(() => {
    if (canonicalRole(session?.role) !== 'FARM_MANAGER') return;
    const actorId = session?.employeeId || session?.id || '';
    const assignedFarm = blockFarms.find(farm => farm.managerUserId === actorId);
    if (!assignedFarm) return;
    const farmFieldIds = new Set(fields.filter(field => field.blockFarmId === assignedFarm.id).map(field => field.id));
    const currentPeriod = businessPeriodKey();
    const periods = Array.from(new Set(logs
      .filter(log => farmFieldIds.has(log.fieldId)
        && ['ACTIVE', 'ARCHIVED'].includes(String(log.status || '').toUpperCase())
        && !log.isDraft)
      .map(log => String(log.performedOn || log.isoDate || '').slice(0, 7))
      .filter(period => /^\d{4}-(0[1-9]|1[0-2])$/.test(period) && period <= currentPeriod)))
      .sort();
    const unresolved = periods.find(period => {
      const matching = auditReports.filter(report => report.blockFarmId === assignedFarm.id && toReportPeriod(report.periodKey || report.period || report.month) === period)
        .sort((left, right) => Number(right.reportVersion || 1) - Number(left.reportVersion || 1));
      const coveredIds = reportedOperationIds(matching);
      return logs.some(log => farmFieldIds.has(log.fieldId)
        && ['ACTIVE', 'ARCHIVED'].includes(String(log.status || '').toUpperCase())
        && String(log.performedOn || log.isoDate || '').startsWith(`${period}-`)
        && !coveredIds.has(String(log.id)));
    });
    setCompileMonth(displayPeriod(unresolved || currentPeriod));
  }, [session?.employeeId, session?.id, session?.role, logs.length, auditReports.length, fields.length, blockFarms.length]);

  const loadAuditHistory = async (append = false) => {
    if (isLoadingAuditHistory || canonicalRole(session?.role) !== 'SRA_ADMIN') return;
    if (!getNetworkStatus()) {
      setAuditHistoryReports(getSraCertifiedAuditHistory());
      setAuditHistoryCursor(null);
      setAuditHistoryHasMore(false);
      return;
    }
    setIsLoadingAuditHistory(true);
    try {
      const page = await fetchAuditHistoryPage({ cursor: append ? auditHistoryCursor : null, limit: 20 });
      setAuditHistoryReports(current => append ? [...current, ...page.reports] : page.reports);
      setAuditHistoryCursor(page.nextCursor);
      setAuditHistoryHasMore(page.hasMore);
    } catch (error) {
      safeAlert('History Unavailable', error.message || 'Reconnect to load certified audit history.');
    } finally {
      setIsLoadingAuditHistory(false);
    }
  };

  const openSraAuditHistory = () => {
    setShowAuditHistoryModal(true);
    loadAuditHistory(false);
  };

  const availableAuditMonths = React.useMemo(() => {
    const monthsMap = new Map();
    const now = new Date();
    
    // 1. Current real-time month + past 5 calendar months
    for (let i = 0; i < 6; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
      monthsMap.set(key, d);
    }

    // 2. Any months from actual recorded operations
    (logs || []).forEach(l => {
      const dStr = l.date || l.period;
      if (dStr) {
        const d = new Date(dStr);
        if (!isNaN(d.getTime())) {
          const key = d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
          if (!monthsMap.has(key)) monthsMap.set(key, d);
        }
      }
    });

    return Array.from(monthsMap.entries())
      .sort((a, b) => b[1] - a[1])
      .map(entry => entry[0]);
  }, [logs]);

  useEffect(() => {
    const targetFieldId = route?.params?.fieldId || route?.params?.initialFieldId || route?.params?.takeOverFieldId;
    if (targetFieldId) {
      const targetF = accessibleFields.find(f => f && f.id === targetFieldId);
      if (targetF) {
        if (activeRole === 'Farm Manager' && !personalFields.some(field => field.id === targetF.id)) {
          setManagerFieldFilter('all');
        }
        setSelectedField(targetF);
        updateSessionFieldId(targetF.id);
        if (route?.params?.requestTakeOver || route?.params?.isTakeOver || route?.params?.takeOverFieldId) {
          // Reuse only a still-valid server grant for this exact field;
          // other fields still require manager password verification.
          setTakeOverAuthPassword('');
          setTakeOverAuthError('');
          setShowTakeOverAuthModal(!fieldTakeoverSession(takeoverSessions, session, targetF.id));
        }
        navigation.setParams({ fieldId: undefined, initialFieldId: undefined, takeOverFieldId: undefined, isTakeOver: undefined, requestTakeOver: undefined });
        return;
      }
    }
    
    // Auto-match logged-in member's field if none selected or if selected field doesn't belong to member
    const sess = getCurrentSession() || {};
    if (sess.role === 'Farm Member') {
      const myField = (fields || []).find(f => 
        f && f.memberUserId === (sess.employeeId || sess.id)
      );
      if (myField) {
        setSelectedField(myField);
      } else {
        setSelectedField(null);
      }
      return;
    }

    if ((!selectedField || !scopedFields.some(field => field.id === selectedField.id)) && scopedFields.length > 0) {
      setSelectedField(scopedFields[0]);
    } else if (scopedFields.length === 0 && selectedField) {
      setSelectedField(null);
    }
  }, [route?.params, dataRevision, managerFieldFilter, deviceOnline]);

  const [showLog, setShowLog] = useState(false);
  const [showQR, setShowQR] = useState(false);
  const [showAuditReceiveOptions, setShowAuditReceiveOptions] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [showTransferCodeInput, setShowTransferCodeInput] = useState(false);
  const [manualTransferCode, setManualTransferCode] = useState('');
  const [isResolvingTransferCode, setIsResolvingTransferCode] = useState(false);
  const [activeQRData, setActiveQRData] = useState(null);
  const [isSavingQrImage, setIsSavingQrImage] = useState(false);
  const qrSaveInFlightRef = useRef(false);
  const [isCompilingAudit, setIsCompilingAudit] = useState(false);
  const [isCheckingAuditReadiness, setIsCheckingAuditReadiness] = useState(false);
  const [incompleteAuditFields, setIncompleteAuditFields] = useState([]);
  const [showIncompleteAuditFields, setShowIncompleteAuditFields] = useState(false);
  const [auditCoverageContext, setAuditCoverageContext] = useState(null);
  const [auditMemberReview, setAuditMemberReview] = useState(null);
  const [submittingAuditId, setSubmittingAuditId] = useState(null);
  const auditCompilationLockRef = useRef(false);
  const qrSvgRef = useRef(null);
  const [scannedAuditReport, setScannedAuditReport] = useState(null);
  const [lastScannedAuditReport, setLastScannedAuditReport] = useState(null);
  const [queuedAuditReference, setQueuedAuditReference] = useState(null);
  const queuedAuditResolutionRef = useRef(false);
  const lastScannedMutationRef = useRef(0);
  const [pendingScannedPayload, setPendingScannedPayload] = useState('');
  const [scannedAuditDuplicate, setScannedAuditDuplicate] = useState(false);
  const qrTransferPartsRef = useRef(new Map());
  const [showSRAInspectModal, setShowSRAInspectModal] = useState(false);
  const auditInspectionCloseRequestedRef = useRef(false);
  const [auditReturnReason, setAuditReturnReason] = useState('');
  const [isAuditActionPending, setIsAuditActionPending] = useState(false);
  const [isCertifyingAudit, setIsCertifyingAudit] = useState(false);
  const [isLoadingAuditInspection, setIsLoadingAuditInspection] = useState(false);
  const [auditInspectionError, setAuditInspectionError] = useState('');
  const auditInspectionRequestRef = useRef(0);
  const inspectionOperations = Array.isArray(scannedAuditReport?.operationSnapshots) && scannedAuditReport.operationSnapshots.length > 0
    ? scannedAuditReport.operationSnapshots
    : (Array.isArray(scannedAuditReport?.operations) ? scannedAuditReport.operations : []);
  const inspectionFields = Array.isArray(scannedAuditReport?.fieldSnapshots) ? scannedAuditReport.fieldSnapshots : [];

  const sraStorageUserId = String(session?.employeeId || session?.id || '').trim();

  useEffect(() => {
    let active = true;
    const hydrationVersion = lastScannedMutationRef.current + 1;
    lastScannedMutationRef.current = hydrationVersion;
    if (canonicalRole(session?.role) !== 'SRA_ADMIN' || !sraStorageUserId) {
      setLastScannedAuditReport(null);
      setQueuedAuditReference(null);
      return () => { active = false; };
    }
    setLastScannedAuditReport(null);
    getItem(lastScannedAuditStorageKey(sraStorageUserId), null).then(storedReport => {
      if (active && lastScannedMutationRef.current === hydrationVersion && storedReport && typeof storedReport === 'object') {
        setLastScannedAuditReport(storedReport);
      }
    });
    getItem(pendingAuditReferenceStorageKey(sraStorageUserId), null).then(storedReference => {
      if (active && storedReference && typeof storedReference === 'object') setQueuedAuditReference(storedReference);
    });
    return () => { active = false; };
  }, [sraStorageUserId, session?.role]);

  const rememberLastScannedAudit = async report => {
    if (!report || !sraStorageUserId) return;
    lastScannedMutationRef.current += 1;
    const storedReport = { ...report, lastScannedAt: new Date().toISOString() };
    setLastScannedAuditReport(storedReport);
    await saveItem(lastScannedAuditStorageKey(sraStorageUserId), storedReport);
  };

  const queueAuditReferenceForRetry = async (payload, decoded = {}) => {
    if (!payload || !sraStorageUserId) return;
    const queued = {
      payload: String(payload),
      reportId: decoded.reportId || '',
      integrityHash: decoded.integrityHash || '',
      queuedAt: new Date().toISOString()
    };
    setQueuedAuditReference(queued);
    await saveItem(pendingAuditReferenceStorageKey(sraStorageUserId), queued);
  };

  const refreshLastScannedAuditIfMatching = async report => {
    if (!report || !lastScannedAuditReport || !sraStorageUserId) return;
    const currentId = String(lastScannedAuditReport.reportId || lastScannedAuditReport.id || '').trim();
    const updatedId = String(report.reportId || report.id || '').trim();
    if (!currentId || currentId !== updatedId) return;
    const storedReport = {
      ...lastScannedAuditReport,
      ...report,
      lastScannedAt: lastScannedAuditReport.lastScannedAt
    };
    lastScannedMutationRef.current += 1;
    setLastScannedAuditReport(storedReport);
    await saveItem(lastScannedAuditStorageKey(sraStorageUserId), storedReport);
  };

  const [logForm, setLogForm] = useState({
    id: null,
    fieldId: '',
    saveFieldId: true,
    sraOperationId: '',
    operationName: '',
    activity: '',
    category: '',
    cost: '',
    period: formatDisplayDate(new Date()),
    hectares: '',
    people: '',
    workers: [],
    subItems: [],
    inputQty: '',
    inputUnit: 'HA',
    inputName: '',
    taskId: null,
    variety: '',
    isSubmit: true
  });
  const operationFormField = fields.find(field => String(field.id || '').trim().toUpperCase() === String(logForm.fieldId || '').trim().toUpperCase()) || safeField;
  const operationFieldAreaHa = Number(operationFormField?.areaHa ?? operationFormField?.ha ?? 0);
  const [draftLogs, setDraftLogs] = useState(() => Array.isArray(draftLogsStore) ? [...draftLogsStore] : []);
  const [isSavingLog, setIsSavingLog] = useState(false);
  const submissionLockRef = React.useRef(false);
  const childSubmissionLockRef = React.useRef(new Set());
  const [submittingChildId, setSubmittingChildId] = useState(null);
  const [editingSubItemIdx, setEditingSubItemIdx] = useState(null);
  const [showExpenseEditor, setShowExpenseEditor] = useState(false);
  const [expenseDraft, setExpenseDraft] = useState({ description: '', qty: '1', unit: 'bag', unitCost: '', itemType: 'MATERIAL' });
  const [workerDraft, setWorkerDraft] = useState({ days: '1', rate: '' });
  const displayedLaborCost = Number(logForm.people || 0) * Number(workerDraft.days || 0) * Number(workerDraft.rate || 0);
  const displayedBaseCost = logForm.isGroup
    ? (logForm.subItems || []).reduce((sum, item) => sum + Number(item.subTotal || 0), 0)
    : Number(logForm.inputQty || 0) * Number(logForm.directRate || 0);
  const displayedOperationCost = displayedBaseCost + displayedLaborCost;
  const [isStartingCycle, setIsStartingCycle] = useState(false);
  const [selectedCycleClosureIds, setSelectedCycleClosureIds] = useState(new Set());
  const [stageActionId, setStageActionId] = useState(null);
  const [isBatchSubmittingDrafts, setIsBatchSubmittingDrafts] = useState(false);
  const [highlightedDraftIds, setHighlightedDraftIds] = useState(new Set());
  const [highlightedSubmittedLogIds, setHighlightedSubmittedLogIds] = useState(new Set());
  const [viewedLogIds, setViewedLogIds] = useState(new Set());
  const [selectedDraftIds, setSelectedDraftIds] = useState(new Set());
  const [isDraftSelectMode, setIsDraftSelectMode] = useState(false);
  const [logTab, setLogTab] = useState('submitted');
  const [logSearch, setLogSearch] = useState('');
  const [logCategoryFilter, setLogCategoryFilter] = useState('all');
  const [expandedLogId, setExpandedLogId] = useState(null);
  const [expandedStageCards, setExpandedStageCards] = useState({});
  const [logCurrentPage, setLogCurrentPage] = useState(1);
  const [showArchiveFilters, setShowArchiveFilters] = useState(false);
  const [archiveFilters, setArchiveFilters] = useState({ cropYearCycle: '', fieldId: '', operationDefinitionId: '', search: '' });
  const [archiveSearchDraft, setArchiveSearchDraft] = useState('');
  const [archiveState, setArchiveState] = useState({
    records: [], nextCursor: null, hasMore: false,
    isLoading: false, isLoadingMore: false, isCleared: false, error: null, loadMoreError: null
  });
  const archiveRequestIdRef = useRef(0);
  const archiveLoadMoreLockRef = useRef(false);
  const archivePreferenceScope = React.useMemo(
    () => getArchiveClearViewPreferenceScope(session),
    [session?.employeeId, session?.id, session?.userId, session?.uid, session?.email, session?.canonicalRole, session?.role]
  );
  const [hydratedArchivePreferenceScope, setHydratedArchivePreferenceScope] = useState('');
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [operationEditorReturnTarget, setOperationEditorReturnTarget] = useState(null);
  const [auditTrailReturnTarget, setAuditTrailReturnTarget] = useState(null);
  const [qrReturnTarget, setQrReturnTarget] = useState(null);
  const [returnToOperationEditorAfterCalendar, setReturnToOperationEditorAfterCalendar] = useState(false);
  const [returnToScreen, setReturnToScreen] = useState(null);

  const ledgerReturnTarget = () => ({ screen: 'ledger', tab: logTab });
  const restoreLedgerTarget = target => {
    if (target?.screen !== 'ledger') return;
    setLogTab(target.tab || 'submitted');
    setShowHistoryModal(true);
  };

  const getFieldStageLabel = field => {
    const stage = INITIAL_STAGES.find(item => item.number === Number(field?.stageNumber));
    if (!stage) return t('current_stage_unset', 'Current stage not set');
    return STAGE_DISPLAY_LABELS[stage.number] || stage.label;
  };

  const fieldSyncState = field => getFieldSyncState(field?.id);
  const fieldSyncLabel = field => {
    const state = fieldSyncState(field);
    if (state.status === 'SYNCING') return 'Syncing...';
    if (state.status === 'FAILED') return state.pendingCount > 0 ? `Sync Failed (${state.pendingCount})` : 'Sync Failed';
    if (state.status === 'PENDING') return state.pendingCount > 0 ? `Pending Sync (${state.pendingCount})` : 'Pending Sync';
    return t('synced', 'Synced');
  };

  // Subscribe to live dataStore updates so fields, logs and drafts are always 100% in sync
  useEffect(() => {
    const unsub = subscribe(() => {
      setLogs([...operationLogs]);
      setDraftLogs([...draftLogsStore]);
      setSyncedState(getIsSynced());
      if (selectedField?.id) {
        const freshField = fields.find(f => f.id === safeField.id);
        if (freshField) {
          // Use freshField as the source of truth for cycle-critical fields.
          // Do NOT spread prev first — that would allow stale prev.customStages,
          // prev.stageNumber, or prev.isCompleted to override the just-reset field.
          setSelectedField({ ...freshField });
          setCycleTasksByField(p => ({
            ...p,
            [freshField.id]: getFieldStages(freshField.id)
          }));
        }
      }
    });
    return unsub;
  }, [selectedField?.id]);

  // Automatically open the active cycle Operations Ledger or Drafts when navigating
  useEffect(() => {
    if (route?.params?.returnTo) {
      setReturnToScreen(route.params.returnTo);
    }
    if (route?.params?.highlightDraftIds || route?.params?.highlightDraftId) {
      const ids = route.params.highlightDraftIds || [route.params.highlightDraftId];
      setHighlightedDraftIds(new Set(ids));
      setDraftLogs([...draftLogsStore]);
    }
    if (route?.params?.openDrafts || route?.params?.initialTab === 'drafts' || route?.params?.tab === 'drafts') {
      setLogTab('drafts');
      setShowHistoryModal(true);
      setShowLog(false);
      setDraftLogs([...draftLogsStore]);
      navigation.setParams({ openDrafts: undefined, initialTab: undefined, tab: undefined, openLedger: undefined, returnTo: undefined, highlightDraftIds: undefined, highlightDraftId: undefined });
    } else if (route?.params?.openLedger) {
      if (activeRole === 'SRA Admin') {
        openSraAuditHistory();
      } else {
        setLogTab(route?.params?.initialTab || 'submitted');
        setShowHistoryModal(true);
      }
      setLogs([...operationLogs]);
      navigation.setParams({ openLedger: undefined, returnTo: undefined });
    }
  }, [route?.params?.openLedger, route?.params?.openDrafts, route?.params?.initialTab, route?.params?.tab, route?.params?.returnTo, route?.params?.highlightDraftIds, route?.params?.highlightDraftId]);

  const handleCloseHistoryModal = () => {
    setShowHistoryModal(false);
    if (returnToScreen === 'Home') {
      setReturnToScreen(null);
      if (navigation.canGoBack && navigation.canGoBack()) {
        navigation.goBack();
      } else {
        navigation.navigate('HomeMain');
      }
    }
  };
  const [pendingUsersList, setPendingUsersList] = useState(pendingUsers);
  const [showPendingModal, setShowPendingModal] = useState(false);
  const [showProvisionUserModal, setShowProvisionUserModal] = useState(false);
  const [pendingActionLoading, setPendingActionLoading] = useState(false);
  const [pendingFarmSelections, setPendingFarmSelections] = useState({});
  const [pendingFieldAssignmentModes, setPendingFieldAssignmentModes] = useState({});
  const [pendingFieldAreas, setPendingFieldAreas] = useState({});
  const [pendingVerificationReasonCodes, setPendingVerificationReasonCodes] = useState({});
  const [pendingVerificationReasonDetails, setPendingVerificationReasonDetails] = useState({});
  const [pendingVerificationDecisions, setPendingVerificationDecisions] = useState({});
  useEffect(() => {
    if (route?.params?.openPendingUsers) {
      setPendingUsersList([...pendingUsers]);
      setShowPendingModal(true);
      navigation.setParams({ openPendingUsers: undefined });
    }
  }, [route?.params?.openPendingUsers, navigation]);
  const [showCalendar, setShowCalendar] = useState(false);
  const [calDate, setCalDate] = useState(new Date());
  const [takeoverSessions, setTakeoverSessions] = useState({});
  const takeoverActorKey = JSON.stringify([sessionUserId, activeRole, session?.authVersion ?? '']);
  const takeoverActorRef = React.useRef(takeoverActorKey);
  const takeoverRequestRef = React.useRef({ busy: false, version: 0, scope: '' });
  const takeoverModalActorRef = React.useRef(takeoverActorKey);
  const takeoverScopeKey = JSON.stringify([takeoverActorKey, selectedField?.id || safeField.id]);
  takeoverRequestRef.current.scope = takeoverScopeKey;
  const takeoverSession = deviceOnline ? fieldTakeoverSession(takeoverSessions, session, safeField.id) : null;
  const operationCapabilities = getOperationCapabilities(session, safeField, takeoverSession);
  const isTakeOver = operationCapabilities.takeover;
  const takeoverGrant = isTakeOver ? takeoverSession.grant : null;
  const releaseFieldTakeover = () => setTakeoverSessions(previous => forgetFieldTakeover(previous, safeField.id));
  useEffect(() => {
    if (takeoverActorRef.current !== takeoverActorKey) {
      setTakeoverSessions({});
      takeoverActorRef.current = takeoverActorKey;
    }
  }, [takeoverActorKey]);
  useEffect(() => {
    const deadlines = Object.values(takeoverSessions).map(item => item.expiresAt);
    if (!deadlines.length) return undefined;
    const timer = setTimeout(() => setTakeoverSessions(previous => pruneFieldTakeovers(previous, session)),
      Math.max(0, Math.min(...deadlines) - Date.now()));
    return () => clearTimeout(timer);
  }, [takeoverSessions, takeoverActorKey]);
  const [showTakeOverAuthModal, setShowTakeOverAuthModal] = useState(false);
  const [takeOverAuthPassword, setTakeOverAuthPassword] = useState('');
  const [takeOverAuthError, setTakeOverAuthError] = useState('');
  const [authorizingTakeOver, setAuthorizingTakeOver] = useState(false);
  const [pendingTakeOverAction, setPendingTakeOverAction] = useState(null);
  useEffect(() => {
    const request = takeoverRequestRef.current;
    request.version++;
    request.busy = false;
    setAuthorizingTakeOver(false);
    if (takeoverModalActorRef.current !== takeoverActorKey) setShowTakeOverAuthModal(false);
    takeoverModalActorRef.current = takeoverActorKey;
    setPendingTakeOverAction(null);
    setTakeOverAuthPassword('');
    setTakeOverAuthError('');
    return () => { request.version++; request.busy = false; };
  }, [takeoverScopeKey]);

  const closeTakeOverAuthorization = () => {
    if (takeoverRequestRef.current.busy) return;
    takeoverRequestRef.current.version++;
    setShowTakeOverAuthModal(false);
    setPendingTakeOverAction(null);
    setTakeOverAuthPassword('');
    setTakeOverAuthError('');
    if (operationEditorReturnTarget) {
      restoreLedgerTarget(operationEditorReturnTarget);
      setOperationEditorReturnTarget(null);
    }
  };

  const handleInitiateTakeOver = (onAuthorizedAction = null) => {
    if (takeoverRequestRef.current.busy) return;
    if (!deviceOnline && !getNetworkStatus()) {
      Alert.alert(
        'Manager Takeover Unavailable Offline',
        'Manager Takeover cannot be performed while offline. In offline mode, only your personal field plot can be managed.'
      );
      return;
    }
    if (isTakeOver) {
      const exitScope = takeoverScopeKey;
      Alert.alert(
        'Exit Manager Takeover?',
        `End your takeover authorization for ${safeField.id}? Saved operations will remain. You will need to authorize this field again to make further changes.`,
        [
          { text: 'Stay Here', style: 'cancel' },
          { text: 'Exit Takeover', style: 'destructive', onPress: () => {
            if (takeoverRequestRef.current.scope !== exitScope) return;
            releaseFieldTakeover();
            setPendingTakeOverAction(null);
          } }
        ]
      );
      return;
    }
    if (typeof onAuthorizedAction === 'function') {
      setPendingTakeOverAction(() => onAuthorizedAction);
    } else {
      setPendingTakeOverAction(null);
    }
    setTakeOverAuthPassword('');
    setTakeOverAuthError('');
    if (showHistoryModal) setShowHistoryModal(false);
    setShowTakeOverAuthModal(true);
  };

  const handleConfirmTakeOverAuth = async () => {
    const request = takeoverRequestRef.current;
    if (request.busy) return;
    if (!getNetworkStatus()) { setTakeOverAuthError('Connect to HUGPONG before authorizing Manager Takeover.'); return; }
    const password = String(takeOverAuthPassword || '');
    if (!password.trim()) { setTakeOverAuthError('Enter your Farm Manager password.'); return; }
    const version = ++request.version;
    const scope = takeoverScopeKey;
    const isCurrent = () => request.version === version && request.scope === scope;
    request.busy = true;
    setAuthorizingTakeOver(true);
    setTakeOverAuthError('');
    try {
      const authorization = await verifyCurrentPassword(password, selectedField?.id || safeField.id, { throwOnError: true });
      if (!isCurrent()) return;
      if (!authorization?.takeoverGrant) throw new Error('Manager Takeover could not be authorized. Please try again.');
      const authorized = rememberFieldTakeover({}, session, selectedField?.id || safeField.id,
        authorization.takeoverGrant, authorization.takeoverGrantExpiresAt);
      setTakeoverSessions(previous => ({ ...pruneFieldTakeovers(previous, session), ...authorized }));
      setShowTakeOverAuthModal(false);
      setTakeOverAuthPassword('');
      if (typeof pendingTakeOverAction === 'function') {
        const pendingCallback = pendingTakeOverAction;
        setPendingTakeOverAction(null);
        setTimeout(() => { if (isCurrent()) pendingCallback(); }, 150);
      }
    } catch (error) {
      if (isCurrent()) setTakeOverAuthError(error.message || 'Authorization could not be completed. Please try again.');
    } finally {
      if (isCurrent()) { request.busy = false; setAuthorizingTakeOver(false); }
    }
  };

  const checkTakeOverRequired = (actionDesc = 'record stage work or log operations', onAuthorizedAction = null) => {
    if (activeRole === 'Farm Manager' && operationCapabilities.requiresTakeover) {
      if (!deviceOnline && !getNetworkStatus()) {
        Alert.alert(
          'Offline Access Restricted',
          'Manager field changes require a fresh server-verified takeover authorization and cannot be performed offline.'
        );
        return true;
      }
      Alert.alert(
        'Manager Takeover Required',
        `This field is managed by ${selectedField?.member || 'the assigned Farm Member'}. To ${actionDesc}, please authorize Manager Takeover first.`,
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => {
              setPendingTakeOverAction(null);
              if (showHistoryModal) setOperationEditorReturnTarget(null);
            }
          },
          { text: 'Manager Takeover', onPress: () => handleInitiateTakeOver(onAuthorizedAction) }
        ]
      );
      return true;
    }
    return false;
  };
  const [showFieldsModal, setShowFieldsModal] = useState(false);
  const [fieldSearch, setFieldSearch] = useState('');
  const [fieldsModalPage, setFieldsModalPage] = useState(1);
  const [showOpPicker, setShowOpPicker] = useState(false);
  const [showCycleModal, setShowCycleModal] = useState(false);
  const [cycleTypeForm, setCycleTypeForm] = useState({
    cycleType: 'Plant Cane (New Plant)',
    cropYear: cropYearCycleForDate()
  });
  useEffect(() => {
    const currentCycle = cropCycles.find(cycle => cycle.id === selectedField?.currentCycleId);
    const nextCropYear = nextCropYearCycle(currentCycle?.cropYear || selectedField?.cropYear);
    if (nextCropYear) setCycleTypeForm(previous => ({ ...previous, cropYear: nextCropYear }));
  }, [selectedField?.currentCycleId, selectedField?.cropYear]);
  const [showManagerAssignModal, setShowManagerAssignModal] = useState(false);
  const [managerAssignError, setManagerAssignError] = useState('');
  const [showOwnerDropdown, setShowOwnerDropdown] = useState(false);
  const [managerAssignForm, setManagerAssignForm] = useState({
    userId: '',
    fieldId: '',
    blockFarm: '',
    blockFarmId: '',
    ha: '1.5',
    isEditing: false
  });
  const [isAssigningPlot, setIsAssigningPlot] = useState(false);
  const managerOwnedFarms = canonicalBlockFarms.filter(farm => farm.managerUserId === sessionUserId);
  const managerSelectedFarm = managerAssignForm.blockFarmId
    ? managerOwnedFarms.find(farm => farm.id === managerAssignForm.blockFarmId)
    : (!managerAssignForm.isEditing && managerOwnedFarms.length === 1 ? managerOwnedFarms[0] : null);
  const canSaveManagerPlot = Boolean(managerSelectedFarm?.id)
    && String(managerSelectedFarm?.status || 'ACTIVE').toUpperCase() === 'ACTIVE';
  const managerAvailableAreaHa = (() => {
    const declared = Number(managerSelectedFarm?.declaredAreaHa ?? managerSelectedFarm?.declaredHa);
    if (!Number.isFinite(declared)) return null;
    const allocated = fields
      .filter(field => field.id !== managerAssignForm.fieldId
        && field.blockFarmId === managerSelectedFarm?.id
        && String(field.status || 'ACTIVE').toUpperCase() === 'ACTIVE')
      .reduce((sum, field) => {
        const area = Number(field.areaHa ?? field.ha ?? 0);
        return sum + (Number.isFinite(area) && area > 0 ? area : 0);
      }, 0);
    return Math.max(0, Number((declared - allocated).toFixed(4)));
  })();

  const openAssignModal = (fieldToEdit = null) => {
    if (fieldToEdit && !fieldToEdit.editStatus?.editable) {
      Alert.alert('Field editing unavailable', fieldToEdit.editStatus?.reason || 'Refresh the field to check whether it can be edited.');
      return;
    }
    const session = getCurrentSession();
    const userId = session?.employeeId || session?.id || '';
    const matchedBf = fieldToEdit
      ? blockFarms.find(farm => farm.id === fieldToEdit.blockFarmId)
      : blockFarms.find(farm => farm.managerUserId === userId);
    const defaultFarm = matchedBf?.name || '';

    if (fieldToEdit) {
      setManagerAssignForm({
        userId: fieldToEdit.memberUserId || '',
        fieldId: fieldToEdit.id,
        blockFarm: defaultFarm || fieldToEdit.blockFarmId || '',
        blockFarmId: fieldToEdit.blockFarmId || matchedBf?.id || '',
        ha: fieldToEdit.ha == null ? '' : String(fieldToEdit.ha),
        isEditing: true
      });
    } else {
      setManagerAssignForm({
        userId: '',
        fieldId: '',
        blockFarm: defaultFarm,
        blockFarmId: matchedBf?.id || '',
        ha: '1.5',
        isEditing: false
      });
    }
    setShowOwnerDropdown(false);
    setShowManagerAssignModal(true);
  };

  const [showStageEditor, setShowStageEditor] = useState(false);
  const [editingStages, setEditingStages] = useState([]);
  const [newStageLabel, setNewStageLabel] = useState('');
  const [newStageColor, setNewStageColor] = useState(STAGE_COLORS[0]);

  // Log Edit Security Authorization & Audit Trail States
  const [showEditAuthModal, setShowEditAuthModal] = useState(false);
  const [pendingEditLog, setPendingEditLog] = useState(null);
  const [editAuthReason, setEditAuthReason] = useState('');
  const [editAuthError, setEditAuthError] = useState('');
  const [logEditAuth, setLogEditAuth] = useState({ reason: '' });
  const [showLogAuditModal, setShowLogAuditModal] = useState(false);
  const [activeLogForAudit, setActiveLogForAudit] = useState(null);

  // Helper: check if an operation log falls within the target month (e.g. 'May 2026')
  const isLogFromMonth = (log, targetMonthStr) => {
    if (!targetMonthStr) return true;
    const dateStr = String(log?.performedOn || log?.isoDate || log?.date || log?.createdAt || log?.recordedAt || log?.timestamp || log?.period || '').trim();
    if (!dateStr) return true;
    const targetPeriod = toReportPeriod(targetMonthStr);
    if (!targetPeriod) return false;
    const storedPeriod = toReportPeriod(dateStr);
    if (storedPeriod) return storedPeriod === targetPeriod;

    // Compatibility for legacy human-readable operation dates. Canonical
    // operation records use ISO dates and are handled above without runtime-
    // dependent natural-language date parsing.
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      const logPeriod = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      return logPeriod === targetPeriod;
    }
    return false;
  };

  // Detect fields with durable mutations that have not received a server acknowledgement.
  const getFieldsPendingSync = (targetFarm) => {
    const farmId = blockFarms.find(farm => farm.id === targetFarm || farm.name === targetFarm)?.id;
    const farmFields = fields.filter(field => field.blockFarmId === farmId);
    return farmFields.filter(field => !fieldSyncState(field).isSynced);
  };

  const openAuditQrTransfer = async (audit) => {
    if (!audit) return;
    const session = getCurrentSession();
    const reportId = audit.reportId || audit.id;
    let selectedAudit = audit;
    if (canonicalRole(session?.role || session?.roleKey) === 'FARM_MANAGER'
      && canonicalAuditStatus(audit.status) === AUDIT_STATUS.COMPILED
      && String(audit.deliveryMethod || '').toLowerCase() !== 'qr') {
      try {
        const outcome = await commitExplicitMutation('audit_delivery_selection', {
          id: reportId,
          deliveryMethod: 'QR'
        }, { baseVersion: audit.updatedAt || 'UNVERSIONED' });
        selectedAudit = outcome.response?.data || {
          ...audit,
          deliveryMethod: 'qr',
          deliveryStatus: 'ready',
          deliverySelectedAt: new Date().toISOString()
        };
        const reportIndex = auditReports.findIndex(item => (item.reportId || item.id) === reportId);
        if (reportIndex >= 0) auditReports[reportIndex] = { ...auditReports[reportIndex], ...selectedAudit };
        await saveItem(STORAGE_KEYS.AUDIT_REPORTS, auditReports);
        notifyDataUpdate();
      } catch (error) {
        Alert.alert('QR Transfer Not Selected', error.message || 'The report delivery choice could not be saved.');
        return;
      }
    }
    const hash = selectedAudit.qrSignature || selectedAudit.qrHash;
    if (!hash || !reportId || !selectedAudit.blockFarmId) {
      Alert.alert('Report Unavailable', 'This audit report is missing its canonical ID, block farm ID, or QR hash.');
      return;
    }
    try {
      const report = validateCanonicalAuditReport(selectedAudit);
      const qrPayload = createAuditQrPayload(report);
      setActiveQRData({
        report,
        reportId,
        month: selectedAudit.month || displayPeriod(report.periodKey),
        blockFarm: report.blockFarmName || blockFarmDisplayName(report.blockFarmId, blockFarms, 'Block farm not provided'),
        managerName: report.compiledByName || selectedAudit.compiledByName
          || (report.compiledByUserId === (session?.employeeId || session?.id) ? session?.name || session?.displayName : '')
          || report.compiledByUserId || 'Farm Manager',
        cropYearCycle: report.cropYearCycle || report.cropYearCycles?.join(', ') || selectedAudit.cropYearCycle || 'Not specified',
        totalCost: report.totalCost,
        totalHectares: report.hectaresAudited,
        totalFields: report.fieldCount,
        totalLogs: report.operationCount,
        hash,
        qrPayload
      });
      if (showHistoryModal) {
        setQrReturnTarget(ledgerReturnTarget());
        setShowHistoryModal(false);
      }
      setShowQR(true);
    } catch (error) {
      Alert.alert('QR Transfer Unavailable', error.message || 'This saved report is incomplete and cannot be transferred.');
    }
  };

  const closeAuditQr = () => {
    if (qrSaveInFlightRef.current) return;
    setShowQR(false);
    setActiveQRData(null);
    if (qrReturnTarget) {
      restoreLedgerTarget(qrReturnTarget);
      setQrReturnTarget(null);
    }
  };

  const saveCurrentQrImage = async () => {
    if (qrSaveInFlightRef.current || !activeQRData?.qrPayload) return;
    qrSaveInFlightRef.current = true;
    setIsSavingQrImage(true);
    try {
      const safeReportId = String(activeQRData.reportId || 'audit').replace(/[^A-Za-z0-9_-]/g, '-');
      await exportQrImageFile(qrSvgRef.current, `${safeReportId}-QR.png`);
    } catch (error) {
      Alert.alert('Unable to Save QR', error.message || 'The QR image could not be saved.');
    } finally {
      qrSaveInFlightRef.current = false;
      setIsSavingQrImage(false);
    }
  };

  // Preview QR code specifically for an existing or historical audit report
  const handleViewHistoricalAuditQR = (audit) => openAuditQrTransfer(audit);

  const handleExportAuditPdf = async audit => {
    const reportId = audit?.reportId || audit?.id || audit?.periodKey || audit?.period || audit?.month || 'report';
    if (exportingAuditId) return;
    setExportingAuditId(reportId);
    try {
      await exportAuditReportPdf(audit, {
        blockFarms,
        currentUser: session
      });
    } catch (error) {
      Alert.alert('PDF Export Failed', error.message || 'The audit report could not be generated.');
    } finally {
      setExportingAuditId(null);
    }
  };

  // Dynamic calculations & compilation for month-level Hybrid Cloud-Anchored QR package
  const contactIncompleteMember = async contactNumber => {
    const dialNumber = String(contactNumber || '').replace(/[^+\d]/g, '');
    if (!dialNumber) {
      Alert.alert('Contact Unavailable', 'This member does not have a registered contact number.');
      return;
    }
    const url = `tel:${dialNumber}`;
    try {
      if (!await Linking.canOpenURL(url)) throw new Error('Calling is unavailable on this device.');
      await Linking.openURL(url);
    } catch (error) {
      Alert.alert('Unable to Call', error.message || 'The phone app could not be opened.');
    }
  };

  const handleGenerateAudit = async () => {
    const session = getCurrentSession();
    const actorId = session?.employeeId || session?.id || '';
    const assignedFarm = blockFarms.find(farm => farm.managerUserId === actorId);
    const periodKey = toReportPeriod(compileMonth);
    const relevantSync = getRelevantAuditSyncState(assignedFarm?.id, periodKey);

    // 1. Check for field changes still waiting for server acknowledgement.
    if (!relevantSync.isSynced) {
      Alert.alert(
        'Sync Required',
        `${relevantSync.pendingCount} operation or field change(s) for this Block Farm and reporting period have not been synchronized. Sync them before compiling the official audit.`,
        [
          { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
          {
            text: 'Sync Records',
            onPress: () => {
              if (navigation && navigation.navigate) {
                performMobileSync('AUDIT_PRECHECK').then(result => {
                  if (result.success) handleGenerateAudit();
                  else navigation.navigate('SyncMonitor');
                });
              }
            }
          }
        ]
      );
      return;
    }

    if (!assignedFarm?.id || !periodKey) {
      Alert.alert('Cannot Check Audit', 'The assigned Block Farm or reporting period is unavailable.');
      return;
    }
    if (!getNetworkStatus()) {
      Alert.alert(
        'Connection Required',
        'Connect to the internet before compiling so HUGPONG can verify the available monthly operation records.'
      );
      return;
    }

    setIsCheckingAuditReadiness(true);
    try {
      const response = await fetchAuditReadiness(assignedFarm.id, periodKey);
      if (!response?.success || !Array.isArray(response.data?.memberFollowUps)) {
        throw new Error('The member review is unavailable. Refresh the application and try again.');
      }
      const incomplete = Array.isArray(response?.data?.incompleteFields)
        ? response.data.incompleteFields
        : [];
      setIncompleteAuditFields(incomplete);
      setAuditCoverageContext({ blockFarmId: assignedFarm.id, periodKey });
      setAuditMemberReview(response.data);
    } catch (error) {
      Alert.alert('Readiness Check Failed', error.message || 'HUGPONG could not verify the available monthly operation records.');
    } finally {
      setIsCheckingAuditReadiness(false);
    }
  };

  const continueAuditMemberReview = async () => {
    if (!auditMemberReview?.canCompile || isCompilingAudit) return;
    const currentSession = getCurrentSession();
    const actorId = currentSession?.employeeId || currentSession?.id || '';
    const farm = blockFarms.find(item => item.managerUserId === actorId);
    if (farm?.id !== auditMemberReview.blockFarmId || toReportPeriod(compileMonth) !== auditMemberReview.periodKey) {
      setAuditMemberReview(null);
      Alert.alert('Review Changed', 'The farm or month changed. Review the current members before compiling.');
      return;
    }
    if (!getNetworkStatus()) {
      Alert.alert('Connection Required', 'Reconnect before compiling the official report.');
      return;
    }
    if (!getRelevantAuditSyncState(farm.id, auditMemberReview.periodKey).isSynced) {
      Alert.alert('Sync Required', 'Synchronize the newly pending changes, then review members again.');
      setAuditMemberReview(null);
      return;
    }
    setAuditMemberReview(null);
    try {
      await compileAndShow();
    } catch (error) {
      Alert.alert('Audit Report Not Compiled', error.message || 'The report could not be compiled.');
    }
  };

  const handleViewExistingAudit = () => {
    const session = getCurrentSession();
    const userId = session?.employeeId || session?.id || '';
    const farm = blockFarms.find(item => item.managerUserId === userId);
    const targetFarm = farm?.name || 'Unassigned Block Farm';
    const farmFields = fields.filter(field => field.blockFarmId === farm?.id);
    const farmTotalHa = farmFields.reduce((sum, f) => sum + (Number(f.ha) || 0), 0) || 0;
    const existing = auditReportsForFarmPeriod(auditReports, farm?.id, toReportPeriod(compileMonth))[0];
    if (existing) {
      openAuditQrTransfer({ ...existing, totalHectares: existing.totalHectares || farmTotalHa, blockFarm: existing.blockFarm || targetFarm });
    } else {
      handleGenerateAudit();
    }
  };

  const compileAndShowUnlocked = async () => {
    const session = getCurrentSession();
    const compilerUserId = session?.employeeId || session?.id || '';
    if (canonicalRole(session?.role) !== 'FARM_MANAGER') {
      safeAlert('Cannot Compile Audit', 'Only an assigned Farm Manager may compile an audit report.');
      return;
    }
    const assignedFarm = blockFarms.find(farm => farm.managerUserId === compilerUserId);
    const targetFarmId = assignedFarm?.id || '';
    const targetFarm = assignedFarm?.name || '';
    if (!targetFarmId) {
      safeAlert('Cannot Compile Audit', 'No block farm is assigned to this Farm Manager.');
      return;
    }
    const periodKey = toReportPeriod(compileMonth);
    if (!periodKey) {
      safeAlert('Cannot Compile Audit', 'Select a valid audit month and year before compiling.');
      return;
    }
    const farmFields = [...fields, ...archivedFields].filter(f => f.blockFarmId === targetFarmId);
    const farmFieldIds = new Set(farmFields.map(field => field.id));
    const totalHa = farmFields.reduce((sum, f) => sum + (Number(f.ha) || 0), 0) || 0;
    
    // Archived production-cycle records remain eligible until an audit report covers them.
    const auditEligibleLogs = operationLogs.filter(l => (l.blockFarmId === targetFarmId || (!l.blockFarmId && farmFieldIds.has(l.fieldId)))
      && ['ACTIVE', 'ARCHIVED'].includes(String(l.status || '').toUpperCase())
      && Boolean(l.cycleId));

    const farmLogs = auditEligibleLogs.filter(l => isLogFromMonth(l, compileMonth));

    // Existing reports for this month
    const orderedReports = auditReportsForFarmPeriod(auditReports, targetFarmId, periodKey);
    const latestReport = orderedReports[0] || null;
    const coveredIds = reportedOperationIds(orderedReports);
    let logsToCompile = farmLogs.filter(log => !coveredIds.has(String(log.id)));
    const latestStatus = latestReport ? canonicalAuditStatus(latestReport.status) : null;

    if (latestReport && [AUDIT_STATUS.COMPILED, AUDIT_STATUS.PENDING_SUBMISSION, AUDIT_STATUS.PENDING_REVIEW].includes(latestStatus)) {
        safeAlert(
          'Audit Already Compiled',
          latestStatus === AUDIT_STATUS.PENDING_REVIEW
            ? `${compileMonth} report ${latestReport.reportId || latestReport.id} is already awaiting SRA review.`
            : `${compileMonth} already has report ${latestReport.reportId || latestReport.id}. Submit that compiled report before creating another version.`
        );
        openAuditQrTransfer(latestReport);
        return;
    }

    if (latestReport && latestStatus === AUDIT_STATUS.CERTIFIED && logsToCompile.length === 0) {
      safeAlert('Audit Up to Date', `All eligible ${compileMonth} operation logs are already covered by certified audit reports.`);
      handleViewHistoricalAuditQR(latestReport);
      return;
    }

    if (logsToCompile.length === 0) {
      safeAlert('Cannot Compile Audit', `No new eligible operation logs were found for ${compileMonth}.`);
      return;
    }

    let totalCost = logsToCompile.reduce((sum, l) => sum + (Number(l.totalCost || l.cost) || 0), 0);
    let logsCount = logsToCompile.length;

    // IDs derive only from the validated canonical period key.
    const reportVersion = latestReport ? Number(latestReport.reportVersion || 1) + 1 : 1;
    const rootReportId = `AUD-${targetFarmId.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}-${periodKey}`;
    const reportId = `${rootReportId}-V${reportVersion}`;
    let hash = '';

    const nowIso = new Date().toISOString();

    // Build stage breakdown dynamically
    const stageGroups = {};
    logsToCompile.forEach(l => {
      const stName = l.stageName || `Stage ${l.stageNumber || 1}`;
      if (!stageGroups[stName]) stageGroups[stName] = { cost: 0, fields: new Set() };
      stageGroups[stName].cost += Number(l.totalCost || l.cost || 0);
      if (l.fieldId) stageGroups[stName].fields.add(l.fieldId);
    });
    const stageBreakdown = Object.keys(stageGroups).map(st => ({
      stage: st,
      cost: stageGroups[st].cost,
      pct: totalCost > 0 ? `${Math.round((stageGroups[st].cost / totalCost) * 100)}%` : '0%',
      fields: Array.from(stageGroups[st].fields).join(', ')
    }));

    // Serialize operations for audit package
    const serializedOps = [...logsToCompile].sort((left, right) => String(left.id).localeCompare(String(right.id))).map(l => operationSnapshot(l.id, l));
    const fieldSnapshots = buildAuditFieldSnapshots(serializedOps, farmFields);
    const cropYearCycles = auditCropYearCycles({}, serializedOps, fieldSnapshots);
    if (!cropYearCycles.length) {
      throw new Error('The selected operations are missing their Crop Year Cycle. Synchronize or correct the source records before compiling this audit.');
    }
    const hectaresAudited = Number(fieldSnapshots.reduce((sum, field) => sum + Number(field.areaHa || 0), 0).toFixed(4));
    const canonicalIntegrity = JSON.stringify({ reportId, blockFarmId: targetFarmId, period: periodKey, operationSnapshots: serializedOps });
    hash = `HUG-${(await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, canonicalIntegrity)).slice(0, 24).toUpperCase()}`;

    // Save / update compiled report in auditReports
    let cloudQueueStatus = 'offline_queued';
    let cloudQueuedAt = null;
    let wasReplayed = false;

    const targetReportId = reportId;
    let effectiveReportId = targetReportId;
    const compiledAt = new Date().toISOString();
    const newReport = {
      id: targetReportId,
      reportId: targetReportId,
      month: compileMonth,
      period: periodKey,
      blockFarm: targetFarm,
      blockFarmName: targetFarm,
      blockFarmId: targetFarmId,
      cropYearCycle: cropYearCycles.length === 1 ? cropYearCycles[0] : null,
      cropYearCycles,
      totalCost: totalCost,
      totalHectares: hectaresAudited,
      hectaresAudited,
      fieldsReported: fieldSnapshots.length,
      fieldCount: fieldSnapshots.length,
      logsCount: logsCount,
      totalLogs: logsCount,
      operationCount: logsCount,
      memberCount: new Set(fieldSnapshots.map(field => field.memberId).filter(Boolean)).size,
      rootReportId,
      reportVersion,
      status: AUDIT_STATUS.COMPILED,
      reviewStatus: 'not_submitted',
      certificationStatus: 'not_certified',
      compiledByUserId: compilerUserId,
      compiledByName: session?.name || session?.displayName || compilerUserId,
      compiledAt,
      createdAt: compiledAt,
      updatedAt: compiledAt,
      cloudQueueStatus: 'offline_queued',
      dateGenerated: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
      qrSignature: hash,
      qrHash: hash,
      integrityHash: hash,
      qrSchemaVersion: AUDIT_QR_SCHEMA_VERSION,
      deliveryMethod: null,
      deliveryStatus: 'ready',
      deliverySelectedAt: null,
      deliverySelectedByUserId: null,
      verifiedBy: null,
      stageBreakdown: stageBreakdown.length > 0 ? stageBreakdown : [],
      operationSnapshots: serializedOps,
      fieldSnapshots,
      sourceLogIds: serializedOps.map(operation => operation.operationLogId),
      operations: serializedOps,
      notes: `Compiled by ${session?.name || session?.displayName || compilerUserId}. Awaiting SRA District inspection.`
    };
    validateCanonicalAuditReport(newReport);

    try {
      const outcome = await commitExplicitMutation('audit_report', {
        id: targetReportId,
        blockFarmId: targetFarmId,
        periodKey,
        operationLogIds: logsToCompile.map(log => log.id)
      });
      const authoritativeReport = outcome.response?.data || null;
      Object.assign(newReport, authoritativeReport || {});
      wasReplayed = Boolean(outcome.response?.replayed);
      effectiveReportId = authoritativeReport?.id || authoritativeReport?.reportId || targetReportId;
      newReport.id = effectiveReportId;
      newReport.reportId = effectiveReportId;
      if (outcome.response?.data?.qrHash) hash = outcome.response.data.qrHash;
      if (Array.isArray(outcome.response?.data?.operationSnapshots)) {
        const authoritativeSnapshots = outcome.response.data.operationSnapshots;
        newReport.operationSnapshots = authoritativeSnapshots;
        newReport.operations = authoritativeSnapshots;
        newReport.logsCount = authoritativeSnapshots.length;
        newReport.totalLogs = authoritativeSnapshots.length;
        newReport.totalCost = authoritativeSnapshots.reduce((sum, item) => sum + Number(item.totalCost || 0), 0);
        logsCount = newReport.logsCount;
        totalCost = newReport.totalCost;
        newReport.qrSignature = hash;
      }
      if (!outcome.queued) {
        cloudQueueStatus = 'compiled';
        cloudQueuedAt = nowIso;
        newReport.cloudQueueStatus = 'compiled';
        newReport.cloudQueuedAt = nowIso;
      }
    } catch (e) {
      Alert.alert('Audit Report Not Compiled', e.message || 'The server rejected this report.');
      return;
    }

    const existingIdx = auditReports.findIndex(a => a.id === effectiveReportId || a.reportId === effectiveReportId);
    if (existingIdx >= 0) {
      auditReports[existingIdx] = { ...auditReports[existingIdx], ...newReport };
    } else {
      auditReports.unshift(newReport);
    }
    const reportSaved = await saveItem(STORAGE_KEYS.AUDIT_REPORTS, auditReports);
    if (!reportSaved) {
      safeAlert('Compilation Saved to Server', 'The canonical report was created, but this device could not update its local audit cache. Refresh after checking device storage.');
    }
    notifyDataUpdate();

    const deltaCount = logsCount;
    const countLabel = `${deltaCount} operation log${deltaCount !== 1 ? 's' : ''}`;
    const finalStatus = canonicalAuditStatus(newReport.status);

    if (cloudQueueStatus === 'compiled') {
      if (wasReplayed) {
        const replayTitle = finalStatus === AUDIT_STATUS.CERTIFIED
          ? 'Audit Already Up to Date'
          : finalStatus === AUDIT_STATUS.PENDING_REVIEW
            ? 'Already Submitted'
            : 'Audit Already Compiled';
        const replayMessage = finalStatus === AUDIT_STATUS.CERTIFIED
          ? `The server confirmed that all eligible ${compileMonth} logs are already covered by certificate ${effectiveReportId}.`
          : finalStatus === AUDIT_STATUS.PENDING_REVIEW
            ? `Report ${effectiveReportId} is already in the SRA Audit Inbox and awaiting review.`
            : `Report ${effectiveReportId} already contains these operation logs. No duplicate report was created.`;
        safeAlert(
          replayTitle,
          replayMessage,
          [{ text: finalStatus === AUDIT_STATUS.CERTIFIED ? 'View Certificate QR' : 'View Existing QR', onPress: () => openAuditQrTransfer(newReport) }]
        );
        return;
      }
      safeAlert(
        'Monthly Audit Compiled',
        `Successfully compiled ${countLabel} for ${compileMonth}.\n\nChoose how to deliver the complete report to SRA.`,
        [
          { text: 'Later', style: 'cancel' },
          { text: 'Generate QR Transfer', onPress: () => openAuditQrTransfer(newReport) },
          { text: 'Send Through Cloud', onPress: () => handleSubmitAuditReport(newReport) }
        ]
      );
    } else {
      safeAlert(
        'Compilation Pending Sync',
        `The complete audit package is saved on this device. Cloud submission will wait for reconnection, or you can transfer it by QR now.`,
        [
          { text: 'Later', style: 'cancel' },
          { text: 'Generate QR Transfer', onPress: () => openAuditQrTransfer(newReport) },
          { text: 'Send Through Cloud', onPress: () => handleSubmitAuditReport(newReport) }
        ]
      );
    }
  };

  const handleSubmitAuditReport = async report => {
    if (!report) return;
    const reportId = report.reportId || report.id;
    if (!reportId || submittingAuditId) return;
    const status = canonicalAuditStatus(report.status);
    if ([AUDIT_STATUS.PENDING_REVIEW, AUDIT_STATUS.CERTIFIED].includes(status)) {
      safeAlert('Already Submitted', status === AUDIT_STATUS.CERTIFIED ? 'This audit is already certified.' : 'This audit is already awaiting SRA review.');
      return;
    }
    setSubmittingAuditId(reportId);
    try {
      const outcome = await commitExplicitMutation('audit_submission', { id: reportId, submissionMethod: 'CLOUD' }, { baseVersion: report.updatedAt || 'UNVERSIONED' });
      const next = outcome.response?.data || {
        ...report,
        status: AUDIT_STATUS.PENDING_SUBMISSION,
        submissionMethod: 'CLOUD',
        updatedAt: new Date().toISOString()
      };
      const index = auditReports.findIndex(item => (item.reportId || item.id) === reportId);
      if (index >= 0) auditReports[index] = { ...auditReports[index], ...next };
      await saveItem(STORAGE_KEYS.AUDIT_REPORTS, auditReports);
      notifyDataUpdate();
      safeAlert(
        outcome.queued ? 'Submission Pending' : 'Submitted to SRA',
        outcome.queued
          ? 'No internet connection. Your compiled audit remains saved and its Cloud Submission will retry when connectivity returns.'
          : 'The audit is now in the SRA Audit Inbox and is awaiting review.',
        [{ text: 'OK' }]
      );
    } catch (error) {
      safeAlert('Submission Not Completed', `${error.message || 'Unable to submit the audit.'}\n\nThe compiled audit remains saved on this device.`);
    } finally {
      setSubmittingAuditId(null);
    }
  };

  const compileAndShow = async () => {
    if (auditCompilationLockRef.current) {
      safeAlert('Compilation in Progress', 'Please wait for the current monthly audit compilation to finish.');
      return;
    }
    auditCompilationLockRef.current = true;
    setIsCompilingAudit(true);
    try {
      await compileAndShowUnlocked();
    } finally {
      auditCompilationLockRef.current = false;
      setIsCompilingAudit(false);
    }
  };

  const handleScanOrSubmitCode = async (code, { source = 'camera' } = {}) => {
    if (!code) return;
    const rawStr = String(code).trim();
    if (!rawStr) return;
    try {
      if (source === 'manual') {
        const transferCode = rawStr.toUpperCase();
        if (!/^(AUD|RPT|HUG)-[A-Z0-9-]+$/.test(transferCode)) {
          throw new Error('Enter a valid AUD-, RPT-, or HUG- transfer code.');
        }
        if (!getNetworkStatus()) {
          await queueAuditReferenceForRetry(transferCode, { reportId: transferCode });
          setShowTransferCodeInput(false);
          Alert.alert('Audit Reference Saved', 'The report reference is saved on this device and will be retrieved automatically when the HUGPONG server is reachable.');
          return { continueScanning: false };
        }
        const verified = await verifyAuditQr(transferCode);
        if (!verified.data?.integrityVerified || !verified.data?.report) {
          throw new Error('No audit report was found for this transfer code.');
        }
        const canonical = validateCanonicalAuditReport(verified.data.report);
        if (!await verifyLocalAuditIntegrity(canonical)) throw new Error('The audit report integrity check failed.');
        setPendingScannedPayload(transferCode);
        setScannedAuditDuplicate(Boolean(verified.data.alreadyImported));
        const receivedReport = {
          ...canonical,
          id: canonical.reportId,
          integrityStatus: verified.data.alreadyImported ? 'VERIFIED' : 'DECODED'
        };
        setScannedAuditReport(receivedReport);
        setShowTransferCodeInput(false);
        setShowAuditReceiveOptions(false);
        setShowSRAInspectModal(true);
        return;
      }

      let report;
      let payload = rawStr;
      let duplicate = false;
      let serverVerified = false;
      try {
        const suppliedParts = rawStr.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
        if (suppliedParts.length > 1) {
          report = assembleAuditQrParts(suppliedParts);
          payload = createLegacyAuditQrPayload(report);
        } else {
          const part = decodeAuditQrPart(rawStr);
          if (!qrTransferPartsRef.current.has(part.transferId)) qrTransferPartsRef.current.set(part.transferId, new Map());
          const collected = qrTransferPartsRef.current.get(part.transferId);
          collected.set(part.partNumber, rawStr);
          if (collected.size < part.partCount) {
            return {
              continueScanning: true,
              message: `${collected.size} of ${part.partCount} QR parts captured. Keep scanning.`
            };
          }
          report = assembleAuditQrParts(Array.from(collected.values()));
          payload = createLegacyAuditQrPayload(report);
          qrTransferPartsRef.current.delete(part.transferId);
        }
      } catch {
        let decoded = null;
        try { decoded = decodeAuditQrPayload(rawStr); } catch { /* Resolve non-payload report codes through the server. */ }
        if (decoded && !decoded.referenceOnly && !decoded.legacyLookupOnly) {
          report = decoded;
        } else {
          if (decoded && !getNetworkStatus()) {
            await queueAuditReferenceForRetry(rawStr, decoded);
            setShowScanner(false);
            Alert.alert('Audit QR Saved', 'The report reference is saved on this device and will be retrieved automatically when the HUGPONG server is reachable.');
            return { continueScanning: false };
          }
          if (!getNetworkStatus()) throw new Error('The audit reference was not recognized and cannot be queued for online retrieval.');
          const verified = await verifyAuditQr(rawStr);
          if (!verified.data?.integrityVerified || !verified.data?.report) throw new Error('The server could not verify this audit report.');
          report = verified.data.report;
          duplicate = Boolean(verified.data.alreadyImported);
          serverVerified = true;
        }
      }

      if (!serverVerified) {
        if (!getNetworkStatus()) {
          const reference = createAuditQrPayload(report);
          await queueAuditReferenceForRetry(reference, { reportId: report.reportId || report.id, integrityHash: report.integrityHash });
          setShowScanner(false);
          Alert.alert('Audit QR Saved', 'The reference is saved for server verification when the connection returns.');
          return { continueScanning: false };
        }
        const verified = await verifyAuditQr(payload);
        if (!verified.data?.integrityVerified || !verified.data?.authoritativeFound || !verified.data?.report) throw new Error('The authoritative audit report could not be retrieved.');
        report = verified.data.report;
        duplicate = Boolean(verified.data.alreadyImported);
      }
      const canonical = validateCanonicalAuditReport(report);
      if (!await verifyLocalAuditIntegrity(canonical)) throw new Error('The audit QR integrity check failed.');
      setPendingScannedPayload(payload);
      setScannedAuditDuplicate(duplicate);
      const receivedReport = {
        ...canonical,
        id: canonical.reportId,
        integrityStatus: duplicate ? 'VERIFIED' : (getNetworkStatus() ? 'DECODED' : 'OFFLINE_DECODED')
      };
      setScannedAuditReport(receivedReport);
      await rememberLastScannedAudit(receivedReport);
      setShowScanner(false);
      setShowTransferCodeInput(false);
      setShowAuditReceiveOptions(false);
      setShowSRAInspectModal(true);
    } catch (error) {
      if (source !== 'manual') {
        const status = Number(error?.status || 0);
        const message = status === 404
          ? 'QR scanned, but its audit report is not available on the server yet. Ask the Farm Manager to sync the compiled report, then scan again.'
          : status === 422
            ? 'QR scanned, but the audit report failed integrity verification. Generate a new QR from the synchronized report.'
            : (!getNetworkStatus()
              ? 'QR scanned, but the report needs an internet connection for secure retrieval. Reconnect, then scan again.'
              : (error?.message || 'This QR code is not a valid HUGPONG audit report.'));
        return {
          continueScanning: true,
          message
        };
      }
      Alert.alert(
        'No Audit Report Found',
        error.status === 404
          ? 'No audit report was found for this transfer code.'
          : (error.message || 'No audit report was found for this transfer code.')
      );
    }
  };

  useEffect(() => {
    if (!deviceOnline || !queuedAuditReference?.payload || !sraStorageUserId || canonicalRole(session?.role) !== 'SRA_ADMIN' || queuedAuditResolutionRef.current) return;
    let active = true;
    queuedAuditResolutionRef.current = true;
    (async () => {
      try {
        const verified = await verifyAuditQr(queuedAuditReference.payload);
        if (!verified.data?.integrityVerified || !verified.data?.report) throw new Error('The server could not verify the saved audit reference.');
        const canonical = validateCanonicalAuditReport(verified.data.report);
        if (!await verifyLocalAuditIntegrity(canonical)) throw new Error('The saved audit reference failed integrity verification.');
        if (!active) return;
        const receivedReport = {
          ...canonical,
          id: canonical.reportId,
          integrityStatus: verified.data.alreadyImported ? 'VERIFIED' : 'DECODED'
        };
        setPendingScannedPayload(queuedAuditReference.payload);
        setScannedAuditDuplicate(Boolean(verified.data.alreadyImported));
        setScannedAuditReport(receivedReport);
        await rememberLastScannedAudit(receivedReport);
        await saveItem(pendingAuditReferenceStorageKey(sraStorageUserId), null);
        if (!active) return;
        setQueuedAuditReference(null);
        setShowSRAInspectModal(true);
        Alert.alert('Saved Audit Retrieved', 'The queued audit report is now available for review.');
      } catch (error) {
        if (active && [404, 422].includes(Number(error?.status))) {
          await saveItem(pendingAuditReferenceStorageKey(sraStorageUserId), null);
          setQueuedAuditReference(null);
          Alert.alert('Saved Audit Rejected', error.message || 'The saved audit reference is no longer valid.');
        }
      } finally {
        queuedAuditResolutionRef.current = false;
      }
    })();
    return () => { active = false; };
  }, [deviceOnline, queuedAuditReference?.payload, sraStorageUserId, session?.role]);

  useEffect(() => {
    if (showSRAInspectModal) auditInspectionCloseRequestedRef.current = false;
  }, [showSRAInspectModal]);

  useEffect(() => {
    const reportId = scannedAuditReport?.reportId || scannedAuditReport?.id;
    if (!showSRAInspectModal || !reportId) return undefined;
    let active = true;
    let generation = 0;
    const unsubscribe = subscribeToCloudChanges(event => {
      if (!getNetworkStatus() || (!event.reset && !event.resources?.includes('audit-reports'))) return;
      const requestGeneration = ++generation;
      void fetchAuditReport(reportId).then(response => {
        if (active && generation === requestGeneration && response.data) {
          setScannedAuditReport({ ...fromAuditReportDocument(reportId, response.data), integrityStatus: 'VERIFIED' });
        }
      }).catch(error => {
        if (!active || generation !== requestGeneration) return;
        if ([403, 404].includes(error.status)) setScannedAuditReport(null);
        setAuditInspectionError(error.message || 'The latest audit report could not be loaded.');
      });
    });
    return () => { active = false; unsubscribe(); };
  }, [showSRAInspectModal, scannedAuditReport?.reportId, scannedAuditReport?.id]);

  const closeAuditInspection = () => {
    if (auditInspectionCloseRequestedRef.current || isAuditActionPending || isCertifyingAudit) return;
    auditInspectionCloseRequestedRef.current = true;
    auditInspectionRequestRef.current += 1;
    setShowSRAInspectModal(false);
    setIsLoadingAuditInspection(false);
    setAuditInspectionError('');
  };

  const openPendingAuditInspection = async report => {
    const reportId = String(report?.reportId || report?.id || '').trim();
    if (!reportId) {
      Alert.alert('Report Unavailable', 'This audit report does not have a valid report ID.');
      return;
    }

    const requestId = auditInspectionRequestRef.current + 1;
    auditInspectionRequestRef.current = requestId;
    setPendingScannedPayload('');
    setScannedAuditDuplicate(false);
    setAuditReturnReason('');
    setAuditInspectionError('');
    setScannedAuditReport({ ...report, integrityStatus: 'VERIFIED' });
    setShowSRAInspectModal(true);

    if (!getNetworkStatus()) {
      if (!Array.isArray(report.operationSnapshots) || report.operationSnapshots.length === 0) {
        setAuditInspectionError('Reconnect to load the complete operation and field tables for this report.');
      }
      return;
    }

    setIsLoadingAuditInspection(true);
    try {
      const response = await fetchAuditReport(reportId);
      if (auditInspectionRequestRef.current !== requestId) return;
      if (!response?.data) throw new Error('The server returned an empty audit report.');
      const authoritativeReport = fromAuditReportDocument(reportId, response.data);
      setScannedAuditReport({ ...authoritativeReport, integrityStatus: 'VERIFIED' });
    } catch (error) {
      if (auditInspectionRequestRef.current === requestId) {
        setAuditInspectionError(error.message || 'The complete audit report could not be loaded.');
      }
    } finally {
      if (auditInspectionRequestRef.current === requestId) setIsLoadingAuditInspection(false);
    }
  };

  const handleManualTransferSubmit = async () => {
    const code = manualTransferCode.trim();
    if (!code || isResolvingTransferCode) return;
    setIsResolvingTransferCode(true);
    try {
      await handleScanOrSubmitCode(code, { source: 'manual' });
    } finally {
      setIsResolvingTransferCode(false);
    }
  };

  const handleImportScannedAudit = async () => {
    if (!pendingScannedPayload || !scannedAuditReport) return;
    if (!getNetworkStatus()) {
      Alert.alert('Connection Required', 'The full report can be reviewed offline, but importing it into the SRA Audit Inbox requires the authoritative server.');
      return;
    }
    setIsAuditActionPending(true);
    try {
      const verified = await verifyAuditQr(pendingScannedPayload);
      if (!verified.data?.integrityVerified) throw new Error('The server could not verify this audit report.');
      const result = verified.data.alreadyImported ? verified : await importAuditQr(pendingScannedPayload);
      const serverReport = result.data?.report;
      if (!serverReport) throw new Error('The authoritative audit report was not returned.');
      const report = { ...serverReport, integrityStatus: 'VERIFIED' };
      const reportId = report.reportId || report.id;
      const index = auditReports.findIndex(candidate => (candidate.reportId || candidate.id) === reportId);
      if (index >= 0) auditReports[index] = { ...auditReports[index], ...report };
      else auditReports.unshift(report);
      setScannedAuditReport(report);
      await refreshLastScannedAuditIfMatching(report);
      if (result.data.alreadyImported) {
        setScannedAuditDuplicate(true);
        Alert.alert('Audit Already Imported', 'This audit report has already been imported. You can open the existing record.');
      } else {
        setShowSRAInspectModal(false);
        setScannedAuditDuplicate(false);
        Alert.alert('Audit Imported', 'The report is now in the SRA Audit Inbox awaiting review. It has not been certified.');
      }
    } catch (error) {
      Alert.alert('Import Failed', error.message || 'The complete audit report could not be imported.');
    } finally {
      setIsAuditActionPending(false);
    }
  };

  const handleCertifyReport = async (report) => {
    if (!report || isCertifyingAudit || isAuditActionPending) return;
    const session = getCurrentSession();
    const auditorName = session?.name || 'SRA Admin';
    const certifiedAt = new Date().toISOString();
    const auditorUserId = session?.employeeId || session?.id || '';
    if (canonicalRole(session?.role) !== 'SRA_ADMIN' || canonicalAuditStatus(report.status) !== AUDIT_STATUS.PENDING_REVIEW) {
      Alert.alert('Certification Denied', 'Only an SRA Admin may certify an audit that is awaiting review.');
      return;
    }
    if (!getNetworkStatus()) {
      Alert.alert('Connection Required', 'SRA Admin actions require a live HUGPONG connection. Reconnect and sign in again.');
      return;
    }

    setIsCertifyingAudit(true);
    try {
      const outcome = await commitExplicitMutation('audit_certification', {
        id: report.reportId || report.id,
        certificationNotes: report.certificationNotes || ''
      }, { baseVersion: report.updatedAt || 'UNVERSIONED' });
      const certifiedReport = outcome.response?.data;
      if (!certifiedReport) throw new Error('The server did not confirm certification.');

      const existingIdx = auditReports.findIndex(a => a.id === report.id || a.reportId === report.reportId || a.qrSignature === report.qrSignature);
      if (existingIdx >= 0) {
        auditReports[existingIdx] = { ...auditReports[existingIdx], ...certifiedReport };
      }

      setScannedAuditReport(prev => ({
        ...prev,
        ...certifiedReport
      }));
      await refreshLastScannedAuditIfMatching(certifiedReport);
      await logSystemEvent(
        'audit',
        'Audit Report Certified',
        report.reportId || report.id,
        `Certified audit report ${report.reportId || report.id}.`,
        auditorName,
        'Completed'
      );

      Alert.alert(
        'SRA Seal Issued',
        `SRA certification recorded for ${certifiedReport.blockFarmName || blockFarmDisplayName(certifiedReport.blockFarmId || report.blockFarmId, blockFarms, 'the submitted block farm')} (${displayPeriod(certifiedReport.periodKey || certifiedReport.period || report.periodKey || report.period || report.month)}).\n\nCertified By: ${auditorName}\nThe certification is recorded on this audit report.`,
        [{ text: 'OK' }]
      );
    } catch (e) {
      Alert.alert('Certification Failed', e.message || 'The report could not be certified.');
    } finally {
      setIsCertifyingAudit(false);
    }
  };
  const [cycleTasksByField, setCycleTasksByField] = useState(() => {
    const initial = {};
    fields.forEach(f => {
      initial[f.id] = getFieldStages(f.id);
    });
    return initial;
  });
  // ── Canonical Start New Crop Year Cycle ─────────────────────────────
  const handleStartNewCycle = async (fieldId, customCycleType = null) => {
    if (isStartingCycle) return;
    if (activeRole === 'Farm Manager' && operationCapabilities.requiresTakeover) {
      Alert.alert(
        'Manager Takeover Required',
        'Crop Year Cycle renewal / restart must be initiated by the Farm Member (Plot Owner) or authorized through Manager Takeover.'
      );
      return;
    }

    const cleanFieldId = (fieldId || '').trim().toUpperCase();
    const targetField = accessibleFields.find(f => (f.id || '').trim().toUpperCase() === cleanFieldId);
    if (!targetField) {
      Alert.alert('Field Not Found', 'The selected field is not available in your assigned scope.');
      return;
    }

    const finalCycleType = customCycleType || targetField.cycleType || 'Plant Cane (New Plant)';

    const baseStages = (CROP_CYCLE_STAGES_BY_TYPE[finalCycleType] || CROP_CYCLE_STAGES_BY_TYPE['Plant Cane (New Plant)']).map((t, idx) => ({
      ...t,
      stageNumber: t.stageNumber || (idx + 1),
      done: false,
      active: idx === 0
    }));
    const stage1Name = baseStages[0].name || baseStages[0].label || 'Pre-Planting & Land Preparation';

    // Rollover is intentionally online-only; the server transaction owns the cycle boundary.
    setIsStartingCycle(true);
    let rolloverResult;
    try {
      rolloverResult = await requestFieldCropCycleRollover(fieldId, {
        cycleType: finalCycleType,
        stage: stage1Name,
        customStages: baseStages.map(s => ({ ...s, done: false, active: s.stageNumber === 1 }))
      });
    } catch (error) {
      safeAlert('Crop Year Cycle Not Renewed', error.message || 'The server could not start the new Crop Year Cycle.');
      return;
    } finally {
      setIsStartingCycle(false);
    }
    if (!rolloverResult.success) {
      safeAlert('Crop Year Cycle Not Renewed', rolloverResult.message || 'The server rejected this Crop Year Cycle renewal. Refresh and try again.');
      return;
    }

    setShowCycleModal(false);
    Alert.alert(
      'New Cycle Request Sent',
      `The Farm Manager must compile all submitted operations and approve this request before the next Crop Year Cycle starts. Operations for ${fieldId} are locked while the request is pending.`
    );
  };

  const handleApproveCycleRequest = async fieldId => {
    if (isStartingCycle) return;
    setIsStartingCycle(true);
    try {
      const result = await approveFieldCropCycleRollover(fieldId);
      if (!result.success) {
        Alert.alert('Cannot Approve New Cycle', result.message || 'Compile all outstanding operations before approving this request.');
        return;
      }
      Alert.alert('New Crop Year Cycle Started', `The previous cycle for ${fieldId} was closed and the next annual cycle is now active.`);
    } finally {
      setIsStartingCycle(false);
    }
  };

  const handleApproveSelectedCycleRequests = async pendingItems => {
    if (isStartingCycle) return;
    const selected = pendingItems.filter(item => selectedCycleClosureIds.has(item.cycle.id));
    if (!selected.length) return;
    setIsStartingCycle(true);
    const approved = [];
    const failed = [];
    try {
      for (const item of selected) {
        const result = await approveFieldCropCycleRollover(item.field.id, { sync: false });
        if (result.success) approved.push(item);
        else failed.push({ fieldId: item.field.id, message: result.message || 'Outstanding operations still need compilation.' });
      }
      await performMobileSync('CYCLE_BATCH_APPROVED');
      setSelectedCycleClosureIds(current => {
        const next = new Set(current);
        approved.forEach(item => next.delete(item.cycle.id));
        return next;
      });
      const lines = [];
      if (approved.length) lines.push(`Approved: ${approved.map(item => item.field.id).join(', ')}`);
      if (failed.length) lines.push(`Still needs review:\n${failed.map(item => `${item.fieldId}: ${item.message}`).join('\n')}`);
      Alert.alert(failed.length ? 'Selection Partially Approved' : 'Selected Fields Approved', lines.join('\n\n'));
    } catch (error) {
      Alert.alert('Unable to Finish Selection', error.message || 'The selected cycle requests could not all be processed. Refresh to see the latest server results.');
    } finally {
      setIsStartingCycle(false);
    }
  };

  const handleRejectCycleRequest = fieldId => {
    Alert.alert(
      'Reject New Cycle Request',
      'Reject this request so the Farm Member can correct or add required operation records?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reject Request',
          style: 'destructive',
          onPress: async () => {
            const result = await rejectFieldCropCycleRollover(fieldId, 'Operation records require review before this Crop Year Cycle can be closed.');
            Alert.alert(result.success ? 'Request Rejected' : 'Unable to Reject', result.success
              ? 'The Farm Member can update the cycle and submit a new closure request.'
              : result.message);
          }
        }
      ]
    );
  };

  const blockFutureStageEntry = targetTask => {
    const activeCycle = cropCycles.find(cycle => cycle.id === safeField.currentCycleId);
    if (activeCycle?.closureRequest?.status === 'PENDING') {
      Alert.alert(
        'Cycle Closure Pending',
        'Operation entry is locked while the Farm Manager compiles the submitted records and reviews the new-cycle request.'
      );
      return true;
    }
    const currentStageNumber = Number(activeCycle?.currentStageNumber ?? safeField.stageNumber) || 1;
    const targetStageNumber = Number(targetTask?.stageNumber) || 1;
    if (targetStageNumber <= currentStageNumber) return false;

    const requiredStages = targetStageNumber === currentStageNumber + 1
      ? `Stage ${currentStageNumber}`
      : `Stages ${currentStageNumber} through ${targetStageNumber - 1}`;
    const targetStageName = String(targetTask?.name || targetTask?.label || `Stage ${targetStageNumber}`)
      .replace(/^Stage\s+\d+\s*:\s*/i, '');
    Alert.alert(
      'Complete Earlier Stages First',
      `This field is currently in Stage ${currentStageNumber}. Complete ${requiredStages} before recording work for Stage ${targetStageNumber}: "${targetStageName}".\n\nYou can review upcoming operations now, but data entry unlocks only when that stage becomes active.`
    );
    return true;
  };

  const openOperationLog = (targetTask, sraOpId, requestedChildId = null, options = {}) => {
    if (blockFutureStageEntry(targetTask)) return;
    if (checkTakeOverRequired('record stage work or log operations')) return;
    const stageNum = targetTask?.stageNumber || 1;
    const customOps = getFieldCustomOperations(safeField.id, stageNum);
    const selectedOp = customOps.find(o => o.id === sraOpId) || getOperationDefinition(sraOpId) || SRA_OPERATIONS_CATALOGUE.find(o => o.name === targetTask?.name) || SRA_OPERATIONS_CATALOGUE[1];
    const legacyChild = selectedOp.parentOperationDefinitionId ? selectedOp : null;
    const targetOp = legacyChild ? (getOperationDefinition(legacyChild.parentOperationDefinitionId) || selectedOp) : selectedOp;
    const selectedChild = legacyChild
      || targetOp.childOperations?.find(child => child.id === requestedChildId)
      || (targetOp.subItems || []).filter(item => item.id === requestedChildId).map(item => ({
        id: item.id,
        name: item.description,
        perHa: item.qty,
        unit: item.unit,
        rate: item.unitCost
      }))[0]
      || targetOp.childOperations?.[0]
      || null;
    const selectedChildId = selectedChild
      ? (selectedChild.isCustom || String(selectedChild.id || '').startsWith('CUSTOM-') ? 'CUSTOM' : selectedChild.id)
      : null;
    const storedFieldHa = Number(safeField.ha);
    const haVal = Number.isFinite(storedFieldHa) && storedFieldHa > 0 ? storedFieldHa : 0;
    setWorkerDraft({ days: '1', rate: '' });
    const isGrp = selectedChild ? false : (targetOp.isGroup ?? (targetOp.inputType === 'group' || (targetOp.subItems && targetOp.subItems.length > 1)));

    let initialSubItems = [];
    let totalCost = 0;
    let directQty = '';
    let directUnit = selectedChild?.unit || targetOp.unit || 'HA';
    let directRate = selectedChild?.rate || targetOp.rate || targetOp.costPerHa || 0;

    if (isGrp) {
      // Itemized mode starts empty. Users add only the actual materials or expenses used.
      initialSubItems = [];
      totalCost = 0;
    } else {
      const scaledDirectQty = haVal > 0 ? Number(((selectedChild?.perHa || targetOp.perHa || 1) * haVal).toFixed(1)) : '';
      directQty = String(scaledDirectQty);
      directRate = selectedChild?.rate || targetOp.rate || targetOp.costPerHa || 0;
      totalCost = Math.round(scaledDirectQty * directRate);
    }

    const plannedOperation = options.plannedOperation || null;
    setLogForm({
      id: null,
      fieldId: safeField.id,
      saveFieldId: true,
      stageNumber: stageNum,
      stageName: targetTask?.name || targetOp.stageName || `Stage ${stageNum}`,
      sraOperationId: targetOp.id || 'CUSTOM',
      childOperationDefinitionId: selectedChildId,
      childOperationName: selectedChild?.name || '',
      operationName: targetOp.name,
      activity: targetOp.name,
      category: targetOp.category || 'prep',
      isGroup: isGrp,
      inputType: isGrp ? 'group' : 'direct',
      cost: String(totalCost),
      directRate: String(directRate),
      period: formatDisplayDate(new Date()),
      hectares: haVal > 0 ? String(haVal) : '',
      people: '',
      workers: [],
      subItems: initialSubItems,
      inputQty: directQty,
      inputUnit: directUnit,
      inputName: !isGrp ? targetOp.name : '',
      variety: stageNum === 2 ? String(cropCycles.find(cycle => cycle.id === safeField.currentCycleId)?.variety || '') : '',
      taskId: targetTask?.id || `S${stageNum}`,
      plannedOperationId: plannedOperation?.id || null,
      plannedDate: plannedOperation?.plannedDate || null,
      estimatedCost: plannedOperation?.estimatedCost || null,
      isSupplemental: options.isSupplemental === true,
      isSubmit: true
    });
    setShowOpPicker(false);
    setShowLog(true);
  };

  const handleReturnAuditReport = async report => {
    if (!report || !auditReturnReason.trim()) {
      Alert.alert('Return Reason Required', 'Explain what the Farm Manager must correct.');
      return;
    }
    if (!getNetworkStatus()) {
      Alert.alert('Connection Required', 'Returning an audit changes the authoritative workflow and requires a live server connection.');
      return;
    }
    setIsAuditActionPending(true);
    try {
      const outcome = await commitExplicitMutation('audit_return', {
        id: report.reportId || report.id,
        returnReason: auditReturnReason.trim()
      }, { baseVersion: report.updatedAt || 'UNVERSIONED' });
      const returned = outcome.response?.data;
      if (!returned) throw new Error('The server did not confirm the returned audit.');
      const index = auditReports.findIndex(item => (item.reportId || item.id) === (report.reportId || report.id));
      if (index >= 0) auditReports[index] = { ...auditReports[index], ...returned };
      setScannedAuditReport(returned);
      await refreshLastScannedAuditIfMatching(returned);
      setAuditReturnReason('');
      notifyDataUpdate();
      Alert.alert('Audit Returned', 'The Farm Manager can see the correction reason and compile a new version.');
    } catch (error) {
      Alert.alert('Return Failed', error.message || 'The audit could not be returned.');
    } finally {
      setIsAuditActionPending(false);
    }
  };

  const openCustomOperationLog = (targetTask, options = {}) => {
    if (blockFutureStageEntry(targetTask)) return;
    if (checkTakeOverRequired('record a custom operation')) return;
    const stageNum = targetTask?.stageNumber || 1;
    const plannedOperation = options.plannedOperation || null;
    setLogForm({
      id: null,
      fieldId: safeField.id,
      saveFieldId: true,
      stageNumber: stageNum,
      stageName: `Stage ${stageNum}: ${targetTask?.name || targetTask?.label || 'Custom Work'}`,
      sraOperationId: 'CUSTOM',
      operationName: plannedOperation?.operationName || '',
      activity: plannedOperation?.operationName || '',
      category: 'General Care',
      isGroup: false,
      inputType: 'direct',
      cost: '0',
      directRate: '0',
      period: formatDisplayDate(new Date()),
      hectares: Number(safeField.ha) > 0 ? String(safeField.ha) : '',
      people: '',
      workers: [],
      subItems: [],
      inputQty: Number(safeField.ha) > 0 ? String(safeField.ha) : '',
      inputUnit: 'HA',
      inputName: '',
      variety: stageNum === 2 ? String(cropCycles.find(cycle => cycle.id === safeField.currentCycleId)?.variety || '') : '',
      taskId: targetTask?.id || `S${stageNum}`,
      plannedOperationId: plannedOperation?.id || null,
      plannedDate: plannedOperation?.plannedDate || null,
      estimatedCost: plannedOperation?.estimatedCost || null,
      isSupplemental: options.isSupplemental === true,
      isSubmit: true
    });
    setShowOpPicker(false);
    setShowLog(true);
  };

  const consumedPlannedOperationRef = useRef('');
  useEffect(() => {
    const plannedOperation = route?.params?.plannedOperation;
    if (!plannedOperation?.id) {
      consumedPlannedOperationRef.current = '';
      return;
    }
    if (plannedOperation.fieldId && plannedOperation.fieldId !== safeField.id) return;
    if (consumedPlannedOperationRef.current === plannedOperation.id) return;

    const currentStageNumber = Number(safeField.stageNumber || safeField.cropCycle?.currentStageNumber || 1);
    const plannedStageNumber = Number(plannedOperation.stageNumber || currentStageNumber);
    consumedPlannedOperationRef.current = plannedOperation.id;
    navigation.setParams({ plannedOperation: undefined });

    if (plannedStageNumber !== currentStageNumber) {
      Alert.alert(
        t('planner_stage_changed_title', 'Plan Stage Is Not Active'),
        `${t('planner_stage_changed_plan')} ${plannedStageNumber}, ${t('planner_stage_changed_current')} ${currentStageNumber}. ${t('planner_stage_changed_guidance')}`
      );
      return;
    }

    const targetTask = getFieldStages(safeField.id).find(task => Number(task.stageNumber) === currentStageNumber)
      || { id: `S${currentStageNumber}`, stageNumber: currentStageNumber, name: `Stage ${currentStageNumber}` };
    if (plannedOperation.operationDefinitionId === 'CUSTOM') {
      openCustomOperationLog(targetTask, { plannedOperation });
      return;
    }
    openOperationLog(
      targetTask,
      plannedOperation.operationDefinitionId,
      plannedOperation.childOperationDefinitionId || null,
      { plannedOperation }
    );
  }, [route?.params?.plannedOperation, safeField.id, safeField.stageNumber, safeField.cropCycle?.currentStageNumber]);

  const toggleTaskStatus = (taskId, forceComplete = false) => {
    if (activeRole === 'SRA Admin') return;
    if (checkTakeOverRequired('record stage work or update stage progress')) return;

    const currentStageNum = Number(safeField.stageNumber) || 1;
    const rawTasks = getFieldStages(safeField.id);
    const fieldTasks = rawTasks;
    const taskIndex = rawTasks.findIndex(t => t.id === taskId || t.stageNumber === currentStageNum);
    const targetTask = rawTasks[taskIndex] || rawTasks[0];
    const completedStageNum = targetTask.stageNumber || (taskIndex + 1);

    const stageDrafts = draftLogs.filter(d =>
      d.fieldId === safeField.id &&
      (d.stageNumber === completedStageNum || d.taskId === targetTask.id)
    );

    const discardCompletedStageDrafts = async () => {
      if ((forceComplete || targetTask.active) && stageDrafts.length > 0) {
        const remainingDrafts = draftLogsStore.filter(d =>
          !(d.fieldId === safeField.id && (d.stageNumber === completedStageNum || d.taskId === targetTask.id))
        );
        draftLogsStore.length = 0;
        draftLogsStore.push(...remainingDrafts);
        setDraftLogs([...remainingDrafts]);
        await saveDraftLogs();
        notifyDataUpdate();
      }
    };

    const applyToggle = async () => {
      if (stageActionId) return;
      setStageActionId(String(taskId));
      try {
        if (forceComplete) {
        if (completedStageNum >= 6) {
          // Stage 6 completion -> Crop cycle finished!
          const nextStageLabel = 'Harvesting & Milling (Completed)';
          const updated = rawTasks.map(t => ({ ...t, done: true, active: false }));
          const mf = fields.find(f => f.id === safeField.id);
          const stageResult = await updateFieldStageAndCycle(safeField.id, {
            stage: nextStageLabel,
            stageNumber: 6,
            isCompleted: true,
            customStages: updated,
            cycleType: mf?.cycleType || 'Plant Cane (New Plant)',
            lastUpdated: new Date().toISOString()
          }, takeoverGrant);
          if (!stageResult.success) {
            Alert.alert('Stage Update Failed', stageResult.message || 'The stage could not be completed.');
            return;
          }
          await discardCompletedStageDrafts();
          setCycleTasksByField(p => ({ ...p, [safeField.id]: updated }));
          setSelectedField(prevF => ({ ...prevF, stage: nextStageLabel, stageNumber: 6, isCompleted: true, customStages: updated }));
          if (mf) {
            mf.stage = nextStageLabel;
            mf.stageNumber = 6;
            mf.isCompleted = true;
            mf.customStages = updated;
            if (isTakeOver) {
              mf.synced = true;
              mf.lastSync = 'Just now (Manager Takeover)';
            }
          }

          const session = getCurrentSession();
          const actorName = session?.name ? `${session.name} (${session.role || 'Farm Member'})` : 'Farm Member';
          logSystemEvent(
            'operation',
            'Crop Year Cycle Completed',
            safeField.id,
            `All 6 stages completed for field ${safeField.id} (${safeField.member || 'Farm Member'}).`,
            actorName,
            'Completed'
          );

          setTimeout(() => {
            if (stageResult.queuedOffline) {
              Alert.alert(
                'Stage Completion Saved Offline',
                'Stage 6 is marked complete on this device and queued for server validation. Starting a new Crop Year Cycle remains unavailable until this change synchronizes.'
              );
              return;
            }
            if (activeRole === 'Farm Manager') {
              Alert.alert(
                'Crop Year Cycle Completed!',
                'All 6 stages for this field Crop Year Cycle are complete. Renewal / restart must be initiated by the Farm Member (Field Owner).'
              );
            } else {
              Alert.alert(
                'Crop Year Cycle Completed!',
                'All 6 stages for this field cycle are complete. Would you like to start a new Crop Year Cycle?',
                [
                  { text: 'Not Now', style: 'cancel' },
                  {
                    text: 'Start New Cycle',
                    style: 'default',
                    onPress: () => handleStartNewCycle(safeField.id)
                  }
                ]
              );
            }
          }, 500);
        } else {
          // Advance strictly to the next sequential stage (e.g. Stage 1 -> Stage 2)
          const nextStageNum = completedStageNum + 1;
          const stageTemplates = CROP_CYCLE_STAGES_BY_TYPE[safeField.cycleType || 'Plant Cane (New Plant)'] || CROP_CYCLE_STAGES_BY_TYPE['Plant Cane (New Plant)'];
          const nextStageObj = stageTemplates[nextStageNum - 1] || { name: `Stage ${nextStageNum}` };
          const nextStageLabel = nextStageObj.name;

          const updated = stageTemplates.map((t, idx) => {
            const sN = t.stageNumber || (idx + 1);
            if (sN < nextStageNum) return { ...t, done: true, active: false };
            if (sN === nextStageNum) return { ...t, done: false, active: true };
            return { ...t, done: false, active: false };
          });

          const mf = fields.find(f => f.id === safeField.id);
          const stageResult = await updateFieldStageAndCycle(safeField.id, {
            stage: nextStageLabel,
            stageNumber: nextStageNum,
            customStages: updated,
            cycleType: mf?.cycleType || 'Plant Cane (New Plant)',
            lastUpdated: new Date().toISOString()
          }, takeoverGrant);
          if (!stageResult.success) {
            Alert.alert('Stage Update Failed', stageResult.message || 'The stage could not be advanced.');
            return;
          }
          await discardCompletedStageDrafts();
          setCycleTasksByField(p => ({ ...p, [safeField.id]: updated }));
          setSelectedField(prevF => ({ ...prevF, stage: nextStageLabel, stageNumber: nextStageNum }));
          if (mf) {
            mf.stage = nextStageLabel;
            mf.stageNumber = nextStageNum;
            if (isTakeOver) {
              mf.synced = true;
              mf.lastSync = 'Just now (Manager Takeover)';
            }
          }

          const session = getCurrentSession();
          const actorName = session?.name ? `${session.name} (${session.role || 'Farm Member'})` : 'Farm Member';
          logSystemEvent(
            'operation',
            isTakeOver ? 'Stage Advanced via Manager Takeover' : 'Field Stage Advance',
            safeField.id,
            `Advanced plot ${safeField.id} from Stage ${completedStageNum} to Stage ${nextStageNum}: "${nextStageLabel}".`,
            actorName,
            'Completed'
          );
          if (stageResult.queuedOffline) {
            Alert.alert(
              'Stage Saved Offline',
              `Stage ${completedStageNum} is marked complete on this device. Stage ${nextStageNum} is now available for offline operation entries, and the stage change will be validated by the server when connectivity returns.`
            );
          }
        }
        } else {
        // Non-forced toggle (activating or reverting a stage)
        const targetNum = targetTask.stageNumber || (taskIndex + 1);
        const stageTemplates = CROP_CYCLE_STAGES_BY_TYPE[safeField.cycleType || 'Plant Cane (New Plant)'] || CROP_CYCLE_STAGES_BY_TYPE['Plant Cane (New Plant)'];
        const targetObj = stageTemplates[targetNum - 1] || { name: `Stage ${targetNum}` };
        const targetLabel = targetObj.name;

        const updated = stageTemplates.map((t, idx) => {
          const sN = t.stageNumber || (idx + 1);
          if (sN < targetNum) return { ...t, done: true, active: false };
          if (sN === targetNum) return { ...t, done: false, active: true };
          return { ...t, done: false, active: false };
        });

        const mf = fields.find(f => f.id === safeField.id);
        const stageResult = await updateFieldStageAndCycle(safeField.id, {
          stage: targetLabel,
          stageNumber: targetNum,
          customStages: updated,
          cycleType: mf?.cycleType || 'Plant Cane (New Plant)',
          lastUpdated: new Date().toISOString()
        }, takeoverGrant);
        if (!stageResult.success) {
          Alert.alert('Stage Update Failed', stageResult.message || 'The stage could not be updated.');
          return;
        }
        await discardCompletedStageDrafts();
        setCycleTasksByField(p => ({ ...p, [safeField.id]: updated }));
        setSelectedField(prevF => ({ ...prevF, stage: targetLabel, stageNumber: targetNum }));
        if (mf) {
          mf.stage = targetLabel;
          mf.stageNumber = targetNum;
          if (isTakeOver) {
            mf.synced = true;
            mf.lastSync = 'Just now (Manager Takeover)';
          }
        }
        }
      } catch (error) {
        Alert.alert('Stage Update Failed', error.message || 'The stage update could not be completed.');
      } finally {
        setStageActionId(null);
      }
    };

    const isProgressing = !targetTask.done;
    
    if (isProgressing && taskIndex > 0) {
      const hasPendingPrior = fieldTasks.slice(0, taskIndex).some(t => !t.done);
      if (hasPendingPrior) {
        if (activeRole === 'Farm Member') {
          Alert.alert('Action Denied', 'You cannot skip ahead. Please submit logs and mark the previous stages as complete first.');
          return;
        }
        const priorTask = fieldTasks[taskIndex - 1];
        const hasPriorLogs = logs.some(l => l.fieldId === safeField.id && (l.taskId === priorTask?.id || l.stageNumber === priorTask?.stageNumber) && l.status === 'ACTIVE');
        const priorMsg = hasPriorLogs 
          ? 'Previous stages are not yet marked done. Are you sure you want to jump ahead?' 
          : `Notice: Stage ${priorTask?.stageNumber || taskIndex} has no operations recorded yet. Are you sure you want to skip ahead without logging previous work?`;
        Alert.alert(
          'Skip Stage Warning',
          priorMsg,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Yes, Skip Ahead', onPress: applyToggle, style: 'destructive' }
          ]
        );
        return;
      }
    } 

    if (!targetTask.active && !targetTask.done && !forceComplete) {
       Alert.alert(
         'Activate Stage',
         `Start working on Stage ${targetTask.stageNumber || taskIndex + 1}: "${targetTask.name || targetTask.label}"?`,
         [
           { text: 'Cancel', style: 'cancel' },
           { text: 'Activate', onPress: applyToggle, style: 'default' }
         ]
       );
       return;
    }

    if (targetTask.active && !forceComplete) {
      const stageNum = targetTask.stageNumber || taskIndex + 1;
      const stageDrafts = draftLogs.filter(d => (d.taskId === targetTask.id || d.stageNumber === stageNum) && d.fieldId === safeField.id);
      if (stageDrafts.length > 0) {
        editDraft(stageDrafts[0]);
      } else {
        const stageOps = getFieldCustomOperations(safeField.id, stageNum);
        let nextPendingTarget = null;
        for (const operation of stageOps) {
          const children = operation.childOperations || [];
          if (children.length > 0) {
            const pendingChild = children.find(child => !logs.some(log =>
              log.fieldId === safeField.id
              && log.sraOperationId === operation.id
              && (log.childOperationDefinitionId === child.id || log.childOperationName === child.name)
              && (log.stageNumber === stageNum || log.taskId === targetTask.id)
              && log.status === 'ACTIVE'
            ));
            if (pendingChild) {
              nextPendingTarget = { operation, child: pendingChild };
              break;
            }
          } else if (!logs.some(log =>
            log.fieldId === safeField.id
            && (log.operationName === operation.name || log.sraOperationId === operation.id || log.activity === operation.name)
            && (log.stageNumber === stageNum || log.taskId === targetTask.id)
            && log.status === 'ACTIVE'
          )) {
            nextPendingTarget = { operation, child: null };
            break;
          }
        }

        const targetOpToOpen = nextPendingTarget?.operation || stageOps[0] || (targetTask.operations && targetTask.operations[0]) || { id: 'SRA-02' };
        openOperationLog(targetTask, targetOpToOpen.id, nextPendingTarget?.child?.id || null);
      }
      return;
    } else if (!isProgressing) {
      if (activeRole === 'Farm Member') {
        Alert.alert('Action Denied', 'Members cannot revert completed stages. Please contact your Farm Manager if you made a mistake.');
        return;
      }
      const hasSubmittedLogs = logs.some(l => l.fieldId === safeField.id && l.taskId === taskId);
      if (hasSubmittedLogs) {
        Alert.alert('Cannot Revert', 'This stage already has submitted logs. Please delete or decline them first before reverting.');
        return;
      }
      Alert.alert(
        'Revert Stage',
        'Are you sure you want to revert this completed stage back to pending?',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Yes, Revert', onPress: applyToggle, style: 'destructive' }
        ]
      );
      return;
    }

    applyToggle();
  };

  useEffect(() => {
    // One projection subscription for local edits and authoritative refreshes.
    const initialSession = getCurrentSession();
    const initialUserId = initialSession?.employeeId || initialSession?.id || '';
    const isNet = getNetworkStatus();
    const initialFarmIds = managedBlockFarmIds(uniqueRecordsById(blockFarms), initialUserId);
    const initialFields = fields.filter(field => {
      if (initialSession?.role === 'Farm Member' || !isNet) {
        return (
          (initialUserId && (field.memberUserId === initialUserId || field.memberId === initialUserId)) ||
          (initialSession?.fieldId && field.id === initialSession?.fieldId)
        );
      }
      if (initialSession?.role === 'Farm Manager') {
        return initialFarmIds.has(field.blockFarmId) || (initialUserId && field.memberUserId === initialUserId);
      }
      return true;
    });
    setSelectedField(initialFields.find(field => field.id === initialSession?.fieldId) || initialFields[0] || null);
    const unsubscribe = subscribe(() => {
      const session = getCurrentSession();
      setDataRevision(value => value + 1);
      setSessionLocal(session || {});
      setActiveRole(session?.role || 'Farm Member');
      // Keep selectedField reactive and aligned with authoritative fields array!
      setSelectedField(prev => {
        const userId = session?.employeeId || session?.id || '';
        const isOnlineNow = getNetworkStatus();
        const farmIds = managedBlockFarmIds(uniqueRecordsById(blockFarms), userId);
        const permitted = fields.filter(field => {
          if (session?.role === 'Farm Member' || !isOnlineNow) {
            return (
              (userId && (field.memberUserId === userId || field.memberId === userId)) ||
              (session?.fieldId && field.id === session?.fieldId)
            );
          }
          if (session?.role === 'Farm Manager') {
            return farmIds.has(field.blockFarmId) || (userId && field.memberUserId === userId);
          }
          return true;
        });
        const targetId = prev?.id || session?.fieldId;
        const found = permitted.find(f => f.id === targetId);
        return found ? { ...found } : (permitted[0] || null);
      });
      setSyncedState(getIsSynced());
      setPendingUsersList([...pendingUsers]);
      setLogs([...operationLogs]);
      setDraftLogs([...draftLogsStore]);
      // Dynamically re-derive cycleTasksByField for all fields so stage completions from Web reflect in real-time
      setCycleTasksByField(prev => {
        const updated = { ...prev };
        fields.forEach(f => {
          updated[f.id] = getFieldStages(f.id);
        });
        return updated;
      });
    });
    return unsubscribe;
  }, []);

  const selectSraOperation = (opId, ha = null) => {
    const canonicalOperation = getOperationDefinition(opId);
    const plannedOperation = getFieldCustomOperations(safeField.id, canonicalOperation?.stageNumber || Number(logForm.stageNumber) || 1)
      .find(operation => operation.id === opId);
    const op = plannedOperation || canonicalOperation || SRA_OPERATIONS_CATALOGUE[0];
    const requestedHa = Number(ha || logForm.hectares || safeField.ha);
    const haVal = Number.isFinite(requestedHa) && requestedHa > 0 ? requestedHa : 0;
    const firstChild = op.childOperations?.find(child => (
      child.id === logForm.childOperationDefinitionId
      || (logForm.childOperationDefinitionId === 'CUSTOM' && child.name === logForm.childOperationName)
    )) || op.childOperations?.[0] || null;
    if (firstChild) {
      const inputQty = haVal > 0 ? Number(((firstChild.perHa || 1) * haVal).toFixed(1)) : '';
      const childOperationDefinitionId = firstChild.isCustom || String(firstChild.id || '').startsWith('CUSTOM-') ? 'CUSTOM' : firstChild.id;
      setLogForm(prev => ({
        ...prev,
        sraOperationId: op.id,
        operationName: op.name,
        activity: op.name,
        category: op.category,
        childOperationDefinitionId,
        childOperationName: firstChild.name,
        isGroup: false,
        inputType: 'direct',
        subItems: [],
        inputQty: String(inputQty),
        inputUnit: firstChild.unit || 'HA',
        directRate: String(firstChild.rate || 0),
        cost: String(inputQty * Number(firstChild.rate || 0))
      }));
      return;
    }
    const scaledSubItems = [];
    const totalCost = 0;
    setLogForm(prev => ({
      ...prev,
      sraOperationId: op.id,
      operationName: op.name,
      activity: op.name,
      category: op.category,
      subItems: scaledSubItems,
      cost: String(totalCost),
    }));
  };

  const getAvailableChildOperations = () => {
    const parent = getOperationDefinition(logForm.sraOperationId);
    if (!parent?.childOperations?.length) return [];
    const plannedParent = getFieldCustomOperations(safeField.id, Number(logForm.stageNumber) || parent.stageNumber)
      .find(operation => operation.id === parent.id);
    const byId = new Map(parent.childOperations.map(child => [child.id, child]));
    (plannedParent?.childOperations || []).forEach(child => byId.set(child.id, child));
    return [...byId.values()];
  };

  const selectChildOperation = childSelection => {
    const parent = getOperationDefinition(logForm.sraOperationId);
    const selectedId = typeof childSelection === 'string' ? childSelection : childSelection?.id;
    const canonicalChild = selectedId === 'CUSTOM' ? null : getOperationDefinition(selectedId);
    const plannedChild = typeof childSelection === 'object' ? childSelection : null;
    const child = canonicalChild || plannedChild;
    const isCustomChild = selectedId === 'CUSTOM' || !canonicalChild;
    const requestedHa = Number(logForm.hectares || safeField.ha);
    const haVal = Number.isFinite(requestedHa) && requestedHa > 0 ? requestedHa : 0;
    const inputQty = haVal > 0 ? Number(((child?.perHa || 1) * haVal).toFixed(1)) : '';
    setLogForm(previous => ({
      ...previous,
      childOperationDefinitionId: isCustomChild ? 'CUSTOM' : selectedId,
      childOperationName: child?.name || '',
      operationName: parent?.name || previous.operationName,
      activity: parent?.name || previous.activity,
      isGroup: false,
      inputType: 'direct',
      subItems: [],
      inputQty: String(inputQty),
      inputUnit: child?.unit || 'HA',
      directRate: String(child?.rate || 0),
      cost: String(inputQty * Number(child?.rate || 0))
    }));
  };

  const addCustomSubItem = () => {
    const qty = Number(expenseDraft.qty);
    const unitCost = Number(expenseDraft.unitCost);
    if (!expenseDraft.description.trim() || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitCost) || unitCost < 0) {
      Alert.alert('Expense Details Required', 'Enter a description, positive quantity, unit, and valid cost before confirming.');
      return;
    }
    const nextIdx = (logForm.subItems || []).length;
    const newItem = {
      id: `SI-${generateCustomOpId(logForm.stageNumber || 1)}`,
      itemType: expenseDraft.itemType,
      description: expenseDraft.description.trim(),
      qty,
      unit: expenseDraft.unit,
      unitCost,
      subTotal: qty * unitCost
    };
    setLogForm(prev => {
      const updated = [...(prev.subItems || []), newItem];
      const totalCost = updated.reduce((sum, item) => sum + (Number(item.subTotal) || 0), 0);
      return {
        ...prev,
        subItems: updated,
        cost: String(totalCost)
      };
    });
    setExpenseDraft({ description: '', qty: '1', unit: 'bag', unitCost: '', itemType: 'MATERIAL' });
    setShowExpenseEditor(false);
  };

  const updateSubItemRow = (index, field, value) => {
    setLogForm(prev => {
      const updated = [...(prev.subItems || [])];
      if (!updated[index]) return prev;
      const item = { ...updated[index], [field]: value };
      if (field === 'qty' || field === 'unitCost') {
        const q = parseFloat(item.qty) || 0;
        const uc = parseFloat(item.unitCost) || 0;
        item.subTotal = Math.round(q * uc);
      }
      updated[index] = item;
      const totalCost = updated.reduce((sum, it) => sum + (Number(it.subTotal) || 0), 0);
      return {
        ...prev,
        subItems: updated,
        cost: String(totalCost)
      };
    });
  };

  const removeSubItemRow = (index) => {
    setLogForm(prev => {
      const updated = (prev.subItems || []).filter((_, i) => i !== index);
      const totalCost = updated.reduce((sum, it) => sum + (Number(it.subTotal) || 0), 0);
      return {
        ...prev,
        subItems: updated,
        cost: String(totalCost)
      };
    });
  };

  const openLog = (opId = 'SRA-02') => {
    const targetOp = getOperationDefinition(opId) || SRA_OPERATIONS_CATALOGUE[1];
    const storedFieldHa = Number(safeField.ha);
    const haVal = Number.isFinite(storedFieldHa) && storedFieldHa > 0 ? storedFieldHa : 0;
    const initialSubItems = [];
    const totalCost = 0;

    setLogForm(p => ({
      ...p,
      id: null,
      fieldId: safeField.id,
      saveFieldId: true,
      sraOperationId: targetOp.id,
      operationName: targetOp.name,
      activity: targetOp.name,
      category: targetOp.category,
      cost: String(totalCost),
      hectares: haVal > 0 ? String(haVal) : '',
      people: '',
      subItems: initialSubItems,
      inputQty: '',
      inputUnit: targetOp.unit || 'bag',
      inputName: '',
      variety: targetOp.stageNumber === 2 ? String(cropCycles.find(cycle => cycle.id === safeField.currentCycleId)?.variety || '') : '',
      period: p.period || formatDisplayDate(new Date()),
      isSubmit: true
    }));
    setShowLog(true);
  };

  const closeOperationEditor = () => {
    setShowLog(false);
    if (operationEditorReturnTarget) {
      restoreLedgerTarget(operationEditorReturnTarget);
      setOperationEditorReturnTarget(null);
    }
  };

  const closeLog = () => {
    const hasUnsavedWork = Boolean(
      (logForm.operationName && logForm.operationName !== 'Land Preparation') ||
      logForm.notes ||
      Number(logForm.cost || 0) || Number(logForm.inputQty || 0) || Number(logForm.people || 0) || logForm.variety ||
      (logForm.subItems && logForm.subItems.length > 0)
    );
    if (hasUnsavedWork) {
      Alert.alert(
        'Discard changes?',
        'Your unsaved operation details will be lost.',
        [
          { text: 'Keep Editing', style: 'cancel' },
          { text: 'Discard', style: 'destructive', onPress: closeOperationEditor }
        ]
      );
    } else {
      closeOperationEditor();
    }
  };

  const openOperationDatePicker = () => {
    const selectedIsoDate = normalizeCalendarDate(logForm.period) || normalizeCalendarDate(new Date());
    const [year, month, day] = selectedIsoDate.split('-').map(Number);
    setCalDate(new Date(year, month - 1, day, 12));
    setReturnToOperationEditorAfterCalendar(showLog);
    if (showLog) setShowLog(false);
    setShowCalendar(true);
  };

  const closeOperationDatePicker = () => {
    setShowCalendar(false);
    if (returnToOperationEditorAfterCalendar) {
      setReturnToOperationEditorAfterCalendar(false);
      setShowLog(true);
    }
  };

  const handleSaveLog = async (asSubmit = true, forceCostConfirm = false, forceDuplicateConfirm = false, submissionTarget = null, confirmed = false) => {
    if (isSavingLog || submissionLockRef.current) return;

    const singleSubItem = submissionTarget?.type === 'lineItem'
      ? (logForm.subItems || []).find(item => canonicalLineItemId(item.id) === canonicalLineItemId(submissionTarget.id))
        || (logForm.subItems || [])[submissionTarget.index]
      : null;
    const isSingleItemSubmission = Boolean(singleSubItem);
    const submittedSubItems = singleSubItem ? [singleSubItem] : (isSingleItemSubmission ? [] : (logForm.subItems || []));
    const workerCount = Number(logForm.people || 0);
    const workerDays = Number(workerDraft.days || 0);
    const workerRate = Number(workerDraft.rate || 0);
    const workerDaysMissing = !String(workerDraft.days ?? '').trim();
    const workerRateMissing = !String(workerDraft.rate ?? '').trim();
    if (asSubmit && (
      !String(logForm.people ?? '').trim()
      || !Number.isInteger(workerCount)
      || workerCount < 0
      || (workerCount > 0 && (
        workerDaysMissing
        || workerRateMissing
        || !Number.isFinite(workerDays)
        || workerDays <= 0
        || !Number.isFinite(workerRate)
        || workerRate < 0
      ))
    )) {
      Alert.alert('Labor Details Required', 'Enter a valid worker count, work days, and daily rate. These details will be attached to the selected item.');
      return;
    }
    const submittedWorkers = workerCount > 0 ? [{
      id: generateSubItemId('LAB', 0),
      workerCount,
      days: workerDays,
      rate: workerRate,
      subtotal: workerCount * workerDays * workerRate
    }] : [];

    const matchedOp = getOperationDefinition(logForm.sraOperationId) || {};
    const parentStageNum = logForm.stageNumber || matchedOp.stageNumber || 1;
    const parentStageName = logForm.stageName || matchedOp.stageName || 'Stage 1: Pre-Planting & Land Preparation';
    if (asSubmit && blockFutureStageEntry({ stageNumber: parentStageNum, name: parentStageName })) return;
    const effectiveActivity = logForm.operationName || logForm.activity || matchedOp.name || '';
    const finalActivityName = (effectiveActivity || logForm.subItems?.[0]?.description || '').trim();
    if (!singleSubItem && logForm.childOperationDefinitionId === 'CUSTOM' && !String(logForm.childOperationName || '').trim()) {
      Alert.alert('Child Operation Required', 'Enter the child operation name.');
      return;
    }
    let baseCost = 0;
    let expenseCost = 0;
    if (logForm.isGroup && submittedSubItems.length > 0) {
      expenseCost = submittedSubItems.reduce((sum, it) => sum + (it.subTotal || 0), 0);
    } else if (!logForm.isGroup && logForm.inputQty && logForm.directRate) {
      baseCost = Math.round(parseFloat(logForm.inputQty) * parseFloat(logForm.directRate));
    } else {
      baseCost = parseFloat(logForm.cost) || 0;
    }
    const laborCost = submittedWorkers.reduce((sum, worker) => sum + Number(worker.subtotal || 0), 0);
    const computedCost = baseCost + expenseCost + laborCost;

    if (!effectiveActivity.trim() || !logForm.fieldId?.trim() || !logForm.period?.trim() || !String(logForm.hectares ?? '').trim()) {
      Alert.alert('Required Information Missing', 'Enter the operation, field, completion date, and hectares covered before submitting.');
      return;
    }

    if (asSubmit && !logForm.isGroup) {
      const savedOperation = logForm.id ? operationLogs.find(log => log.id === logForm.id) : null;
      const unchangedPreviousUnit = savedOperation
        && String(savedOperation.quantity?.unit || savedOperation.inputUnit || '') === String(logForm.inputUnit || '');
      const directQuantity = Number(logForm.inputQty);
      const directRateValue = Number(logForm.directRate);
      if (!String(logForm.inputQty ?? '').trim() || !Number.isFinite(directQuantity) || directQuantity <= 0) {
        Alert.alert('Quantity Required', 'Enter a quantity greater than zero before submitting this operation.');
        return;
      }
      if (!canonicalOperationUnit(logForm.inputUnit) && !unchangedPreviousUnit) {
        Alert.alert('Unit Required', 'Select the unit used for this operation.');
        return;
      }
      if (!String(logForm.directRate ?? '').trim() || !Number.isFinite(directRateValue) || directRateValue < 0) {
        Alert.alert('Rate Required', 'Enter a valid unit rate or cost before submitting this operation.');
        return;
      }
    }

    if (asSubmit && logForm.isGroup) {
      if (submittedSubItems.length === 0) {
        Alert.alert('Quantity and Unit Required', 'Add a material or expense with quantity and unit. For labor-only work, choose Direct Input, enter the operation quantity and unit, and use direct rate 0 when the crew cost is entered separately.');
        return;
      }
      const incompleteItem = submittedSubItems.find(item => (
        !String(item.description || '').trim()
        || !String(item.unit || '').trim()
        || !Number.isFinite(Number(item.qty))
        || Number(item.qty) <= 0
        || !Number.isFinite(Number(item.unitCost))
        || Number(item.unitCost) < 0
      ));
      if (incompleteItem) {
        Alert.alert('Incomplete Item', 'Every submitted material or expense needs a description, quantity, unit, and valid unit cost.');
        return;
      }
    }
    
    const costValue = computedCost;
    const ha = parseFloat(logForm.hectares);
    const ppl = submittedWorkers.length
      ? submittedWorkers.reduce((sum, worker) => sum + Number(worker.workerCount || 0), 0)
      : (isSingleItemSubmission ? 0 : Number(logForm.people || 0));

    if (isNaN(costValue) || costValue < 0) {
      Alert.alert('Invalid Input', 'Please enter a valid positive number for Operational Cost.');
      return;
    }
    if (isNaN(ha) || ha <= 0 || isNaN(ppl) || ppl < 0) {
      Alert.alert('Invalid Input', 'Hectares must be greater than 0 and Workers cannot be negative.');
      return;
    }
    if (ppl > 100) { Alert.alert('Invalid Input', 'Worker count cannot exceed 100 per log.'); return; }

    const operationDate = normalizeCalendarDate(logForm.period);
    if (!operationDate) {
      Alert.alert('Valid Date Required', 'Select a valid Date of Operation. The planned date is only a schedule reference.');
      return;
    }
    const parsedDate = new Date(`${operationDate}T12:00:00`);
    const today = new Date();
    today.setHours(23, 59, 59, 999);
    if (asSubmit && parsedDate > today) {
      Alert.alert('Invalid Date', 'You cannot set a future date for completed work. Please select today or an earlier date.');
      return;
    }
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setHours(0, 0, 0, 0);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    if (asSubmit && !logForm.id && parsedDate < thirtyDaysAgo) {
      Alert.alert('Date Too Old', 'Logs cannot be back-dated more than 30 days. Contact your Farm Manager for corrections beyond this period.');
      return;
    }

    const submittedFieldId = logForm.fieldId.trim().toUpperCase();
    const submittedField = fields.find(field => String(field.id || '').trim().toUpperCase() === submittedFieldId) || selectedField;
    const submittedFieldAreaHa = Number(submittedField?.areaHa ?? submittedField?.ha);
    if (Number.isFinite(submittedFieldAreaHa) && submittedFieldAreaHa > 0 && ha > submittedFieldAreaHa + 0.0001) {
      Alert.alert('Area Exceeds Field', `Hectares covered cannot exceed this field's registered area (${submittedFieldAreaHa.toFixed(2)} ha).`);
      return;
    }
    const submittedCapabilities = getOperationCapabilities(session, submittedField, takeoverSession);
    if (!asSubmit && !submittedCapabilities.canDraft) {
      Alert.alert('Drafts Unavailable', 'Drafts can only be saved for your own currently assigned field. Manager Takeover entries must be submitted directly.');
      return;
    }

    // Member Field Lock: Members can only log activities for their own assigned plot
    if (activeRole === 'Farm Member') {
      const session = getCurrentSession();
      const myPlot = session.fieldId?.trim()?.toUpperCase();
      if (myPlot && submittedFieldId !== myPlot) {
        Alert.alert(
          'Action Denied',
          `As a Farm Member, you may only record operations for your assigned plot (${session.fieldId}). To request an additional plot, please use Field Requests.`
        );
        return;
      }
    }

    if (asSubmit && isSingleItemSubmission && hasSubmittedLineItem(operationLogs, {
      fieldId: submittedFieldId,
      cycleId: submittedField?.currentCycleId,
      operationDefinitionId: logForm.sraOperationId,
      lineItemId: singleSubItem.id
    })) {
      setLogForm(previous => ({
        ...previous,
        subItems: (previous.subItems || []).filter(item => canonicalLineItemId(item.id) !== canonicalLineItemId(singleSubItem.id))
      }));
      Alert.alert('Already Submitted', `"${singleSubItem.description}" is already recorded for this crop cycle and has been removed from the remaining child items.`);
      return;
    }

    // Farm Manager Takeover validation
    if (activeRole === 'Farm Manager' && !logForm.id) {
      const session = getCurrentSession();
      const targetField = fields.find(f => (f.id || '').trim().toUpperCase() === submittedFieldId) || selectedField;
      const targetCapabilities = getOperationCapabilities(session, targetField, takeoverSession);
      if (targetCapabilities.requiresTakeover) {
        Alert.alert(
          'Manager Takeover Required',
          `This field is managed by ${targetField?.member || 'the assigned Farm Member'}. To record stage work or submit operations, please authorize Manager Takeover first.`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Manager Takeover', onPress: handleInitiateTakeOver }
          ]
        );
        return;
      }
    }

    // Takeover identical check: prevent re-submitting unchanged stage operation in active cycle
    if (isTakeOver && asSubmit && !logForm.id) {
      const existingMatchingLog = operationLogs.find(l =>
        l.status === 'ACTIVE' &&
        l.fieldId === submittedFieldId &&
        (
          logForm.childOperationDefinitionId
            ? (
                l.childOperationDefinitionId === logForm.childOperationDefinitionId
                && (logForm.childOperationDefinitionId !== 'CUSTOM' || l.childOperationName === logForm.childOperationName)
              )
            : !l.childOperationDefinitionId
        ) &&
        (
          (logForm.sraOperationId !== 'CUSTOM' && l.sraOperationId === logForm.sraOperationId)
          || l.operationName === finalActivityName
          || l.activity === finalActivityName
        ) &&
        (l.stageNumber === parentStageNum || l.taskId === logForm.taskId)
      );
      if (existingMatchingLog) {
        const origCost = Math.round(Number(existingMatchingLog.totalCost != null ? existingMatchingLog.totalCost : existingMatchingLog.cost || 0));
        const newCost = Math.round(costValue);
        const origHa = Number(existingMatchingLog.hectares ?? existingMatchingLog.areaHa);
        const newHa = ha;
        const origPeople = String(existingMatchingLog.people || '2').trim();
        const newPeople = String(ppl).trim();
        const origDate = formatDisplayDate(existingMatchingLog.date || existingMatchingLog.period);
        const newDate = formatDisplayDate(logForm.period);

        const isSame = (origCost === newCost) &&
          (Math.abs(origHa - newHa) < 0.001) &&
          (origPeople === newPeople) &&
          (origDate === newDate);

        if (isSame) {
          Alert.alert(
            'No Changes Detected',
            `An identical operation for "${finalActivityName}" is already recorded on this field with the same cost, area, workers, and date. No changes were made, so nothing was submitted.`
          );
          return;
        }
      }
    }

    // Duplicate detection (soft warning within active crop cycle)
    const isDupConfirmed = forceDuplicateConfirm || logForm._duplicateConfirmed;
    if (asSubmit && !logForm.id) {
      const isDuplicate = operationLogs.some(l =>
        l.status === 'ACTIVE' &&
        l.fieldId === submittedFieldId &&
        (
          (singleSubItem?.id || logForm.childOperationDefinitionId)
            ? (
                canonicalLineItemId(l.childOperationDefinitionId) === canonicalLineItemId(singleSubItem?.id || logForm.childOperationDefinitionId)
                && ((singleSubItem?.id || logForm.childOperationDefinitionId) !== 'CUSTOM' || l.childOperationName === logForm.childOperationName)
              )
            : !l.childOperationDefinitionId
        ) &&
        (l.operationName === logForm.operationName || l.activity === (logForm.activity || '').trim()) &&
        (l.date === (logForm.period || '') || formatDisplayDate(l.date) === formatDisplayDate(logForm.period))
      );
      if (isDuplicate && !isDupConfirmed) {
        Alert.alert(
          'Possible Duplicate Notice',
          `An operation for "${logForm.operationName || logForm.activity}" is already recorded on ${logForm.period} for ${submittedFieldId}. Do you still wish to record this?`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Record Anyway', style: 'default', onPress: () => {
              setLogForm(prev => ({ ...prev, _duplicateConfirmed: true }));
              handleSaveLog(asSubmit, true, true, submissionTarget);
            }}
          ]
        );
        return;
      }
    }

    const safeHa = Math.max(ha, 0.1);
    const costPerHaVal = Math.round(costValue / safeHa);
    const loggedByStr = operationCapabilities.takeover
      ? `${getCurrentSession().name} (Farm Manager)`
      : `${getCurrentSession().name} (${getCurrentSession().role === 'Farm Manager' ? 'Farm Manager' : 'Farm Member'})`;

    const isDraftId = logForm.id && logForm.id.startsWith('DFT-');
    const logIdToUse = isSingleItemSubmission
      ? (asSubmit ? generateLogId(submittedFieldId) : generateDraftId(submittedFieldId))
      : ((asSubmit && isDraftId)
        ? generateLogId(submittedFieldId)
        : (logForm.id || (asSubmit ? generateLogId(submittedFieldId) : generateDraftId(submittedFieldId))));
    let isNetOnline = getNetworkStatus();
    const activeField = fields.find(field => field.id === submittedFieldId) || selectedField || safeField;
    const activeCycleId = activeField?.currentCycleId;
    const activeCycle = cropCycles.find(cycle => cycle.id === activeCycleId);
    if (asSubmit && !activeCycleId) {
      Alert.alert('Crop Year Cycle Required', 'This field has no explicit active Crop Year Cycle. Create or synchronize the field cycle before submitting an operation.');
      return;
    }
    if (Number(parentStageNum) === 2 && !String(logForm.variety || '').trim()) {
      Alert.alert('Sugarcane Variety Required', 'Select the sugarcane variety used for this Planting-stage operation.');
      return;
    }
    const stageAtRecord = Number(parentStageNum);
    if (asSubmit && (!Number.isInteger(stageAtRecord) || stageAtRecord < 1 || stageAtRecord > 6)) {
      Alert.alert('Current Stage Required', 'Synchronize the field\'s current Crop Year Cycle before submitting an operation.');
      return;
    }

    if (!confirmed && !isSingleItemSubmission) {
      const operationLabel = finalActivityName || t('operation_fallback_name', 'this operation');
      const isEditingSubmittedLog = Boolean(logForm.id && operationLogs.some(log => log.id === logForm.id));
      Alert.alert(
        isEditingSubmittedLog
          ? t('confirm_update_operation_title', 'Save Operation Changes?')
          : (asSubmit
            ? t('confirm_record_operation_title', 'Record This Operation?')
            : t('confirm_save_draft_title', 'Save as Draft?')),
        isEditingSubmittedLog
          ? `${t('confirm_update_operation_message', 'Save your changes to')} "${operationLabel}"?`
          : (asSubmit
            ? `"${operationLabel}" ${t('confirm_record_operation_message', 'will be recorded in field history and queued for synchronization when needed. Continue?')}`
            : `"${operationLabel}" ${t('confirm_save_draft_message', 'will remain editable and will not be added to field history until you submit it. Continue?')}`),
        [
          { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
          {
            text: isEditingSubmittedLog
              ? t('log_save_changes', 'Save Changes')
              : (asSubmit ? t('btn_submit', 'Record Operation') : t('log_save_draft', 'Save as Draft')),
            onPress: () => handleSaveLog(asSubmit, forceCostConfirm, forceDuplicateConfirm, submissionTarget, true)
          }
        ]
      );
      return;
    }

    const newLog = {
      id: logIdToUse,
      fieldId: submittedFieldId,
      cycleId: activeCycleId || '',
      blockFarmId: activeField?.blockFarmId || '',
      cropYearCycle: activeCycle?.cropYear || activeField?.cropYear || '',
      stageNumberAtRecord: stageAtRecord,
      stageNumber: parentStageNum,
      stageName: parentStageName,
      sraOperationId: logForm.sraOperationId || matchedOp.id || 'CUSTOM',
      operationDefinitionId: logForm.sraOperationId || matchedOp.id || 'CUSTOM',
      parentOperationDefinitionId: null,
      childOperationDefinitionId: singleSubItem?.id || logForm.childOperationDefinitionId || null,
      childOperationName: singleSubItem?.description
        || (logForm.childOperationName || ''),
      operationName: finalActivityName,
      activity: finalActivityName,
      category: logForm.category || matchedOp.category || (logForm.sraOperationId === 'CUSTOM' ? 'General Care' : 'prep'),
      variety: Number(parentStageNum) === 2 ? String(logForm.variety || '').trim() : '',
      baseCost,
      totalCost: costValue,
      cost: costValue,
      costPerHa: costPerHaVal,
      hectares: ha,
      areaHa: ha,
      people: String(ppl),
      peopleCount: ppl,
      workers: submittedWorkers.map(worker => ({ ...worker })),
      laborEntries: submittedWorkers.map((worker, index) => ({
        laborEntryId: worker.laborEntryId || worker.id || `LAB-${index + 1}`,
        workerCount: Number(worker.workerCount || 1),
        days: Number(worker.days ?? worker.quantity ?? 1),
        unit: 'day',
        rate: Number(worker.rate || 0),
        subtotal: Number(worker.subtotal || 0)
      })),
      subItems: submittedSubItems.map(si => ({
        id: si.id || `SI-${Date.now()}`,
        itemType: ['MATERIAL', 'EQUIPMENT'].includes(String(si.itemType || si.category || '').toUpperCase())
          ? String(si.itemType || si.category).toUpperCase()
          : 'EXPENSE',
        description: si.description || finalActivityName,
        qty: parseFloat(si.qty) || 1,
        unit: si.unit || 'HA',
        unitCost: parseFloat(si.unitCost) || 0,
        subTotal: parseFloat(si.subTotal) || 0,
      })),
      inputQty: logForm.inputQty || '',
      inputUnit: logForm.inputUnit || 'HA',
      inputName: logForm.inputName || '',
      createdAt: new Date().toISOString(),
      date: formatDisplayDate(operationDate),
      period: formatDisplayDate(operationDate),
      isoDate: operationDate,
      performedOn: operationDate,
      status: asSubmit ? 'ACTIVE' : 'DRAFT',
      loggedBy: loggedByStr,
      loggedById: getCurrentSession()?.employeeId || '',
      submittedByUserId: getCurrentSession()?.employeeId || '',
      submissionSource: submittedCapabilities.submissionSource,
      taskId: logForm.taskId || `S${parentStageNum}`,
      isOffline: !isNetOnline,
      synced: isNetOnline,
      cloudQueueStatus: isNetOnline ? 'synced' : 'offline_queued',
      isDraft: !asSubmit,
      isSupplemental: Boolean(logForm.isSupplemental),
      plannedOperationId: logForm.plannedOperationId || null,
      plannedDate: logForm.plannedDate || null,
      estimatedCost: logForm.estimatedCost || null,
      amendments: []
    };

    submissionLockRef.current = true;
    setIsSavingLog(true);
    let submissionSynced = false;

    try {
      if (!fields.find(f => f.id === submittedFieldId)) {
        const curSess = getCurrentSession();
        fields.push({
          id: submittedFieldId,
          memberName: curSess?.name || 'Current User',
          member: curSess?.name || 'Current User',
          memberId: curSess?.employeeId || '',
          userId: curSess?.employeeId || '',
          ha: parseFloat(logForm.hectares) || 0.0,
          stage: logForm.operationName || 'Newly Logged',
          month: 0,
          synced: false,
          lastSync: 'Just now',
          customStages: []
        });
      }

      if (asSubmit) {
        if (logForm.id) {
          // Check if updating an existing submitted log
          const logIdx = operationLogs.findIndex(l => l.id === logForm.id);
          if (logIdx >= 0) {
            const reason = logEditAuth.reason || 'Record amended';
            const result = await updateOperationLogWithSecurity(logForm.id, newLog, reason, {
              takeoverGrant: operationCapabilities.takeover ? takeoverGrant : null
            });
            
            if (!result.success) {
              Alert.alert(
                result.noChanges ? 'No Changes Detected' : 'Security Authorization Error',
                result.error || 'Could not update operation log.'
              );
              if (result.noChanges) {
                closeOperationEditor();
                setLogEditAuth({ reason: '' });
              }
              return;
            }

            setLogs(operationLogs.map(operation => (
              operation.id === result.log?.id ? { ...result.log } : operation
            )));
            if (Number(parentStageNum) === 2 && activeCycle) {
              activeCycle.variety = String(newLog.variety || '').trim();
            }
            setLogTab('submitted');
            notifyDataUpdate();
            Alert.alert(
              'Operation updated successfully.',
              `The existing operation ID ${logForm.id} was updated without creating a duplicate.\n\nAudit Reason: ${reason}\nAmended by: ${getCurrentSession().name}`
            );
            setLogEditAuth({ reason: '' });
            setLogForm({ id: null, fieldId: safeField.id, saveFieldId: true, activity: '', cost: '', period: formatDisplayDate(new Date()), hectares: '', people: '', inputQty: '', inputUnit: 'bag', inputName: '', taskId: null, isSubmit: true });
            closeOperationEditor();
            return;
          }

        }

        newLog.synced = isNetOnline;
        newLog.isOffline = !isNetOnline;
        newLog.cloudQueueStatus = isNetOnline ? 'synced' : 'offline_queued';
        newLog.syncedAt = isNetOnline ? new Date().toISOString() : null;

        const cleanNewLog = toOperationLogDocument(newLog, {
          cycleId: activeCycleId,
          submittedByUserId: getCurrentSession()?.employeeId || '',
          submissionSource: submittedCapabilities.submissionSource,
          status: 'ACTIVE'
        });

        try {
          const outcome = await commitExplicitMutation('operation_log', { id: newLog.id, ...cleanNewLog }, { takeoverGrant });
          submissionSynced = !outcome.queued && Boolean(outcome.response?.success);
          isNetOnline = submissionSynced;
          if (outcome.response?.data) {
            Object.assign(newLog, outcome.response.data, { id: outcome.response.data.id || newLog.id });
          }
          if (outcome.queued) {
            newLog.synced = false;
            newLog.isOffline = true;
            newLog.cloudQueueStatus = 'offline_queued';
          }
          if (submissionSynced) {
            newLog.synced = true;
            newLog.isOffline = false;
            newLog.cloudQueueStatus = 'synced';
            newLog.syncedAt = new Date().toISOString();
          }
        }
        catch (err) {
          Alert.alert('Operation Not Submitted', err.message || 'The server rejected this operation. Refresh the field and try again.');
          return;
        }

        const existingIdx = operationLogs.findIndex(l => l.id === newLog.id);
        if (existingIdx >= 0) {
          operationLogs[existingIdx] = newLog;
        } else {
          operationLogs.unshift(newLog);
        }
        const localSaveSucceeded = await saveItem(STORAGE_KEYS.LOGS, operationLogs);
        if (!localSaveSucceeded) {
          setLogForm(previous => ({ ...previous, id: newLog.id }));
          Alert.alert('Local Save Failed', 'The device cache could not be persisted. The form remains open and keeps the same operation ID for a safe retry.');
          return;
        }
        console.info(`[OPERATION] Local save success: ${newLog.id}`);
        if (Number(parentStageNum) === 2 && activeCycle) {
          activeCycle.variety = String(newLog.variety || '').trim();
        }
        if (logForm.id && !isSingleItemSubmission) {
          const draftIdx = draftLogsStore.findIndex(d => d.id === logForm.id);
          if (draftIdx >= 0) draftLogsStore.splice(draftIdx, 1);
          setDraftLogs([...draftLogsStore]);
          await saveDraftLogs();
        }
        setHighlightedSubmittedLogIds(prev => new Set([newLog.id, ...prev]));
        setLogs([...operationLogs]);
        setLogTab('submitted');
        setLogCategoryFilter('all');
        setLogSearch('');
        setLogCurrentPage(1);
        notifyDataUpdate();
        if (submissionSynced) {
          setSynced(true);
        }

        if (operationCapabilities.takeover || newLog.submissionSource === 'MANAGER_TAKEOVER') {
          const targetField = fields.find(f => f.id === submittedFieldId) || selectedField;
          if (targetField) {
            targetField.synced = true;
            targetField.lastSync = 'Just now (Manager Takeover)';
            saveFieldPlot(targetField, false);
            if ((selectedField?.id || safeField.id) === targetField?.id) {
              setSelectedField({ ...targetField });
            }
          }
        }

        // Close form modal smoothly before showing confirmation
        if (!isSingleItemSubmission) closeOperationEditor();
        
        // Keep stage active and allow multiple operations per stage
        if (logForm.taskId && logForm.taskId !== 'Emergency') {
          const currentTasks = cycleTasksByField[submittedFieldId] || [];
          const targetTask = currentTasks.find(t => t.id === logForm.taskId);
          const stageNum = logForm.stageNumber || targetTask?.stageNumber || 1;
          const stageLoggedOps = operationLogs.filter(l => l.fieldId === submittedFieldId && (l.stageNumber === stageNum || l.taskId === logForm.taskId) && l.status === 'ACTIVE');

          if (targetTask?.done || logForm.isSupplemental || newLog.isSupplemental) {
            Alert.alert(
              isNetOnline ? 'Supplemental Operation Recorded' : 'Supplemental Operation Saved — Unsynced',
              submissionSynced
                ? `"${newLog.activity}" recorded to field history as a supplemental entry. Stage progress was kept intact.`
                : `"${newLog.activity}" stored in local device storage. It will synchronize to Cloud Firestore when internet connection is restored.`,
              [
                { text: 'Done', style: 'cancel' },
                { text: 'View Ledger', style: 'default', onPress: () => setShowHistoryModal(true) }
              ]
            );
          } else {
            Alert.alert(
              isNetOnline ? 'Operation Recorded — Synced' : 'Operation Saved — Unsynced',
              submissionSynced
                ? `"${newLog.activity}" (₱${Number(costValue).toLocaleString()}) has been synchronized to Cloud Firestore.\n\nStage ${stageNum} remains active (${stageLoggedOps.length} operations logged). Tap "Mark Stage as Complete" on the field card once all stage tasks are finished.`
                : `"${newLog.activity}" (₱${Number(costValue).toLocaleString()}) has been saved to your device local storage (${stageLoggedOps.length} operations for Stage ${stageNum}).\n\nStatus: Queued for Cloud Sync\nIt will automatically upload to Cloud Firestore when your internet connection is restored.`,
              [
                { text: 'Done', style: 'cancel' },
                { text: 'View Ledger', style: 'default', onPress: () => setShowHistoryModal(true) }
              ]
            );
          }
        } else {
          Alert.alert(
            isNetOnline ? 'Operation Recorded — Synced' : 'Operation Saved — Unsynced',
            submissionSynced
              ? `"${newLog.activity}" (₱${Number(costValue).toLocaleString()}) has been recorded and synchronized to Cloud Firestore.`
              : `"${newLog.activity}" (₱${Number(costValue).toLocaleString()}) has been saved to device local storage and queued for cloud sync.`,
            [
              { text: 'Done', style: 'cancel' },
              { text: 'View Ledger', style: 'default', onPress: () => setShowHistoryModal(true) }
            ]
          );
        }
      } else {
        const existingDraftId = !isSingleItemSubmission && logForm.id?.startsWith('DFT-') ? logForm.id : null;
        const draftObj = await saveLocalOperationDraft(newLog, existingDraftId);
        setHighlightedDraftIds(prev => new Set([draftObj.id, ...prev]));
        setDraftLogs([...draftLogsStore]);
        setLogTab('drafts');
        if (!isSingleItemSubmission) closeOperationEditor();
        Alert.alert(isSingleItemSubmission ? 'Item Saved to Drafts' : 'Draft Saved', isSingleItemSubmission
          ? `"${singleSubItem.description}" was saved as its own draft with the labor details attached.`
          : 'Your log has been saved as a draft.');
      }
      
      notifyDataUpdate();

      if (logForm.saveFieldId && submittedFieldId !== (selectedField?.id || safeField.id)) {
        updateSessionFieldId(submittedFieldId);
      }

      if (isSingleItemSubmission) {
        const remainingSubItems = singleSubItem
          ? (logForm.subItems || []).filter(item => canonicalLineItemId(item.id) !== canonicalLineItemId(singleSubItem.id))
          : (logForm.subItems || []);
        const remainingWorkers = [];
        const remainingCost = remainingSubItems.reduce((sum, item) => sum + Number(item.subTotal || 0), 0)
          + remainingWorkers.reduce((sum, worker) => sum + Number(worker.subtotal || 0), 0);
        setLogForm(previous => ({
          ...previous,
          subItems: remainingSubItems,
          workers: remainingWorkers,
          people: String(remainingWorkers.reduce((sum, worker) => sum + Number(worker.workerCount || 0), 0)),
          cost: String(remainingCost),
          childOperationDefinitionId: null,
          childOperationName: ''
        }));
        setWorkerDraft({ days: '1', rate: '' });
        if (logForm.id?.startsWith('DFT-')) {
          const draftIndex = draftLogsStore.findIndex(draft => draft.id === logForm.id);
          if (draftIndex >= 0) {
            if (remainingSubItems.length === 0) {
              draftLogsStore.splice(draftIndex, 1);
            } else {
              draftLogsStore[draftIndex] = {
                ...draftLogsStore[draftIndex],
                subItems: remainingSubItems,
                workers: [],
                laborEntries: [],
                people: '0',
                cost: remainingCost,
                totalCost: remainingCost,
                childOperationDefinitionId: null,
                childOperationName: '',
                updatedAt: new Date().toISOString()
              };
            }
            setDraftLogs([...draftLogsStore]);
            await saveDraftLogs();
          }
        }
      } else {
        setLogForm({ id: null, fieldId: safeField.id, saveFieldId: true, activity: '', cost: '', period: formatDisplayDate(new Date()), hectares: '', people: '', inputQty: '', inputUnit: 'bag', inputName: '', taskId: null, isSubmit: true });
      }
    } catch (error) {
      Alert.alert('Operation Not Submitted', error?.message || 'Review the required operation details and try again.');
    } finally {
      submissionLockRef.current = false;
      setIsSavingLog(false);
    }
  };

  const handleLineItemAction = async (asSubmit, item, index, confirmed = false) => {
    const childId = canonicalLineItemId(item?.id) || String(index);
    if (childSubmissionLockRef.current.has(childId) || submissionLockRef.current) return;
    if (!confirmed) {
      const itemLabel = String(item?.description || `Item #${index + 1}`).trim();
      Alert.alert(
        asSubmit
          ? t('confirm_record_item_title', 'Submit This Item?')
          : t('confirm_save_item_draft_title', 'Save This Item as Draft?'),
        asSubmit
          ? `"${itemLabel}" ${t('confirm_record_item_message', 'will be recorded in field history. Continue?')}`
          : `"${itemLabel}" ${t('confirm_save_item_draft_message', 'will remain editable and unsubmitted. Continue?')}`,
        [
          { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
          {
            text: asSubmit ? t('btn_submit_batch', 'Submit') : t('log_save_draft', 'Save as Draft'),
            onPress: () => handleLineItemAction(asSubmit, item, index, true)
          }
        ]
      );
      return;
    }
    childSubmissionLockRef.current.add(childId);
    if (asSubmit) setSubmittingChildId(childId);
    try {
      await handleSaveLog(asSubmit, false, false, { type: 'lineItem', id: item?.id, index }, true);
    } finally {
      childSubmissionLockRef.current.delete(childId);
      if (asSubmit) setSubmittingChildId(current => current === childId ? null : current);
    }
  };

  const submitDraft = async (log, confirmed = false) => {
    const validation = validateLocalDraftForSubmission(log);
    if (!validation.valid) {
      Alert.alert('Draft Cannot Be Submitted', validation.error);
      return;
    }
    const contentValidation = validateLocalDraftContentForSubmission(log);
    if (!contentValidation.valid) {
      Alert.alert('Empty Draft', contentValidation.error);
      return;
    }
    if (blockFutureStageEntry({
      stageNumber: log.stageNumber,
      name: log.stageName || log.operationName || log.activity
    })) return;
    if (!confirmed) {
      const operationLabel = String(log.operationName || log.activity || t('operation_fallback_name', 'this operation')).trim();
      Alert.alert(
        t('confirm_submit_draft_title', 'Submit This Draft?'),
        `"${operationLabel}" ${t('confirm_submit_draft_message', 'will be recorded in field history and will no longer be an editable draft. Continue?')}`,
        [
          { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
          { text: t('btn_submit_batch', 'Submit'), onPress: () => submitDraft(log, true) }
        ]
      );
      return;
    }
    let isNetOnline = getNetworkStatus();
    const draftField = validation.field;
    const activeCycleId = draftField?.currentCycleId || selectedField?.currentCycleId;
    const activeCycle = cropCycles.find(cycle => cycle.id === activeCycleId);
    if (!activeCycleId) {
      Alert.alert('Crop Year Cycle Required', 'This field has no explicit active Crop Year Cycle. Synchronize the field before submitting this draft.');
      return;
    }
    const stageAtRecord = Number(activeCycle?.currentStageNumber ?? draftField?.stageNumber ?? selectedField?.stageNumber);
    if (!Number.isInteger(stageAtRecord) || stageAtRecord < 1 || stageAtRecord > 6) {
      Alert.alert('Current Stage Required', 'Synchronize the field\'s current Crop Year Cycle before submitting this draft.');
      return;
    }
    const cleanFieldId = log.fieldId.trim().toUpperCase();
    let claimed;
    try {
      claimed = await claimLocalDraftSubmission(log.id);
    } catch (error) {
      Alert.alert('Draft Cannot Be Submitted', error.message);
      return;
    }
    const submittedId = claimed.draft.submittedOperationId;
    const opCost = Number(log.cost || log.totalCost || 0);
    const submittedLog = {
      ...log,
      id: submittedId,
      fieldId: cleanFieldId,
      cycleId: activeCycleId,
      blockFarmId: draftField?.blockFarmId || selectedField?.blockFarmId || '',
      cropYearCycle: activeCycle?.cropYear || draftField?.cropYear || selectedField?.cropYear || '',
      stageNumberAtRecord: stageAtRecord,
      status: 'ACTIVE',
      cost: opCost,
      totalCost: opCost,
      isOffline: !isNetOnline,
      synced: isNetOnline,
      cloudQueueStatus: isNetOnline ? 'synced' : 'offline_queued',
      isDraft: false,
      isNew: false,
      createdAt: new Date().toISOString(),
      date: formatDisplayDate(log.date || log.period || new Date()),
      period: formatDisplayDate(log.date || log.period || new Date()),
      isoDate: toISODateString(log.date || log.period || new Date())
    };

    try {
      const cleanSubmitted = toOperationLogDocument(submittedLog, {
        cycleId: activeCycleId,
        submittedByUserId: submittedLog.submittedByUserId || submittedLog.loggedById || getCurrentSession()?.employeeId || '',
        submissionSource: 'FIELD_OWNER',
        status: 'ACTIVE'
      });
      const outcome = await commitExplicitMutation('operation_log', { id: submittedId, ...cleanSubmitted }, { takeoverGrant });
      isNetOnline = !outcome.queued && Boolean(outcome.response?.success);
      if (outcome.response?.data) {
        Object.assign(submittedLog, outcome.response.data, { id: outcome.response.data.id || submittedId });
      }
      submittedLog.synced = isNetOnline;
      submittedLog.isOffline = !isNetOnline;
      submittedLog.cloudQueueStatus = isNetOnline ? 'synced' : 'offline_queued';
    }
    catch (err) {
      await releaseLocalDraftSubmission(log.id);
      Alert.alert('Draft Not Submitted', err.message || 'The server rejected this operation. The local draft was preserved.');
      return;
    }

    const idx = draftLogsStore.findIndex(d => d.id === log.id);
    if (idx >= 0) draftLogsStore.splice(idx, 1);
    setDraftLogs([...draftLogsStore]);
    setSelectedDraftIds(prev => {
      const next = new Set(prev);
      next.delete(log.id);
      return next;
    });
    await saveDraftLogs();

    operationLogs.unshift(submittedLog);
    await saveItem(STORAGE_KEYS.LOGS, operationLogs);
    setHighlightedSubmittedLogIds(prev => new Set([submittedLog.id, ...prev]));
    setLogs([...operationLogs]);
    setLogTab('submitted');
    setLogCategoryFilter('all');
    setLogSearch('');
    setLogCurrentPage(1);
    notifyDataUpdate();

    if (log.taskId && log.taskId !== 'Emergency') {
      const currentTasks = cycleTasksByField[cleanFieldId] || cycleTasksByField[log.fieldId] || [];
      const taskIdx = currentTasks.findIndex(t => t.id === log.taskId);
      if (taskIdx > -1) {
        const targetTask = currentTasks[taskIdx];
        const isAlreadyDone = Boolean(targetTask.done);

        // If stage was already marked done previously, flag this entry as supplemental
        if (isAlreadyDone || log.isSupplemental) {
          submittedLog.isSupplemental = true;
          submittedLog.status = 'ACTIVE';
          await saveItem(STORAGE_KEYS.LOGS, operationLogs);
        }
        // Do NOT auto-complete the stage! Keep stage active so the farmer can log again or add more passes.
      }
    }

    notifyDataUpdate();
    if (submittedLog.isSupplemental) {
      Alert.alert(
        'Supplemental Operation Recorded',
        `"${submittedLog.activity || submittedLog.operationName}" has been recorded to field history as a supplemental entry. Current field stage progress was preserved!`
      );
    } else {
      Alert.alert(
        'Draft Submitted',
        `"${submittedLog.activity || submittedLog.operationName}" recorded to field history! Stage remains active for additional operations or repeat passes.`
      );
    }
  };

  const editDraft = (draft) => {
    const validation = validateLocalDraftForSubmission(draft);
    if (!validation.valid) {
      Alert.alert('Draft Cannot Be Edited', validation.error);
      return;
    }
    const draftDefinition = getOperationDefinition(draft.sraOperationId || draft.operationDefinitionId);
    const draftParent = draftDefinition?.parentOperationDefinitionId ? getOperationDefinition(draftDefinition.parentOperationDefinitionId) : draftDefinition;
    const draftWorker = (Array.isArray(draft.workers) ? draft.workers : draft.laborEntries || [])[0];
    setWorkerDraft({
      days: String(draftWorker?.days ?? draftWorker?.quantity ?? 1),
      rate: draftWorker?.rate == null ? '' : String(draftWorker.rate)
    });
    if (showHistoryModal) {
      setOperationEditorReturnTarget(ledgerReturnTarget());
      setShowHistoryModal(false);
    }
    setLogForm({
      id: draft.id,
      fieldId: draft.fieldId,
      saveFieldId: true,
      sraOperationId: draftParent?.id || draft.sraOperationId || 'SRA-02',
      operationName: draftParent?.name || draft.operationName || draft.activity || '',
      activity: draftParent?.name || draft.activity || draft.operationName || '',
      category: draft.category || 'prep',
      cost: draft.cost ? draft.cost.toString() : (draft.totalCost ? draft.totalCost.toString() : ''),
      period: draft.date || draft.period || formatDisplayDate(new Date()),
      hectares: draft.hectares ? draft.hectares.toString() : '',
      people: draft.people ? draft.people.toString() : '2',
      workers: Array.isArray(draft.workers) ? draft.workers.map(worker => ({ ...worker })) : (draft.laborEntries || []).map(worker => ({
        id: worker.laborEntryId,
        workerCount: worker.workerCount || 1,
        days: worker.days ?? worker.quantity ?? 1,
        rate: worker.rate,
        subtotal: worker.subtotal
      })),
      subItems: draft.subItems || [],
      inputQty: draft.inputQty ? draft.inputQty.toString() : '',
      inputUnit: draft.inputUnit || 'bag',
      inputName: draft.inputName || '',
      directRate: draft.directRate != null ? String(draft.directRate) : '',
      isGroup: draft.isGroup ?? draft.inputType === 'group',
      inputType: draft.inputType || (draft.isGroup ? 'group' : 'direct'),
      parentOperationDefinitionId: draft.parentOperationDefinitionId || null,
      childOperationDefinitionId: draft.childOperationDefinitionId || (draftDefinition?.parentOperationDefinitionId ? draftDefinition.id : null),
      childOperationName: draft.childOperationName || (draftDefinition?.parentOperationDefinitionId ? draftDefinition.name : ''),
      taskId: draft.taskId,
      stageNumber: draft.stageNumber || 1,
      stageName: draft.stageName || '',
      variety: draft.variety || '',
      isSupplemental: Boolean(draft.isSupplemental),
      plannedOperationId: draft.plannedOperationId || null,
      plannedDate: draft.plannedDate || null,
      estimatedCost: draft.estimatedCost || null,
      isSubmit: false,
    });
    setShowLog(true);
  };

  const deleteDraft = (draftId) => {
    const draft = draftLogsStore.find(item => item.id === draftId);
    const validation = validateLocalDraftForSubmission(draft);
    if (!validation.valid) {
      Alert.alert('Draft Cannot Be Deleted', validation.error);
      return;
    }
    Alert.alert('Delete Draft', 'Are you sure you want to remove this draft?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => {
        const idx = draftLogsStore.findIndex(d => d.id === draftId);
        if (idx >= 0) draftLogsStore.splice(idx, 1);
        setDraftLogs([...draftLogsStore]);
        setSelectedDraftIds(prev => {
          const next = new Set(prev);
          next.delete(draftId);
          return next;
        });
        await saveDraftLogs();
        notifyDataUpdate();
      }}
    ]);
  };

  const submitSelectedDrafts = async () => {
    if (isBatchSubmittingDrafts) return;
    if (selectedDraftIds.size === 0) {
      Alert.alert(t('no_drafts_selected_title', 'No Drafts Selected'), t('select_drafts_to_submit', 'Please select at least one draft operation to submit.'));
      return;
    }

    const futureDraft = draftLogsStore.find(draft => (
      selectedDraftIds.has(draft.id)
      && Number(draft.stageNumber || 1) > (Number(cropCycles.find(cycle => cycle.id === safeField.currentCycleId)?.currentStageNumber ?? safeField.stageNumber) || 1)
    ));
    if (futureDraft && blockFutureStageEntry({
      stageNumber: futureDraft.stageNumber,
      name: futureDraft.stageName || futureDraft.operationName || futureDraft.activity
    })) return;

    const incompleteDraft = draftLogsStore
      .filter(draft => selectedDraftIds.has(draft.id))
      .map(draft => validateLocalDraftContentForSubmission(draft))
      .find(result => !result.valid);
    if (incompleteDraft) {
      Alert.alert('Empty Draft', incompleteDraft.error);
      return;
    }

    const count = selectedDraftIds.size;
    Alert.alert(
      t('submit_selected_drafts_title', 'Submit Selected Drafts?'),
      `${t('confirm_submit_batch_prefix', 'Are you sure you want to submit and record')} ${count} ${count === 1 ? t('draft_singular', 'draft') : t('drafts_plural', 'drafts')} ${t('confirm_submit_batch_suffix', 'to field operation history?')}`,
      [
        { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
        {
          text: `${t('btn_submit_batch', 'Submit')} (${count})`,
          style: 'default',
          onPress: async () => {
            if (isBatchSubmittingDrafts) return;
            setIsBatchSubmittingDrafts(true);
            const isNetOnline = getNetworkStatus();
            try {
              const newlySubmitted = [];
              const remainingDrafts = [];

            for (const d of draftLogsStore) {
              if (!selectedDraftIds.has(d.id)) {
                remainingDrafts.push(d);
                continue;
              }

              const validation = validateLocalDraftForSubmission(d);
              if (!validation.valid) {
                remainingDrafts.push(d);
                continue;
              }
              const cleanFieldId = d.fieldId.trim().toUpperCase();
              const draftField = validation.field;
              const activeCycleId = draftField.currentCycleId;
              const activeCycle = cropCycles.find(cycle => cycle.id === activeCycleId);
              if (!activeCycleId) {
                remainingDrafts.push(d);
                continue;
              }
              const stageAtRecord = Number(activeCycle?.currentStageNumber ?? draftField?.stageNumber ?? selectedField?.stageNumber);
              if (!Number.isInteger(stageAtRecord) || stageAtRecord < 1 || stageAtRecord > 6) {
                remainingDrafts.push(d);
                continue;
              }
              try {
                await claimLocalDraftSubmission(d.id);
              } catch (error) {
                remainingDrafts.push(d);
                continue;
              }
              const submittedId = d.submittedOperationId;
              const opCost = Number(d.cost || d.totalCost || 0);
              const submittedLog = {
                ...d,
                id: submittedId,
                fieldId: cleanFieldId,
                cycleId: activeCycleId,
                blockFarmId: draftField?.blockFarmId || selectedField?.blockFarmId || '',
                cropYearCycle: activeCycle?.cropYear || draftField?.cropYear || selectedField?.cropYear || '',
                stageNumberAtRecord: stageAtRecord,
                status: 'ACTIVE',
                cost: opCost,
                totalCost: opCost,
                isOffline: !isNetOnline,
                synced: isNetOnline,
                cloudQueueStatus: isNetOnline ? 'synced' : 'offline_queued',
                isDraft: false,
                isNew: false,
                createdAt: new Date().toISOString(),
                date: formatDisplayDate(d.date || d.period || new Date()),
                period: formatDisplayDate(d.date || d.period || new Date()),
                isoDate: toISODateString(d.date || d.period || new Date())
              };

              const cleanBatchLog = toOperationLogDocument(submittedLog, {
                cycleId: activeCycleId,
                submittedByUserId: submittedLog.submittedByUserId || submittedLog.loggedById || getCurrentSession()?.employeeId || '',
                submissionSource: 'FIELD_OWNER',
                status: 'ACTIVE'
              });

              try {
                const outcome = await commitExplicitMutation('operation_log', { id: submittedId, ...cleanBatchLog }, { takeoverGrant });
                if (outcome.response?.data) {
                  Object.assign(submittedLog, outcome.response.data, { id: outcome.response.data.id || submittedId });
                }
                if (outcome.queued) {
                  submittedLog.synced = false;
                  submittedLog.isOffline = true;
                  submittedLog.cloudQueueStatus = 'offline_queued';
                }
              }
              catch (err) {
                await releaseLocalDraftSubmission(d.id);
                remainingDrafts.push(d);
                console.warn('[FieldOpsScreen] Batch draft was retained after a rejected request.');
                continue;
              }

              const existingIdx = operationLogs.findIndex(l => l.id === submittedLog.id);
              if (existingIdx >= 0) {
                operationLogs[existingIdx] = submittedLog;
              } else {
                operationLogs.unshift(submittedLog);
              }
              newlySubmitted.push(submittedLog);
            }

            draftLogsStore.length = 0;
            draftLogsStore.push(...remainingDrafts);

            await saveDraftLogs();
            await saveItem(STORAGE_KEYS.LOGS, operationLogs);
            setDraftLogs([...draftLogsStore]);
            setSelectedDraftIds(new Set());
            setIsDraftSelectMode(false);
            const newlySubmittedIds = newlySubmitted.map(l => l.id);
            setHighlightedSubmittedLogIds(prev => new Set([...newlySubmittedIds, ...prev]));
            setLogs([...operationLogs]);
            setLogTab('submitted');
            setLogCategoryFilter('all');
            setLogSearch('');
            setLogCurrentPage(1);
            notifyDataUpdate();

              Alert.alert(
                'Drafts Submitted',
                `${newlySubmitted.length} draft operations recorded to field history.${remainingDrafts.length ? ` ${remainingDrafts.length} rejected draft(s) were preserved for review.` : ''} Field stages remain active for additional operations.`
              );
            } catch (error) {
              Alert.alert('Draft Submission Failed', error.message || 'The selected drafts could not be submitted. They remain available for review.');
            } finally {
              setIsBatchSubmittingDrafts(false);
            }
          }
        }
      ]
    );
  };

  const handleClearOrDeleteSelected = () => {
    const selectedIds = Array.from(selectedDraftIds);
    if (selectedIds.length === 0) return;
    const currentPlotDrafts = draftLogsStore.filter(d => (d.fieldId || '').trim().toUpperCase() === (safeField.id || '').trim().toUpperCase());
    const isAll = selectedIds.length >= currentPlotDrafts.length;

    Alert.alert(
      isAll ? 'Clear All Drafts' : 'Delete Selected Drafts',
      isAll
        ? `Are you sure you want to clear all ${selectedIds.length} draft logs?`
        : `Are you sure you want to delete ${selectedIds.length} selected draft log${selectedIds.length > 1 ? 's' : ''}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: isAll ? `Clear All (${selectedIds.length})` : `Delete (${selectedIds.length})`,
          style: 'destructive',
          onPress: async () => {
            await deleteDraftLogs(selectedIds);
            setSelectedDraftIds(new Set());
            setIsDraftSelectMode(false);
            setDraftLogs([...draftLogsStore]);
            notifyDataUpdate();
          }
        }
      ]
    );
  };

  const editSubmittedLog = (log, allowNormalManagerEdit = false) => {
    if (isLogLocked(log)) {
      Alert.alert(
        'Archived Historical Record',
        'This operation log belongs to an archived Crop Year Cycle and cannot be modified.'
      );
      return;
    }

    if (showHistoryModal && !operationEditorReturnTarget) {
      setOperationEditorReturnTarget(ledgerReturnTarget());
    }

    if (!allowNormalManagerEdit && checkTakeOverRequired('amend or modify operation logs', () => editSubmittedLog(log, true))) return;

    const session = getCurrentSession();
    const isOwner = selectedField?.member === session.name || log?.authorName === session.name || activeRole === 'Farm Member';

    // Farm Manager or Member can edit this specific operation directly with amendment authorization

    // Open Security Authorization Modal
    setPendingEditLog(log);
    setEditAuthReason('');
    setEditAuthError('');
    setShowEditAuthModal(true);
  };

  const handleConfirmEditAuth = async () => {
    const cleanReason = String(editAuthReason || '').trim();
    if (!cleanReason || cleanReason.length < 3) {
      setEditAuthError('Please provide a mandatory reason for this amendment/correction.');
      return;
    }

    const log = pendingEditLog;
    if (!log) return;
    const openedFromLedger = showHistoryModal || operationEditorReturnTarget?.screen === 'ledger';

    setLogEditAuth({ reason: cleanReason });
    setEditAuthError('');
    setShowEditAuthModal(false);
    setPendingEditLog(null);
    setEditAuthReason('');

    const logDefinition = getOperationDefinition(log.sraOperationId || log.operationDefinitionId);
    const logParent = logDefinition?.parentOperationDefinitionId ? getOperationDefinition(logDefinition.parentOperationDefinitionId) : logDefinition;
    const logWorker = (Array.isArray(log.workers) ? log.workers : log.laborEntries || [])[0];
    setWorkerDraft({
      days: String(logWorker?.days ?? logWorker?.quantity ?? 1),
      rate: logWorker?.rate == null ? '' : String(logWorker.rate)
    });
    setLogForm({
      id: log.id,
      fieldId: log.fieldId,
      saveFieldId: true,
      sraOperationId: logParent?.id || log.sraOperationId || '',
      operationName: logParent?.name || log.operationName || log.activity || '',
      activity: logParent?.name || log.activity || '',
      category: log.category || 'prep',
      stageNumber: log.stageNumber,
      stageName: log.stageName,
      isGroup: log.isGroup ?? (Array.isArray(log.subItems) && log.subItems.length > 0),
      subItems: Array.isArray(log.subItems) ? log.subItems.map(si => ({ ...si })) : [],
      workers: Array.isArray(log.workers) ? log.workers.map(worker => ({ ...worker })) : (log.laborEntries || []).map(worker => ({
        id: worker.laborEntryId,
        workerCount: worker.workerCount || 1,
        days: worker.days ?? worker.quantity ?? 1,
        rate: worker.rate,
        subtotal: worker.subtotal
      })),
      cost: log.totalCost != null ? log.totalCost.toString() : (log.cost ? log.cost.toString() : ''),
      period: log.date || log.period || formatDisplayDate(new Date()),
      hectares: log.hectares ? log.hectares.toString() : (selectedField?.ha == null ? '' : String(selectedField.ha)),
      people: log.people ? log.people.toString() : '',
      inputQty: log.inputQty ? log.inputQty.toString() : '',
      inputUnit: log.inputUnit || 'bag',
      inputName: log.inputName || '',
      directRate: log.directRate != null ? String(log.directRate) : (log.quantity?.value ? String(Number(log.baseCost || 0) / Number(log.quantity.value)) : ''),
      parentOperationDefinitionId: log.parentOperationDefinitionId || null,
      childOperationDefinitionId: log.childOperationDefinitionId || (logDefinition?.parentOperationDefinitionId ? logDefinition.id : null),
      childOperationName: log.childOperationName || (logDefinition?.parentOperationDefinitionId ? logDefinition.name : ''),
      variety: log.variety || '',
      taskId: log.taskId,
      isSubmit: true,
    });
    if (openedFromLedger) {
      setShowHistoryModal(false);
    }
    setShowLog(true);
  };

  const closeEditAuthorization = () => {
    setShowEditAuthModal(false);
    setPendingEditLog(null);
    setEditAuthReason('');
    setEditAuthError('');
    if (operationEditorReturnTarget) {
      restoreLedgerTarget(operationEditorReturnTarget);
      setOperationEditorReturnTarget(null);
    }
  };

  const editAuthorizationModal = (
    <Modal visible={showEditAuthModal} transparent animationType="fade" onRequestClose={closeEditAuthorization}>
      <View style={s.qrOverlay}>
        <View style={{ width: width > 500 ? 460 : '92%', maxHeight: '85%', backgroundColor: '#FFFFFF', borderRadius: RADIUS.xl, padding: 18, alignItems: 'stretch', ...SHADOW.lg }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
              <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: '#EBF3FB', alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="shield-checkmark" size={20} color="#0B63B7" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 16, fontWeight: '700', color: COLORS.text }}>Authorize Amendment</Text>
                <Text style={{ fontSize: 11, color: COLORS.textMuted }}>Audit reason required</Text>
              </View>
            </View>
            <TouchableOpacity onPress={closeEditAuthorization} style={{ padding: 4 }}>
              <Ionicons name="close" size={24} color={COLORS.text} />
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={{ padding: SPACING.lg, gap: 16 }} keyboardShouldPersistTaps="handled">
            {pendingEditLog && (
              <View style={{ backgroundColor: '#F9FAF7', borderRadius: RADIUS.md, padding: 14, borderWidth: 1, borderColor: COLORS.border, gap: 4 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, flex: 1, marginRight: 12 }}>
                    {pendingEditLog.sraOperationId ? `[${pendingEditLog.sraOperationId}] ` : ''}{pendingEditLog.operationName || pendingEditLog.activity}
                  </Text>
                  <Text style={{ fontSize: 14, fontWeight: '800', color: COLORS.primary }}>
                    ₱{Number(pendingEditLog.totalCost != null ? pendingEditLog.totalCost : pendingEditLog.cost || 0).toLocaleString()}
                  </Text>
                </View>
                <Text style={{ fontSize: 12, color: COLORS.textSecondary }}>
                  {pendingEditLog.stageName || `Stage ${pendingEditLog.stageNumber || 1}`} · {pendingEditLog.date || pendingEditLog.period} · {pendingEditLog.hectares} Ha
                </Text>
              </View>
            )}

            <View style={{ backgroundColor: '#FFFBF0', borderRadius: RADIUS.md, padding: 12, borderWidth: 1, borderColor: '#FEF0D0', flexDirection: 'row', gap: 8, alignItems: 'center' }}>
              <Ionicons name="information-circle" size={18} color="#C97A00" />
              <Text style={{ fontSize: 12, color: '#8F5700', flex: 1 }}>
                Amendments are permanently logged to the SRA audit ledger.
              </Text>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={s.formLabel}>Reason for Amendment <Text style={{ color: COLORS.required }}>*</Text></Text>
              <TextInput
                multiline
                placeholder="State the reason (e.g. Receipt adjustment, headcount recount...)"
                placeholderTextColor={COLORS.textMuted}
                style={[s.formInput, { minHeight: 90, textAlignVertical: 'top' }]}
                value={editAuthReason}
                onChangeText={(value) => {
                  setEditAuthReason(value);
                  setEditAuthError('');
                }}
              />
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingVertical: 4 }}>
                {[
                  { label: 'Cost adjustment', value: 'Voucher / Receipt cost adjustment' },
                  { label: 'Headcount recount', value: 'Worker headcount recount' },
                  { label: 'Volume correction', value: 'Input volume / bags correction' },
                  { label: 'Typo fix', value: 'Date / Typo correction' },
                  { label: 'Supervisor review', value: 'Supervisor field audit review' }
                ].map(reason => (
                  <TouchableOpacity
                    key={reason.label}
                    onPress={() => {
                      setEditAuthReason(reason.value);
                      setEditAuthError('');
                    }}
                    style={{ backgroundColor: '#F0F6FC', paddingHorizontal: 12, paddingVertical: 8, borderRadius: RADIUS.full, borderWidth: 1, borderColor: '#CCE0F5' }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: '#0B63B7' }}>+ {reason.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {Boolean(editAuthError) && (
              <View style={{ backgroundColor: '#FFF5F5', padding: 10, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: '#FFD4D4', flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                <Ionicons name="alert-circle" size={16} color="#D9534F" />
                <Text style={{ fontSize: 12, color: '#D9534F', fontWeight: '600', flex: 1 }}>{editAuthError}</Text>
              </View>
            )}

            <View style={s.responsiveActionRow}>
              <TouchableOpacity style={s.cancelBtn} onPress={closeEditAuthorization}>
                <Text style={s.cancelBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[s.submitBtn, { backgroundColor: '#0B63B7' }]} onPress={handleConfirmEditAuth}>
                <Ionicons name="shield-checkmark-outline" size={18} color="#fff" />
                <Text style={s.submitBtnText}>Continue to Edit</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );

  const activeFieldId = (selectedField?.id || '').trim().toUpperCase();
  
  const visibleLogs = React.useMemo(() => {
    return cleanupDuplicateLogs(logs);
  }, [logs]);

  const isLogPastCycle = React.useCallback((l) => {
    return Boolean(l && l.status === 'ARCHIVED');
  }, []);

  const fieldLogs = React.useMemo(() => {
    return sortOperationsNewestFirst(visibleLogs
      .filter(l => {
        const logFId = (l.fieldId || '').trim().toUpperCase();
        return logFId === activeFieldId && l.status === 'ACTIVE' && !l.isDraft;
      }));
  }, [visibleLogs, activeFieldId, isLogPastCycle]);

  // This collection is used by both the main screen and the ledger's early-return view.
  // Keep it above that return so Hermes never evaluates an uninitialized binding.
  const scopedDrafts = React.useMemo(() => (
    activeRole === 'Farm Member' && selectedField?.id && Array.isArray(draftLogs)
      ? draftLogs.filter(draft => draft?.fieldId === safeField.id)
      : []
  ), [activeRole, selectedField?.id, safeField.id, draftLogs]);

  const pastLogs = archiveState.records;
  const { archiveCropYears, invalidArchiveCycles } = React.useMemo(() => {
    const accessibleArchiveFieldIds = new Set(accessibleFields.map(field => field.id));
    const authorizedArchiveCycles = cropCycles.filter(cycle => accessibleArchiveFieldIds.has(cycle.fieldId) && cycle.archivedReason !== 'CROP_YEAR_RESET');
    return { archiveCropYears: uniqueCropYears(authorizedArchiveCycles),
      invalidArchiveCycles: authorizedArchiveCycles.filter(cycle => !canonicalStoredCropYear(cycle.cropYear)) };
  }, [accessibleFields, dataRevision]);
  const orderedArchiveFields = React.useMemo(
    () => [...accessibleFields].sort((left, right) => String(left.id).localeCompare(String(right.id))),
    [accessibleFields]
  );

  const loadArchivePage = useCallback(async ({ append = false } = {}) => {
    if (append && archiveLoadMoreLockRef.current) return;
    if (append) archiveLoadMoreLockRef.current = true;
    const requestId = ++archiveRequestIdRef.current;
    setArchiveState(previous => ({
      ...previous,
      isLoading: !append,
      isLoadingMore: append,
      isCleared: false,
      error: append ? previous.error : null,
      loadMoreError: null,
      ...(append ? {} : { records: [], nextCursor: null, hasMore: false })
    }));
    try {
      const page = await fetchArchivedOperations({
        ...archiveFilters,
        cursor: append ? archiveState.nextCursor : null
      });
      if (requestId !== archiveRequestIdRef.current) return;
      setArchiveState(previous => ({
        ...previous,
        records: append ? appendUniqueArchiveRecords(previous.records, page.records) : page.records,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        isLoading: false,
        isLoadingMore: false,
        isCleared: false,
        error: null,
        loadMoreError: null
      }));
    } catch (error) {
      if (requestId !== archiveRequestIdRef.current) return;
      setArchiveState(previous => ({
        ...previous,
        isLoading: false,
        isLoadingMore: false,
        ...(append
          ? { loadMoreError: error.message || 'Unable to load more archived records.' }
          : { error: error.message || 'Unable to load archived records.' })
      }));
    } finally {
      if (append) archiveLoadMoreLockRef.current = false;
    }
  }, [archiveFilters, archiveState.nextCursor]);

  useEffect(() => {
    let active = true;

    if (!archivePreferenceScope) {
      setHydratedArchivePreferenceScope('');
      return () => { active = false; };
    }

    archiveRequestIdRef.current += 1;
    archiveLoadMoreLockRef.current = false;
    readArchiveClearViewPreference(archivePreferenceScope).then(isCleared => {
      if (!active) return;
      setArchiveState(previous => ({
        ...previous,
        records: [], nextCursor: null, hasMore: false,
        isLoading: false, isLoadingMore: false, isCleared, error: null, loadMoreError: null
      }));
      setHydratedArchivePreferenceScope(archivePreferenceScope);
    });

    return () => { active = false; };
  }, [archivePreferenceScope]);

  useEffect(() => {
    if (!showHistoryModal || logTab !== 'past') return;
    if (!archivePreferenceScope || hydratedArchivePreferenceScope !== archivePreferenceScope) return;
    if (archiveState.isCleared) return;
    loadArchivePage({ append: false });
  }, [showHistoryModal, logTab, archiveFilters, archivePreferenceScope, hydratedArchivePreferenceScope, logs]);

  const updateArchiveFilter = (key, value) => {
    setArchiveFilters(previous => ({ ...previous, [key]: value }));
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      if (archiveFilters.search !== archiveSearchDraft) {
        setArchiveFilters(previous => ({ ...previous, search: archiveSearchDraft }));
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [archiveSearchDraft]);

  const clearArchiveView = () => {
    void writeArchiveClearViewPreference(archivePreferenceScope, true);
    archiveRequestIdRef.current += 1;
    archiveLoadMoreLockRef.current = false;
    setArchiveState(previous => ({
      ...previous,
      records: [], nextCursor: null, hasMore: false,
      isLoading: false, isLoadingMore: false, isCleared: true, error: null, loadMoreError: null
    }));
  };

  const showArchiveRecords = async () => {
    await writeArchiveClearViewPreference(archivePreferenceScope, false);
    setArchiveState(previous => ({ ...previous, isCleared: false }));
    loadArchivePage({ append: false });
  };

  const allFarmSubmittedLogs = React.useMemo(() => {
    const permittedFieldIds = new Set(accessibleFields.map(field => field.id));
    return sortOperationsNewestFirst(visibleLogs
      .filter(l => l.status === 'ACTIVE' && !l.isDraft && permittedFieldIds.has(l.fieldId)));
  }, [visibleLogs, accessibleFields, isLogPastCycle]);

  const managerSubmittedLogs = React.useMemo(() => {
    if (managerLedgerScope === 'all') {
      return allFarmSubmittedLogs;
    }
    return fieldLogs;
  }, [managerLedgerScope, allFarmSubmittedLogs, fieldLogs]);

  const auditCoverageByOperationId = React.useMemo(
    () => operationAuditCoverage(auditReports),
    [dataRevision]
  );

  const unsynced = React.useMemo(() => {
    return accessibleFields.filter(f => !fieldSyncState(f).isSynced);
  }, [accessibleFields, synced]);

  // Dynamic calculations for month-level QR code compilation
  const { activeCycleLogs, uniqueFieldsCount, totalLogsCount, totalOperationalCost } = React.useMemo(() => {
    const acl = visibleLogs.filter(l => l.status === 'ACTIVE');
    const ufc = new Set(acl.map(l => l.fieldId)).size;
    const tlc = acl.length;
    const toc = acl.reduce((sum, l) => sum + (Number(l.cost) || 0), 0);
    return { activeCycleLogs: acl, uniqueFieldsCount: ufc, totalLogsCount: tlc, totalOperationalCost: toc };
  }, [visibleLogs]);

  const LOGS_PER_PAGE = 5;

  const renderCompactLogList = (baseList, isDraft = false, isManager = false, archiveMode = false) => {
    const effectiveBaseList = isDraft
      ? sortNewestFirst(baseList, ['createdAt', 'timestamp', 'date'])
      : sortOperationsNewestFirst(baseList);

    const filtered = archiveMode ? effectiveBaseList : effectiveBaseList.filter(log => {
      if (!isDraft && logCategoryFilter !== 'all') {
        const stageNum = parseInt(logCategoryFilter.replace('stage', ''), 10);
        const isMatch = (
          log.stageNumber === stageNum ||
          (log.taskId && log.taskId.toUpperCase() === `S${stageNum}`) ||
          (log.taskId && /^T\d+$/.test(log.taskId) && getOperationDefinition(`SRA-${String(Number(log.taskId.slice(1))).padStart(2, '0')}`)?.stageNumber === stageNum) ||
          (log.sraOperationId && getOperationDefinition(log.sraOperationId)?.stageNumber === stageNum) ||
          SRA_OPERATIONS_CATALOGUE.some(operation => (
            operation.stageNumber === stageNum &&
            operation.name.toLowerCase() === String(log.operationName || log.activity || '').trim().toLowerCase()
          ))
        );
        if (!isMatch) return false;
      }

      if (logSearch.trim()) {
        const q = logSearch.trim().toLowerCase();
        const matchAct = (log.activity || '').toLowerCase().includes(q);
        const matchDate = (log.date || log.period || '').toLowerCase().includes(q);
        const matchCost = (log.cost || '').toString().includes(q);
        const matchId = (log.id || '').toLowerCase().includes(q);
        const matchMat = (log.inputName || '').toLowerCase().includes(q);
        return matchAct || matchDate || matchCost || matchId || matchMat;
      }
      return true;
    });

    const isFiltering = !archiveMode && (logSearch.trim().length > 0 || (!isDraft && logCategoryFilter !== 'all'));
    const totalPages = Math.max(1, Math.ceil(filtered.length / LOGS_PER_PAGE));
    const currentPageClamped = Math.min(logCurrentPage, totalPages);
    const displayItems = archiveMode
      ? filtered
      : filtered.slice((currentPageClamped - 1) * LOGS_PER_PAGE, currentPageClamped * LOGS_PER_PAGE);

    return (
      <View style={{ gap: 8 }}>
        {/* Draft Selection & Action Toolbar (Theme-Aligned, Select-First) */}
        {isDraft && baseList.length > 0 && (
          !isDraftSelectMode ? (
            /* Normal Mode: Clean Section Title with "Select" Action Button (No Clear All looming above) */
            <View style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingVertical: 6,
              paddingHorizontal: 2,
              marginBottom: 2
            }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.primary }} />
                <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text }}>
                  {t('draft_ops_title', 'Draft Operations')} ({baseList.length})
                </Text>
              </View>

              <TouchableOpacity
                onPress={() => setIsDraftSelectMode(true)}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  backgroundColor: '#FFFFFF',
                  borderWidth: 1.5,
                  borderColor: COLORS.primary,
                  paddingHorizontal: 12,
                  paddingVertical: 5.5,
                  borderRadius: RADIUS.md,
                  ...SHADOW.card
                }}
                activeOpacity={0.7}
              >
                <Ionicons name="checkbox-outline" size={15} color={COLORS.primary} />
                <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.primary }}>
                  {t('btn_select_drafts', 'Select')}
                </Text>
              </TouchableOpacity>
            </View>
          ) : (
            /* Selection Mode: Theme Action Panel with Select All, Submit Selected, and Clear Options */
            <View style={{
              backgroundColor: '#FFFFFF',
              borderWidth: 1.5,
              borderColor: COLORS.primaryBorder,
              borderRadius: RADIUS.md,
              padding: 10,
              marginBottom: 4,
              gap: 8,
              ...SHADOW.card
            }}>
              {/* Row 1: Select All & Done Button */}
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <TouchableOpacity
                  onPress={() => {
                    if (selectedDraftIds.size === baseList.length) {
                      setSelectedDraftIds(new Set());
                    } else {
                      setSelectedDraftIds(new Set(baseList.map(d => d.id)));
                    }
                  }}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
                  activeOpacity={0.7}
                >
                  <Ionicons
                    name={selectedDraftIds.size === baseList.length ? "checkbox" : (selectedDraftIds.size > 0 ? "remove-circle" : "square-outline")}
                    size={20}
                    color={COLORS.primary}
                  />
                  <Text style={{ fontSize: 12.5, fontWeight: '800', color: COLORS.text }}>
                    {selectedDraftIds.size === baseList.length ? t('btn_deselect_all', 'Deselect All') : t('btn_select_all', 'Select All')}
                  </Text>
                  <Text style={{ fontSize: 11.5, fontWeight: '700', color: COLORS.primary }}>
                    ({selectedDraftIds.size} of {baseList.length} selected)
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => {
                    setIsDraftSelectMode(false);
                    setSelectedDraftIds(new Set());
                  }}
                  style={{
                    backgroundColor: '#F3F4F6',
                    paddingHorizontal: 12,
                    paddingVertical: 5,
                    borderRadius: RADIUS.sm
                  }}
                  activeOpacity={0.7}
                >
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.textSecondary }}>
                    {t('btn_done', 'Done')}
                  </Text>
                </TouchableOpacity>
              </View>

              {/* Row 2: Submit All Selected or Clear All / Clear Selected */}
              {selectedDraftIds.size > 0 ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 4, borderTopWidth: 1, borderTopColor: COLORS.border }}>
                  {/* Submit All / Submit Selected Button */}
                  <TouchableOpacity
                    onPress={submitSelectedDrafts}
                    disabled={isBatchSubmittingDrafts}
                    style={{
                      flex: 1.3,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      backgroundColor: COLORS.primary,
                      paddingVertical: 8.5,
                      borderRadius: RADIUS.sm,
                      opacity: isBatchSubmittingDrafts ? 0.65 : 1
                    }}
                    activeOpacity={0.8}
                  >
                    {isBatchSubmittingDrafts
                      ? <ActivityIndicator size="small" color="#fff" />
                      : <Ionicons name="paper-plane-outline" size={14} color="#fff" />}
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#fff' }}>
                      {isBatchSubmittingDrafts
                        ? `Submitting ${selectedDraftIds.size} Draft${selectedDraftIds.size === 1 ? '' : 's'}...`
                        : selectedDraftIds.size === baseList.length
                        ? `Submit All (${selectedDraftIds.size})`
                        : `Submit Selected (${selectedDraftIds.size})`}
                    </Text>
                  </TouchableOpacity>

                  {/* Clear All / Clear Selected Button */}
                  <TouchableOpacity
                    onPress={handleClearOrDeleteSelected}
                    style={{
                      flex: 1,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      backgroundColor: '#FFF5F5',
                      borderWidth: 1,
                      borderColor: '#FECACA',
                      paddingVertical: 8.5,
                      borderRadius: RADIUS.sm
                    }}
                    activeOpacity={0.8}
                  >
                    <Ionicons name="trash-outline" size={14} color="#DC2626" />
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#DC2626' }}>
                      {selectedDraftIds.size === baseList.length
                        ? `Clear All (${selectedDraftIds.size})`
                        : `Clear (${selectedDraftIds.size})`}
                    </Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <Text style={{ fontSize: 11, color: COLORS.textMuted, fontStyle: 'italic', textAlign: 'center', paddingVertical: 2 }}>
                  Tap draft cards below to select, or tap Select All
                </Text>
              )}
            </View>
          )
        )}

        {/* Search Bar */}
        {!archiveMode && <View style={s.logSearchBox}>
          <Ionicons name="search-outline" size={16} color={COLORS.textMuted} />
          <TextInput
            style={s.logSearchInput}
            placeholder={isDraft ? t('search_drafts_placeholder', "Search draft logs...") : t('search_logs_placeholder', "Search logs by activity, date, cost, materials...")}
            placeholderTextColor={COLORS.textMuted}
            value={logSearch}
            onChangeText={(t) => {
              setLogSearch(t);
              setLogCurrentPage(1);
            }}
          />
          {logSearch.length > 0 && (
            <TouchableOpacity onPress={() => { setLogSearch(''); setLogCurrentPage(1); }} style={{ padding: 4 }}>
              <Ionicons name="close-circle" size={16} color={COLORS.textMuted} />
            </TouchableOpacity>
          )}
        </View>}

        {/* Growth Stage Filter */}
        {!isDraft && !archiveMode && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 6, paddingVertical: 4, paddingHorizontal: 2, marginBottom: 8 }}
          >
            {[
              { id: 'all', label: t('cat_all', 'All Stages') },
              { id: 'stage1', label: `1. ${t('stage_1_short', 'Land Prep')}` },
              { id: 'stage2', label: `2. ${t('stage_2_short', 'Planting')}` },
              { id: 'stage3', label: `3. ${t('stage_3_short', 'Basal Fert')}` },
              { id: 'stage4', label: `4. ${t('stage_4_short', 'Cultivation')}` },
              { id: 'stage5', label: `5. ${t('stage_5_short', 'Maintenance')}` },
              { id: 'stage6', label: `6. ${t('stage_6_short', 'Harvest')}` },
            ].map(chip => {
              const isSelected = logCategoryFilter === chip.id;
              return (
                <TouchableOpacity
                  key={chip.id}
                  onPress={() => {
                    hapticFeedback.light();
                    setLogCategoryFilter(chip.id);
                    setLogCurrentPage(1);
                  }}
                  activeOpacity={0.65}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isSelected }}
                  style={{
                    flexDirection: 'row',
                    paddingHorizontal: 15,
                    paddingVertical: 8,
                    minHeight: 38,
                    borderRadius: RADIUS.full,
                    backgroundColor: isSelected ? COLORS.primary : '#FFFFFF',
                    borderWidth: 1.5,
                    borderColor: isSelected ? COLORS.primary : '#D4E2D0',
                    justifyContent: 'center',
                    alignItems: 'center',
                    shadowColor: isSelected ? COLORS.primary : '#000000',
                    shadowOffset: { width: 0, height: 1.5 },
                    shadowOpacity: isSelected ? 0.35 : 0.09,
                    shadowRadius: 2.5,
                    elevation: isSelected ? 3.5 : 2.5,
                  }}
                >
                  {isSelected ? (
                    <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center', marginRight: 6 }}>
                      <Ionicons name="checkmark" size={11} color={COLORS.primary} />
                    </View>
                  ) : (
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: '#A3BFA0', marginRight: 6 }} />
                  )}
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: isSelected ? '800' : '700',
                      color: isSelected ? '#FFFFFF' : COLORS.text,
                      includeFontPadding: false,
                      textAlignVertical: 'center',
                    }}
                  >
                    {chip.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        )}

        {/* Results summary when filtering */}
        {isFiltering && (
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 2, marginBottom: 2 }}>
            <Text style={{ fontSize: 11, color: COLORS.textMuted, fontWeight: '600' }}>
              Showing {filtered.length} of {baseList.length} logs
            </Text>
            <TouchableOpacity onPress={() => { setLogSearch(''); setLogCategoryFilter('all'); setLogCurrentPage(1); }}>
              <Text style={{ fontSize: 11, color: COLORS.primary, fontWeight: '700' }}>{t('btn_reset', 'Reset Filter')}</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Empty state */}
        {displayItems.length === 0 && (
          <View style={s.emptyCard}>
            <Ionicons name="document-text-outline" size={28} color={COLORS.border} />
            <Text style={s.emptyText}>{isFiltering ? t('no_matching_logs', 'No logs match your search or filter.') : (isDraft ? t('no_draft_logs', 'No draft logs.') : t('empty_logs', 'No operational logs recorded yet.'))}</Text>
          </View>
        )}

        {/* Simple Page-by-Page Pagination Controls (Prev / Page X of Y / Next) */}
        {!archiveMode && filtered.length > 0 && totalPages > 1 && (
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
            <TouchableOpacity
              disabled={currentPageClamped <= 1}
              onPress={() => setLogCurrentPage(p => Math.max(1, p - 1))}
              style={[{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff' }, currentPageClamped <= 1 && { opacity: 0.4 }]}
            >
              <Ionicons name="chevron-back" size={14} color={COLORS.text} />
              <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text }}>Prev</Text>
            </TouchableOpacity>

            <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.textSecondary }}>
              Page {currentPageClamped} of {totalPages}
            </Text>

            <TouchableOpacity
              disabled={currentPageClamped >= totalPages}
              onPress={() => setLogCurrentPage(p => Math.min(totalPages, p + 1))}
              style={[{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff' }, currentPageClamped >= totalPages && { opacity: 0.4 }]}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text }}>Next</Text>
              <Ionicons name="chevron-forward" size={14} color={COLORS.text} />
            </TouchableOpacity>
          </View>
        )}
        {/* Compact Expandable Item Rows using memoized component */}
        {displayItems.map((log, logIdx) => {
          const isExpanded = expandedLogId === log.id;
          const isSelected = selectedDraftIds.has(log.id);
          const isHighlighted = isDraft ? highlightedDraftIds.has(log.id) : highlightedSubmittedLogIds.has(log.id);
          const isNewlyAdded = Boolean((log.isNew || isHighlighted) && !viewedLogIds.has(log.id));

          return (
            <CompactLogItem
              key={log.id ? `${log.id}-${logIdx}` : `log-${logIdx}`}
              log={log}
              isDraft={isDraft}
              isSelectMode={isDraft && isDraftSelectMode}
              isSelected={isSelected}
              onToggleSelect={() => {
                setSelectedDraftIds(prev => {
                  const next = new Set(prev);
                  if (next.has(log.id)) next.delete(log.id);
                  else next.add(log.id);
                  return next;
                });
              }}
              isNewlyAdded={isNewlyAdded}
              isExpanded={isExpanded}
              onToggleExpand={() => {
                setExpandedLogId(isExpanded ? null : log.id);
                // Dismiss highlight automatically as soon as the user views/expands it
                setViewedLogIds(prev => new Set([...prev, log.id]));
                if (isDraft) {
                  setHighlightedDraftIds(prev => {
                    if (!prev.has(log.id)) return prev;
                    const next = new Set(prev);
                    next.delete(log.id);
                    return next;
                  });
                } else {
                  setHighlightedSubmittedLogIds(prev => {
                    if (!prev.has(log.id)) return prev;
                    const next = new Set(prev);
                    next.delete(log.id);
                    return next;
                  });
                }
              }}
              formatOperationName={formatOperationName}
              formatStageName={formatStageName}
              t={t}
              editDraft={editDraft}
              submitDraft={submitDraft}
              deleteDraft={deleteDraft}
              editSubmittedLog={editSubmittedLog}
              canEdit={isDraft || operationCapabilities.canEdit}
              onViewAuditTrail={(targetLog) => {
                if (showHistoryModal) {
                  setAuditTrailReturnTarget(ledgerReturnTarget());
                  setShowHistoryModal(false);
                }
                setActiveLogForAudit(targetLog);
                setShowLogAuditModal(true);
              }}
              cropYear={log.cropYearCycle || cropCycles.find(cycle => cycle.id === log.cycleId)?.cropYear}
              auditCoverage={isDraft ? null : auditCoverageByOperationId.get(String(log.id))}
              s={s}
            />
          );
        })}

        {/* Simple Page-by-Page Pagination Controls (Prev / Page X of Y / Next) */}
        {!archiveMode && filtered.length > 0 && totalPages > 1 && (
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: COLORS.border }}>
            <TouchableOpacity
              disabled={currentPageClamped <= 1}
              onPress={() => setLogCurrentPage(p => Math.max(1, p - 1))}
              style={[{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff' }, currentPageClamped <= 1 && { opacity: 0.4 }]}
            >
              <Ionicons name="chevron-back" size={14} color={COLORS.text} />
              <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text }}>Prev</Text>
            </TouchableOpacity>

            <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.textSecondary }}>
              Page {currentPageClamped} of {totalPages}
            </Text>

            <TouchableOpacity
              disabled={currentPageClamped >= totalPages}
              onPress={() => setLogCurrentPage(p => Math.min(totalPages, p + 1))}
              style={[{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff' }, currentPageClamped >= totalPages && { opacity: 0.4 }]}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text }}>Next</Text>
              <Ionicons name="chevron-forward" size={14} color={COLORS.text} />
            </TouchableOpacity>
          </View>
        )}
      </View>
    );
  };



  const SRA_TASK_KEY_MAP = {
    T1: 'task_t1',
    T2: 'task_t2',
    T3: 'task_t3',
    T4: 'task_t4',
    T5: 'task_t5',
    T6: 'task_t6',
    T7: 'task_t7',
    T8: 'task_t8',
    T9: 'task_t9',
    T10: 'task_t10',
    T11: 'task_t11',
    T12: 'task_t12',
    T13: 'task_t13',
    T14: 'task_t14',
  };

  const getTaskLabel = (task) => {
    if (task.id && SRA_TASK_KEY_MAP[task.id]) {
      return t(SRA_TASK_KEY_MAP[task.id], task.label);
    }
    return task.label;
  };

  const renderTimeline = () => {
    const currentStageNum = Number(safeField.stageNumber) || 1;
    const currentCycleRecord = cropCycles.find(cycle => cycle.id === safeField.currentCycleId);
    const closureRequest = currentCycleRecord?.closureRequest || null;
    const closurePending = closureRequest?.status === 'PENDING';
    const managerPendingCycleRequests = activeRole === 'Farm Manager'
      ? cropCycles
        .filter(cycle => cycle.status === 'ACTIVE' && cycle.closureRequest?.status === 'PENDING')
        .map(cycle => ({ cycle, field: accessibleFields.find(field => field.id === cycle.fieldId) }))
        .filter(item => Boolean(item.field))
      : [];
    const selectedPendingCycleCount = managerPendingCycleRequests
      .filter(item => selectedCycleClosureIds.has(item.cycle.id)).length;
    const allPendingCyclesSelected = managerPendingCycleRequests.length > 0
      && selectedPendingCycleCount === managerPendingCycleRequests.length;
    const isCompletedStage = (safeField.stage || '').toLowerCase().includes('complete');
    // Cycle is complete ONLY when on Stage 6 AND explicitly marked completed
    const isFullyCompleted = currentStageNum >= 6 && (
      safeField.isCompleted === true ||
      isCompletedStage
    );
    const rawTasks = getFieldStages(safeField.id);

    // Dynamic Crop Cycle Progress % across the 6 stages (Accommodates custom operations)
    const completedStagesWeight = isFullyCompleted ? 6 : Math.max(0, currentStageNum - 1);
    let activeStageFraction = 0;
    if (!isFullyCompleted) {
      const activeStagePlanned = getFieldCustomOperations(safeField.id, currentStageNum);
      if (activeStagePlanned.length > 0) {
        const activeStageLogs = operationLogs.filter(l => 
          l.fieldId === safeField.id && 
          (l.stageNumber === currentStageNum || l.taskId === `S${currentStageNum}`) && 
          !isLogPastCycle(l)
        );
        const distinctLogged = new Set(activeStageLogs.map(l => l.sraOperationId || l.activity || l.operationName)).size;
        activeStageFraction = Math.min(1, distinctLogged / activeStagePlanned.length);
      }
    }

    const cycleProgressPercent = isFullyCompleted 
      ? 100 
      : Math.min(100, Math.max(0, Math.round(((completedStagesWeight + activeStageFraction) / 6) * 100)));

    const activeStage = isFullyCompleted 
      ? null 
      : (rawTasks.find(t => (t.stageNumber || 1) === currentStageNum) || rawTasks[0]);
    const displayStageNum = isFullyCompleted ? rawTasks.length : currentStageNum;

    const isSupervisoryViewOnly = activeRole === 'Farm Manager' && operationCapabilities.requiresTakeover;

    return (
      <View style={{ marginBottom: SPACING.md }}>
        {/* Section Header */}
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, marginRight: 6 }}>
            <Ionicons name="git-network-outline" size={18} color={COLORS.primary} />
            <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.5, flexShrink: 1 }}>
              {t('field_growth_stages_title', 'Field Growth Stages')}
            </Text>
          </View>
          <View style={{ backgroundColor: '#F0F8EC', paddingHorizontal: 8, paddingVertical: 4, borderRadius: RADIUS.xs, flexShrink: 0 }}>
            <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.primary }}>
              {displayStageNum} / {rawTasks.length} Stages ({cycleProgressPercent}%)
            </Text>
          </View>
        </View>

        {activeRole === 'Farm Manager' && managerPendingCycleRequests.length > 0 && (
          <View style={{ marginBottom: 12, backgroundColor: '#FFF7ED', borderWidth: 1.5, borderColor: '#FDBA74', padding: 12, borderRadius: RADIUS.md, gap: 10 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: '#9A3412', fontSize: 13, fontWeight: '900' }}>New Cycle Requests</Text>
                <Text style={{ color: COLORS.textSecondary, fontSize: 11, marginTop: 2 }}>Select specific fields or approve all compiled fields together.</Text>
              </View>
              <TouchableOpacity
                disabled={isStartingCycle}
                onPress={() => setSelectedCycleClosureIds(
                  allPendingCyclesSelected
                    ? new Set()
                    : new Set(managerPendingCycleRequests.map(item => item.cycle.id))
                )}
                style={{ paddingHorizontal: 10, paddingVertical: 7, backgroundColor: '#fff', borderWidth: 1, borderColor: '#FDBA74', borderRadius: RADIUS.sm }}
              >
                <Text style={{ color: '#9A3412', fontSize: 11, fontWeight: '800' }}>{allPendingCyclesSelected ? 'Clear' : 'Select All'}</Text>
              </TouchableOpacity>
            </View>

            {managerPendingCycleRequests.map(item => {
              const selected = selectedCycleClosureIds.has(item.cycle.id);
              return (
                <TouchableOpacity
                  key={item.cycle.id}
                  disabled={isStartingCycle}
                  onPress={() => setSelectedCycleClosureIds(current => {
                    const next = new Set(current);
                    if (next.has(item.cycle.id)) next.delete(item.cycle.id);
                    else next.add(item.cycle.id);
                    return next;
                  })}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: '#fff', borderWidth: 1, borderColor: selected ? COLORS.primary : COLORS.border, borderRadius: RADIUS.sm, padding: 10 }}
                >
                  <Ionicons name={selected ? 'checkbox' : 'square-outline'} size={21} color={selected ? COLORS.primary : COLORS.textMuted} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: COLORS.text, fontWeight: '900', fontSize: 12 }}>Field {item.field.id}</Text>
                    <Text style={{ color: COLORS.textSecondary, fontSize: 10.5, marginTop: 1 }}>{item.field.memberName || item.cycle.closureRequest.requestedByName || 'Farm Member'} · {formatCropYearDisplay(item.cycle.cropYear)}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}

            <TouchableOpacity
              disabled={!selectedPendingCycleCount || isStartingCycle}
              onPress={() => Alert.alert(
                'Approve Selected Fields?',
                `The server will check audit coverage separately for ${selectedPendingCycleCount} selected field${selectedPendingCycleCount === 1 ? '' : 's'}. Fields with missing compilation will remain pending.`,
                [
                  { text: 'Cancel', style: 'cancel' },
                  { text: 'Approve Selected', onPress: () => handleApproveSelectedCycleRequests(managerPendingCycleRequests) }
                ]
              )}
              style={{ backgroundColor: COLORS.primary, paddingVertical: 11, borderRadius: RADIUS.md, alignItems: 'center', opacity: !selectedPendingCycleCount || isStartingCycle ? 0.55 : 1 }}
            >
              {isStartingCycle
                ? <ActivityIndicator size="small" color="#fff" />
                : <Text style={{ color: '#fff', fontWeight: '900', fontSize: 12 }}>Approve Selected ({selectedPendingCycleCount})</Text>}
            </TouchableOpacity>
          </View>
        )}

        {/* Main Growth Stages Card */}
        <View style={[s.fieldCard, { padding: SPACING.md, gap: 12 }]}>
          {/* Active Stage Indicator Header */}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#F8FAF5', padding: 12, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border }}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.primary, textTransform: 'uppercase' }}>{t('current_field_stage_title', 'Current Field Stage')}</Text>
              <Text style={{ fontSize: 15, fontWeight: '900', color: COLORS.text, marginTop: 2 }}>
                {isFullyCompleted 
                  ? 'Harvesting & Milling (Completed)' 
                  : (formatStageName ? formatStageName(activeStage?.name || safeField.stage) : (activeStage?.name || safeField.stage))}
              </Text>
              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary, marginTop: 1 }}>
                {isFullyCompleted 
                  ? 'All 6 stages complete · Ready to renew crop year' 
                  : `${formatPhaseMonth ? formatPhaseMonth(activeStage?.monthRange || 'Month 1–2') : (activeStage?.monthRange || 'Month 1–2')} · ${t('tap_active_stage_hint', 'Tap active stage below to log operations')}`}
              </Text>
            </View>
          </View>

          {/* Visual Progress Bar */}
          <View style={{ height: 6, backgroundColor: '#E5E7EB', borderRadius: 3, overflow: 'hidden' }}>
            <View style={{ width: `${cycleProgressPercent}%`, height: '100%', backgroundColor: COLORS.primary, borderRadius: 3 }} />
          </View>

          {/* 6 Growth Stages — Only current stage is active */}
          <View style={{ gap: 8 }}>
            {rawTasks.map((task, i) => {
              const stageNum = task.stageNumber || (i + 1);
              const isPastDone = isFullyCompleted || stageNum < currentStageNum;
              const isCurrentActive = !isFullyCompleted && stageNum === currentStageNum;
              const isNextStage = !isFullyCompleted && stageNum === currentStageNum + 1;
              const isFutureStage = !isFullyCompleted && stageNum > currentStageNum;
              const stageCardKey = `${safeField.id}:${stageNum}`;
              const isStageExpanded = expandedStageCards[stageCardKey] ?? isCurrentActive;
              const canRecordStage = (isCurrentActive || isPastDone) && !isSupervisoryViewOnly;
              const canCompleteStage = isCurrentActive && !isSupervisoryViewOnly;

              return (
                <View
                  key={task.id || i}
                  style={[
                    { borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff', overflow: 'hidden' },
                    isCurrentActive && { borderColor: COLORS.primary, backgroundColor: '#FFFFFF' },
                    isPastDone && { borderColor: '#E8F5E8' }
                  ]}
                >
                  <TouchableOpacity
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 }}
                    onPress={() => {
                      setExpandedStageCards(previous => ({
                        ...previous,
                        [stageCardKey]: !(previous[stageCardKey] ?? isCurrentActive)
                      }));
                    }}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: isStageExpanded }}
                    accessibilityLabel={`${isStageExpanded ? 'Collapse' : 'Expand'} stage ${stageNum}`}
                  >
                    {/* Stage Number Badge */}
                    <View style={{
                      width: 32,
                      height: 32,
                      borderRadius: 16,
                      backgroundColor: isPastDone ? COLORS.success : isCurrentActive ? COLORS.primary : isNextStage ? '#E2EED9' : '#E5E7EB',
                      justifyContent: 'center',
                      alignItems: 'center',
                      flexShrink: 0
                    }}>
                      {isPastDone ? (
                        <Ionicons name="checkmark" size={18} color="#fff" />
                      ) : isCurrentActive ? (
                        <Ionicons name="play" size={14} color="#fff" style={{ marginLeft: 2 }} />
                      ) : (
                        <Text style={{ fontSize: 13, fontWeight: '800', color: isNextStage ? COLORS.primary : '#6B7280' }}>{task.stageNumber || i + 1}</Text>
                      )}
                    </View>

                    {/* Stage Details */}
                    <View style={{ flex: 1, minWidth: 0, justifyContent: 'center' }}>
                      <Text style={{
                        fontSize: isCurrentActive ? 14 : 13,
                        fontWeight: isCurrentActive ? '900' : isPastDone ? '700' : '600',
                        color: isCurrentActive ? COLORS.primary : isPastDone ? COLORS.text : COLORS.textMuted,
                        lineHeight: 18
                      }}>
                        {formatStageName ? formatStageName(task.name || task.label) : `Stage ${task.stageNumber || i + 1}: ${task.name || task.label}`}
                      </Text>

                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 3 }}>
                        <View style={{ backgroundColor: isCurrentActive ? '#E2EED9' : '#F3F4F6', paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                          <Text style={{ fontSize: 10, fontWeight: '800', color: isCurrentActive ? COLORS.primary : COLORS.textSecondary }}>
                            {formatPhaseMonth ? formatPhaseMonth(task.monthRange || `Month ${task.month || i + 1}`) : (task.monthRange || `Month ${task.month || i + 1}`)}
                          </Text>
                        </View>
                        <Text style={{ fontSize: 11, color: isPastDone ? COLORS.success : isCurrentActive ? COLORS.textSecondary : isNextStage ? COLORS.primary : COLORS.textMuted, flex: 1 }}>
                          {isPastDone ? t('status_completed', 'Completed') : (isCurrentActive ? 'Active Stage · Tap to show or hide operations' : isNextStage ? 'Next Stage · Tap to view operations' : 'Upcoming Stage · Tap to view operations')}
                        </Text>
                      </View>
                    </View>

                    <Ionicons name={isStageExpanded ? 'chevron-up' : 'chevron-down'} size={18} color={isCurrentActive ? COLORS.primary : COLORS.textSecondary} />
                  </TouchableOpacity>

                  {/* Active Stage Expanded Action Box with Nested Operations */}
                  {isStageExpanded && isCurrentActive && isSupervisoryViewOnly && (
                    <View style={{ backgroundColor: '#FFFBEB', borderTopWidth: 1, borderTopColor: '#FEF0D0', padding: 12, gap: 8 }}>
                      <Text style={{ fontSize: 12, color: '#8F5700', fontWeight: '700' }}>
                        View only. Authorize Manager Takeover to create or edit operations on this member field.
                      </Text>
                      <TouchableOpacity style={{ alignSelf: 'flex-start', backgroundColor: COLORS.primary, paddingHorizontal: 12, paddingVertical: 8, borderRadius: RADIUS.sm }} onPress={handleInitiateTakeOver}>
                        <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>Manager Takeover</Text>
                      </TouchableOpacity>
                    </View>
                  )}

                  {isStageExpanded && (
                    <View style={{ backgroundColor: '#F8FAF5', borderTopWidth: 1, borderTopColor: '#E4EEE1', padding: 12, gap: 10 }}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.primary, textTransform: 'uppercase' }}>
                          {t('operations_in_stage', 'Operations in Stage')} {task.stageNumber || i + 1}
                        </Text>
                      </View>

                      {!isCurrentActive && (
                        <Text style={{ fontSize: 11.5, lineHeight: 17, color: COLORS.textSecondary }}>
                          {isPastDone
                            ? 'Review this completed stage or record additional work as a supplemental entry.'
                            : 'This upcoming stage is available for planning and review. Record work after it becomes the active stage.'}
                        </Text>
                      )}

                      {/* List of distinct operations under this stage (Customized by member or SRA default) */}
                      <View style={{ gap: 6 }}>
                        {!isSupervisoryViewOnly && <TouchableOpacity
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 7,
                            backgroundColor: isFutureStage ? '#F3F4F6' : COLORS.primaryBg,
                            borderWidth: 1.5,
                            borderColor: isFutureStage ? COLORS.border : COLORS.primary,
                            borderStyle: 'dashed',
                            borderRadius: RADIUS.md,
                            paddingVertical: 12,
                            marginBottom: 4
                          }}
                          onPress={() => {
                            if (isFutureStage) {
                              blockFutureStageEntry(task);
                              return;
                            }
                            if (isPastDone) {
                              Alert.alert(
                                'Completed Stage',
                                `Stage ${task.stageNumber || i + 1} is already completed. Any additional work recorded here will be saved as a Supplemental Entry and will not change stage progress.`,
                                [
                                  { text: 'Cancel', style: 'cancel' },
                                  { text: 'Continue as Supplemental', onPress: () => openCustomOperationLog(task, { isSupplemental: true }) }
                                ]
                              );
                              return;
                            }
                            openCustomOperationLog(task);
                          }}
                          activeOpacity={0.8}
                        >
                          <Ionicons name={isFutureStage ? 'lock-closed-outline' : 'add-circle-outline'} size={18} color={isFutureStage ? COLORS.textMuted : COLORS.primary} />
                          <View>
                            <Text style={{ fontSize: 13, fontWeight: '900', color: isFutureStage ? COLORS.textMuted : COLORS.primary }}>Custom Operation</Text>
                            <Text style={{ fontSize: 10.5, color: COLORS.textSecondary }}>{isFutureStage ? 'Complete earlier stages to unlock entry' : 'Enter your own activity and cost'}</Text>
                          </View>
                        </TouchableOpacity>}

                        {getFieldCustomOperations(safeField.id, task.stageNumber || i + 1).map(op => {
                          const opCostPerHa = (op.subItems || []).reduce((sum, si) => sum + (si.qty * si.unitCost), 0) || op.costPerHa || 0;
                          const matchingLogs = fieldLogs.filter(l => 
                            (l.operationName === op.name || l.sraOperationId === op.id || l.activity === op.name) && 
                            (l.stageNumber === (task.stageNumber || i + 1) || l.taskId === task.id || l.taskId === `S${task.stageNumber || i + 1}`) && 
                            !isLogPastCycle(l)
                          );
                          const isOpLogged = matchingLogs.length > 0;
                          const hasUnsyncedLog = isOpLogged && matchingLogs.some(l => l.isOffline === true || l.synced === false || l.cloudQueueStatus === 'offline_queued');
                          const isFullySyncedLog = isOpLogged && !hasUnsyncedLog;

                          return (
                            <TouchableOpacity
                              key={op.id}
                              disabled={isSupervisoryViewOnly}
                              style={{
                                flexDirection: 'row',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                backgroundColor: isFullySyncedLog ? '#F4FAF0' : (hasUnsyncedLog ? '#FFFBF0' : '#fff'),
                                padding: 12,
                                borderRadius: RADIUS.md,
                                borderWidth: 1,
                                borderColor: isFullySyncedLog ? '#C0D9A8' : (hasUnsyncedLog ? '#FEF0D0' : '#E5E7EB'),
                                ...SHADOW.card
                              }}
                              onPress={() => {
                                if (isFutureStage) {
                                  blockFutureStageEntry(task);
                                  return;
                                }
                                if (!canRecordStage) return;
                                if (checkTakeOverRequired('record stage work or log operations')) return;
                                if (isOpLogged) {
                                  Alert.alert(
                                    isPastDone ? 'Completed Stage' : (hasUnsyncedLog ? 'Queued Offline Entry' : 'Log Additional Entry'),
                                    isPastDone
                                      ? `Stage ${task.stageNumber || i + 1} is already completed. This additional "${op.name}" record will be submitted as a Supplemental Entry and will not change stage progress.`
                                      : hasUnsyncedLog
                                      ? `"${op.name}" is stored locally on this device and waiting to sync. Would you like to record an additional entry or repeat pass?`
                                      : `"${op.name}" has already been recorded for this stage. Would you like to record an additional entry or repeat pass?`,
                                    [
                                      { text: 'Cancel', style: 'cancel' },
                                      { text: isPastDone ? 'Continue as Supplemental' : 'Yes, Log Again', onPress: () => openOperationLog(task, op.id, null, { isSupplemental: isPastDone }) }
                                    ]
                                  );
                                } else if (isPastDone) {
                                  Alert.alert(
                                    'Completed Stage',
                                    `Stage ${task.stageNumber || i + 1} is already completed. "${op.name}" will be submitted as a Supplemental Entry and will not change stage progress.`,
                                    [
                                      { text: 'Cancel', style: 'cancel' },
                                      { text: 'Continue as Supplemental', onPress: () => openOperationLog(task, op.id, null, { isSupplemental: true }) }
                                    ]
                                  );
                                } else {
                                  openOperationLog(task, op.id);
                                }
                              }}
                              activeOpacity={isSupervisoryViewOnly ? 1 : 0.8}
                            >
                              <View style={{ flex: 1, paddingRight: 8 }}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <View style={{ backgroundColor: COLORS.primaryBg, paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                                    <Text style={{ fontSize: 10.5, fontWeight: '900', color: COLORS.primary }}>{op.id}</Text>
                                  </View>
                                  {isFullySyncedLog && (
                                    <View style={{ backgroundColor: '#E8F5E8', paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                                      <Text style={{ fontSize: 9.5, fontWeight: '900', color: '#15803D' }}>{t('recorded_badge', 'RECORDED')}</Text>
                                    </View>
                                  )}
                                  {hasUnsyncedLog && (
                                    <View style={{ backgroundColor: '#FEF3C7', paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                                      <Text style={{ fontSize: 9.5, fontWeight: '900', color: '#B45309' }}>{t('sync_status_pending', 'QUEUED OFFLINE')}</Text>
                                    </View>
                                  )}
                                  <Text style={{ fontSize: 13.5, fontWeight: '800', color: COLORS.text, flexShrink: 1 }}>
                                    {formatOperationName ? formatOperationName(op.name) : op.name}
                                  </Text>
                                </View>
                                <Text style={{ fontSize: 11.5, color: COLORS.textSecondary, marginTop: 3 }}>
                                  ₱ {Number(opCostPerHa).toLocaleString()} / ha {(op.isGroup || (op.subItems && op.subItems.length > 1)) ? `· ${op.subItems?.length || 0} Child Item${op.subItems?.length !== 1 ? 's' : ''}` : `· Direct Input`}
                                </Text>
                              </View>
                              <View
                                style={{
                                  width: 38,
                                  height: 38,
                                  borderRadius: RADIUS.sm,
                                  backgroundColor: isFutureStage ? '#E5E7EB' : (isFullySyncedLog ? '#E2EED9' : (hasUnsyncedLog ? '#FEF3C7' : COLORS.primary)),
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  borderWidth: isOpLogged ? 1.5 : 0,
                                  borderColor: isFullySyncedLog ? COLORS.primary : '#D97706',
                                  flexShrink: 0
                                }}
                              >
                                <Ionicons
                                  name={isFutureStage ? 'lock-closed-outline' : (hasUnsyncedLog ? "cloud-offline-outline" : (isFullySyncedLog ? "repeat-outline" : "create-outline"))}
                                  size={20}
                                  color={isFutureStage ? COLORS.textMuted : (isFullySyncedLog ? COLORS.primary : (hasUnsyncedLog ? '#B45309' : '#fff'))}
                                />
                              </View>
                            </TouchableOpacity>
                          );
                        })}

                        {/* Manual Complete Stage Button */}
                        {canCompleteStage && <TouchableOpacity
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 6,
                            backgroundColor: COLORS.primary,
                            borderRadius: RADIUS.md,
                            paddingVertical: 14,
                            marginTop: 6,
                            opacity: stageActionId ? 0.65 : 1
                          }}
                          disabled={Boolean(stageActionId)}
                          onPress={() => {
                            if (checkTakeOverRequired('complete stages or update Crop Year Cycle progress')) return;
                            const stageNum = task.stageNumber || i + 1;
                            const stageDrafts = draftLogs.filter(d => 
                              (d.fieldId || '').trim().toUpperCase() === (safeField.id || '').trim().toUpperCase() && 
                              (d.stageNumber === stageNum || d.taskId === task.id)
                            );
                            const stageRecordedOps = fieldLogs.filter(l => 
                              l.stageNumber === stageNum || l.taskId === task.id
                            );

                            if (stageRecordedOps.length === 0) {
                              Alert.alert(
                                t('no_ops_warn_title', 'No Operations Recorded'),
                                `${t('no_ops_warn_desc', 'No operations have been recorded yet for Stage')} ${stageNum}: "${task.name || task.label}".\n\n${t('no_ops_warn_consequence', 'Marking this stage as complete will advance your sugarcane plot without any activity or cost records for this stage.')}${stageDrafts.length > 0 ? `\n\n${t('no_ops_drafts_discard_note', `Note: ${stageDrafts.length} unsubmitted draft(s) will also be discarded.`)}` : ''}\n\n${t('no_ops_warn_confirm', 'Are you sure you want to mark this stage as complete?')}`,
                                [
                                  { text: t('btn_keep_active', 'Keep Active'), style: 'cancel' },
                                  {
                                    text: t('btn_complete_without_ops', 'Yes, Complete Without Ops'),
                                    style: 'destructive',
                                    onPress: () => toggleTaskStatus(task.id, true)
                                  }
                                ]
                              );
                            } else if (stageDrafts.length > 0) {
                              Alert.alert(
                                t('unsubmitted_drafts_detected_title', 'Unsubmitted Drafts Detected'),
                                `${t('unsubmitted_drafts_detected_msg', 'You have')} ${stageDrafts.length} ${t('unsubmitted_drafts_detected_count', 'unsubmitted draft(s) for Stage')} ${stageNum}: "${task.name || task.label}".\n\n${t('unsubmitted_drafts_discard_msg', 'Marking this stage as finished will discard these drafts. Would you like to mark this stage as finish?')}`,
                                [
                                  { text: t('keep_drafts_btn', 'Keep Drafts & Review'), style: 'cancel' },
                                  {
                                    text: t('discard_drafts_complete_btn', 'Yes, Discard Drafts & Complete'),
                                    style: 'destructive',
                                    onPress: () => toggleTaskStatus(task.id, true)
                                  }
                                ]
                              );
                            } else {
                              Alert.alert(
                                t('complete_stage_title', 'Complete Stage'),
                                `${t('complete_stage_msg', 'Are you finished with all operations in Stage')} ${stageNum}: "${task.name || task.label}"? (${stageRecordedOps.length} ${stageRecordedOps.length === 1 ? t('operation_word', 'operation') : t('operations_word', 'operations')} ${t('recorded_word', 'recorded')}).`,
                                [
                                  { text: t('btn_keep_active', 'Keep Active'), style: 'cancel' },
                                  { text: t('yes_complete_stage', 'Yes, Complete Stage'), onPress: () => toggleTaskStatus(task.id, true) }
                                ]
                              );
                            }
                          }}
                        >
                          {stageActionId === String(task.id)
                            ? <ActivityIndicator size="small" color="#fff" />
                            : <Ionicons name="checkmark-circle-outline" size={18} color="#fff" />}
                          <Text style={{ color: '#fff', fontSize: 13, fontWeight: '800' }}>
                            {stageActionId === String(task.id) ? 'Completing Stage...' : `Mark Stage ${task.stageNumber || i + 1} as Complete`}
                          </Text>
                        </TouchableOpacity>}
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
          </View>

          {isFullyCompleted && activeRole === 'Farm Member' && !closurePending && (
            <TouchableOpacity
              disabled={isStartingCycle}
              style={{ marginTop: 8, backgroundColor: COLORS.primary, paddingVertical: 14, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6, opacity: isStartingCycle ? 0.65 : 1 }}
              onPress={() => {
                Alert.alert(
                  'Request New Crop Year Cycle',
                  'Send this completed field to the Farm Manager? Operations will be locked while the manager compiles the records and reviews the request.',
                  [
                    { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
                    {
                      text: 'Send Request',
                      style: 'default',
                      onPress: () => handleStartNewCycle(safeField.id)
                    }
                  ]
                );
              }}
            >
              {isStartingCycle ? <ActivityIndicator size="small" color="#fff" /> : <Ionicons name="refresh" size={16} color="#fff" />}
              <Text style={{ color: '#fff', fontSize: 13.5, fontWeight: '800' }}>{isStartingCycle ? 'Sending Request...' : 'Request New Crop Year Cycle'}</Text>
            </TouchableOpacity>
          )}

          {isFullyCompleted && activeRole === 'Farm Member' && closurePending && (
            <View style={{ marginTop: 8, backgroundColor: '#FFF7ED', borderWidth: 1.5, borderColor: '#FDBA74', paddingVertical: 13, paddingHorizontal: 16, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
              <Ionicons name="time-outline" size={19} color="#C2410C" />
              <Text style={{ color: '#9A3412', fontSize: 13, fontWeight: '800', flex: 1 }}>
                Awaiting Farm Manager compilation and approval
              </Text>
            </View>
          )}

          {isFullyCompleted && activeRole === 'Farm Manager' && closurePending && (
            <View style={{ marginTop: 8, backgroundColor: '#FFF7ED', borderWidth: 1.5, borderColor: '#FDBA74', padding: 13, borderRadius: RADIUS.md, gap: 10 }}>
              <Text style={{ color: '#9A3412', fontSize: 13, fontWeight: '900' }}>New Cycle Approval Requested</Text>
              <Text style={{ color: COLORS.textSecondary, fontSize: 11.5 }}>
                Compile every outstanding operation for this field first. The server will prevent approval if any submitted record is still uncompiled.
              </Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <TouchableOpacity
                  disabled={isStartingCycle}
                  onPress={() => Alert.alert(
                    'Approve and Start New Cycle?',
                    'The server will verify that every submitted operation is compiled before closing the current cycle.',
                    [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Approve & Start', onPress: () => handleApproveCycleRequest(safeField.id) }
                    ]
                  )}
                  style={{ flex: 1, backgroundColor: COLORS.primary, paddingVertical: 11, borderRadius: RADIUS.md, alignItems: 'center', opacity: isStartingCycle ? 0.65 : 1 }}
                >
                  <Text style={{ color: '#fff', fontWeight: '800', fontSize: 12 }}>{isStartingCycle ? 'Checking...' : 'Approve & Start'}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  disabled={isStartingCycle}
                  onPress={() => handleRejectCycleRequest(safeField.id)}
                  style={{ flex: 1, backgroundColor: '#fff', borderWidth: 1, borderColor: '#DC2626', paddingVertical: 11, borderRadius: RADIUS.md, alignItems: 'center' }}
                >
                  <Text style={{ color: '#B91C1C', fontWeight: '800', fontSize: 12 }}>Reject</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {isFullyCompleted && activeRole === 'Farm Manager' && !closurePending && (
            <View style={{ marginTop: 8, backgroundColor: '#F0FDF4', borderWidth: 1.5, borderColor: '#C0D9A8', paddingVertical: 13, paddingHorizontal: 16, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}>
              <Ionicons name="checkmark-circle" size={19} color="#16A34A" />
              <Text style={{ color: '#166534', fontSize: 13, fontWeight: '800' }}>
                Crop Year Cycle Completed (Awaiting Farm Member Request)
              </Text>
            </View>
          )}
        </View>
      </View>
    );
  };

  // Match hardware Back to the visible local sub-screen, including the editor's
  // existing unsaved-work confirmation. Native Modal handles its own Back.
  const localBackAction = useRef(null);
  localBackAction.current = () => {
    if (showHistoryModal) { handleCloseHistoryModal(); return true; }
    if (showLog) { closeLog(); return true; }
    if (showCropYearCompilation) return false;
    if (showAuditHistoryModal) { setShowAuditHistoryModal(false); return true; }
    if (showFieldsModal) { setShowFieldsModal(false); setFieldSearch(''); return true; }
    if (showLogAuditModal) { closeLogAuditTrail(); return true; }
    if (showManagerAssignModal) { setShowOwnerDropdown(false); setShowManagerAssignModal(false); return true; }
    if (showPendingModal) { setShowPendingModal(false); return true; }
    if (showCycleModal) { if (!isStartingCycle) setShowCycleModal(false); return true; }
    if (showStageEditor) { setShowStageEditor(false); return true; }
    return false;
  };
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => localBackAction.current?.() || false);
    return () => subscription.remove();
  }, []));

  // ── In-App Sub-Screen: Field Activity & Operational Ledger ──
  if (showHistoryModal) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title={
            activeRole === 'SRA Admin'
              ? 'District audits'
              : activeRole === 'Farm Manager'
              ? 'Farm ledger'
              : t('ledger_title', 'Field History & Ledger')
          }
          subtitle={
            activeRole === 'SRA Admin'
              ? (session?.district || session?.location || t('sra_oversight_scope_sub', 'SRA regulatory oversight scope'))
              : activeRole === 'Farm Manager'
              ? (managerLedgerScope === 'all'
                ? `${targetFarm} · All Plots (${accessibleFields.length} Plots)`
                : `${safeField.id} (${safeField.ha || 0} Ha) · ${resolveFieldMember(safeField)} · ${resolveFieldBlockFarm(safeField)}`)
              : `${t('my_field', 'Field')} ${safeField.id} · ${safeField.member}`
          }
          onBackPress={handleCloseHistoryModal}
        />
        {/* Streamlined Summary Banner */}
          {(() => {
            const submittedTotalCost = fieldLogs.reduce((sum, l) => sum + Number(l.cost || 0), 0);
            const draftsTotalCost = scopedDrafts.reduce((sum, d) => sum + Number(d.cost || 0), 0);
            const pastTotalCost = pastLogs.reduce((sum, l) => sum + Number(l.cost || 0), 0);

            let statCostLabel = t('stat_total_cost', 'Total Recorded Cost');
            let statCostValue = `₱${Number(submittedTotalCost || 0).toLocaleString()}`;
            let statCostColor = COLORS.primary;
            let statCountLabel = t('stat_records', 'Submitted Records');
            let statCountValue = `${fieldLogs.length} Records`;

            if (activeRole === 'Farm Manager') {
              if (logTab === 'submitted') {
                const managerCost = managerSubmittedLogs.reduce((sum, l) => sum + Number(l.cost || l.totalCost || 0), 0);
                const managerAmendedCount = managerSubmittedLogs.filter(l => Array.isArray(l.amendments) && l.amendments.length > 0).length;
                statCostLabel = managerLedgerScope === 'all' ? t('stat_total_cost', 'Total Cost') : `${selectedField?.id || 'Plot'} Cost`;
                statCostValue = `₱${Number(managerCost || 0).toLocaleString()}`;
                statCostColor = COLORS.primary;
                statCountLabel = managerLedgerScope === 'all' ? t('farm_operations_lbl', 'Farm Operations') : `${selectedField?.id || 'Plot'} Operations`;
                statCountValue = `${managerSubmittedLogs.length} Logs${managerAmendedCount > 0 ? ` · ${managerAmendedCount} edited` : ''}`;
              } else if (logTab === 'past') {
                statCostLabel = 'Displayed Archive Page Cost';
                statCostValue = `₱${Number(pastTotalCost || 0).toLocaleString()}`;
                statCostColor = '#64748B';
                statCountLabel = 'Displayed Archived Logs';
                statCountValue = `${pastLogs.length} Records Shown`;
              } else {
                const auditTotalCost = ((auditReports && auditReports.length > 0 ? auditReports : auditHistoryReports) || []).reduce((sum, a) => sum + Number(a.totalCost || 0), 0);
                statCostLabel = t('compiled_audited_cost_lbl', 'Compiled Cost');
                statCostValue = `₱${Number(auditTotalCost || 0).toLocaleString()}`;
                statCostColor = COLORS.primary;
                statCountLabel = t('verified_sra_audits_lbl', 'Verified Audits');
                statCountValue = `${((auditReports && auditReports.length > 0 ? auditReports : auditHistoryReports) || []).length} Monthly Reports`;
              }
            } else if (activeRole === 'SRA Admin' || logTab === 'audit_history') {
              const auditTotalCost = ((auditReports && auditReports.length > 0 ? auditReports : auditHistoryReports) || []).reduce((sum, a) => sum + Number(a.totalCost || 0), 0);
              statCostLabel = t('compiled_audited_cost_lbl', 'Compiled Cost');
              statCostValue = `₱${Number(auditTotalCost || 0).toLocaleString()}`;
              statCostColor = COLORS.primary;
              statCountLabel = t('verified_sra_audits_lbl', 'Verified Audits');
              statCountValue = `${((auditReports && auditReports.length > 0 ? auditReports : auditHistoryReports) || []).length} Monthly Reports`;
            } else if (logTab === 'drafts') {
              statCostLabel = t('estimated_draft_cost_lbl', 'Estimated Draft Cost');
              statCostValue = `₱${Number(draftsTotalCost || 0).toLocaleString()}`;
              statCostColor = '#C97A00';
              statCountLabel = t('pending_draft_pipeline_lbl', 'Draft Pipeline');
              statCountValue = `${scopedDrafts.length} Draft Records`;
            } else if (logTab === 'past') {
              statCostLabel = 'Displayed Archive Page Cost';
              statCostValue = `₱${Number(pastTotalCost || 0).toLocaleString()}`;
              statCostColor = '#64748B';
              statCountLabel = 'Displayed Archived Logs';
              statCountValue = `${pastLogs.length} Records Shown`;
            }

            return (
              <View style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
                backgroundColor: logTab === 'drafts' ? '#FFFBF0' : '#F4FAF0',
                marginHorizontal: SPACING.lg,
                marginTop: 8,
                marginBottom: 8,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: RADIUS.md,
                borderWidth: 1,
                borderColor: logTab === 'drafts' ? '#FEF0D0' : '#D7ECD0'
              }}>
                <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6, flexGrow: 1, flexBasis: 180, minWidth: 0 }}>
                  <Ionicons
                    name={logTab === 'drafts' ? 'document-text-outline' : (logTab === 'past' ? 'archive-outline' : 'receipt-outline')}
                    size={16}
                    color={statCostColor}
                  />
                  <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text, flexShrink: 1 }}>
                    {statCountValue}
                  </Text>
                </View>
                <Text style={{ fontSize: 16, fontWeight: '900', color: statCostColor, flexShrink: 0 }}>
                  {statCostValue}
                </Text>
              </View>
            );
          })()}

          {/* Sleek Segmented Ledger Tabs */}
          {activeRole === 'Farm Member' ? (
            <View style={{
              flexDirection: 'row',
              backgroundColor: '#EEF2E6',
              borderRadius: RADIUS.full,
              padding: 3,
              marginHorizontal: SPACING.lg,
              marginBottom: 8,
              gap: 4
            }}>
              <TouchableOpacity
                style={[
                  { flex: 1, paddingVertical: 8.5, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', borderRadius: RADIUS.full },
                  logTab === 'submitted' && { backgroundColor: '#fff', borderRadius: RADIUS.full, ...SHADOW.card }
                ]}
                onPress={() => setLogTab('submitted')}
                activeOpacity={0.7}
              >
                <Text style={{ fontSize: 12, fontWeight: logTab === 'submitted' ? '800' : '600', color: logTab === 'submitted' ? COLORS.primary : COLORS.textMuted, textAlign: 'center', flexShrink: 1 }}>
                  {t('tab_submitted', 'Submitted')} ({fieldLogs.length})
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  { flex: 1, paddingVertical: 8.5, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', borderRadius: RADIUS.full },
                  logTab === 'drafts' && { backgroundColor: '#fff', borderRadius: RADIUS.full, ...SHADOW.card }
                ]}
                onPress={() => setLogTab('drafts')}
                activeOpacity={0.7}
              >
                <Text style={{ fontSize: 12, fontWeight: logTab === 'drafts' ? '800' : '600', color: logTab === 'drafts' ? COLORS.primary : COLORS.textMuted, textAlign: 'center', flexShrink: 1 }}>
                  {t('tab_drafts', 'Drafts')} ({scopedDrafts.length})
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  { flex: 1, paddingVertical: 8.5, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', borderRadius: RADIUS.sm },
                  logTab === 'past' && { backgroundColor: '#fff', ...SHADOW.card }
                ]}
                onPress={() => setLogTab('past')}
                activeOpacity={0.7}
              >
                <Text style={{ fontSize: 12, fontWeight: logTab === 'past' ? '800' : '600', color: logTab === 'past' ? COLORS.primary : COLORS.textMuted, textAlign: 'center', flexShrink: 1 }}>
                  {t('tab_past', 'Past Cycles')} ({pastLogs.length})
                </Text>
              </TouchableOpacity>
            </View>
          ) : activeRole === 'Farm Manager' ? (
            <>
              <View style={{
                flexDirection: 'row',
                backgroundColor: '#EEF2E6',
                borderRadius: RADIUS.md,
                padding: 3,
                marginHorizontal: SPACING.lg,
                marginBottom: 8,
                gap: 4
              }}>
                <TouchableOpacity
                  style={[
                    { flex: 1, paddingVertical: 9, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', borderRadius: RADIUS.sm },
                    logTab === 'submitted' && { backgroundColor: '#fff', ...SHADOW.card }
                  ]}
                  onPress={() => setLogTab('submitted')}
                  activeOpacity={0.7}
                >
                  <Text style={{ fontSize: 12, fontWeight: logTab === 'submitted' ? '800' : '600', color: logTab === 'submitted' ? COLORS.primary : COLORS.textMuted, textAlign: 'center', flexShrink: 1 }}>
                    {t('tab_operations', 'Operations')} ({managerSubmittedLogs.length})
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    { flex: 1, paddingVertical: 9, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', borderRadius: RADIUS.sm },
                    logTab === 'past' && { backgroundColor: '#fff', ...SHADOW.card }
                  ]}
                  onPress={() => setLogTab('past')}
                  activeOpacity={0.7}
                >
                  <Text style={{ fontSize: 12, fontWeight: logTab === 'past' ? '800' : '600', color: logTab === 'past' ? COLORS.primary : COLORS.textMuted, textAlign: 'center', flexShrink: 1 }}>
                    {t('tab_past', 'Past Cycles')} ({pastLogs.length})
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    { flex: 1, paddingVertical: 9, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', borderRadius: RADIUS.sm },
                    logTab === 'audit_history' && { backgroundColor: '#fff', ...SHADOW.card }
                  ]}
                  onPress={() => setLogTab('audit_history')}
                  activeOpacity={0.7}
                >
                  <Text style={{ fontSize: 12, fontWeight: logTab === 'audit_history' ? '800' : '600', color: logTab === 'audit_history' ? COLORS.primary : COLORS.textMuted, textAlign: 'center', flexShrink: 1 }}>
                    {t('tab_audits', 'Audits')} ({((auditReports && auditReports.length > 0 ? auditReports : auditHistoryReports) || []).length})
                  </Text>
                </TouchableOpacity>
              </View>

              {/* Plot Scope Selector */}
              {logTab === 'submitted' && (
                <View style={{ marginHorizontal: SPACING.lg, marginBottom: 8 }}>
                  <SearchableSelect
                    variant="capsule"
                    label="Ledger Plot Scope"
                    options={[
                      {
                        id: 'all',
                        label: `All Plots (${allFarmSubmittedLogs.length})`,
                        sublabel: 'View combined submitted ledger across all farm plots',
                        icon: 'grid-outline'
                      },
                      ...accessibleFields.map(f => {
                        const fLogCount = visibleLogs.filter(l => (l.fieldId || '').trim().toUpperCase() === f.id.toUpperCase() && l.status === 'ACTIVE').length;
                        const isSynced = fieldSyncState(f).isSynced;
                        return {
                          id: f.id,
                          label: `Plot ${f.id} (${fLogCount})`,
                          sublabel: `${f.ha || 0} Ha · ${f.memberName || f.farmerName || 'Assigned Member'}`,
                          icon: 'leaf-outline',
                          isSynced
                        };
                      })
                    ]}
                    selectedValue={managerLedgerScope === 'all' ? 'all' : (selectedField?.id || '')}
                    onSelect={(opt) => {
                      if (opt.id === 'all') {
                        setManagerLedgerScope('all');
                      } else {
                        const foundField = accessibleFields.find(f => f.id === opt.id);
                        if (foundField) setSelectedField(foundField);
                        setManagerLedgerScope('selected');
                      }
                    }}
                    modalTitle="Select Ledger Plot Scope"
                    searchPlaceholder="Search plot ID or member..."
                    leftIcon={managerLedgerScope === 'all' ? 'grid' : 'leaf'}
                  />
                </View>
              )}
            </>
          ) : activeRole === 'SRA Admin' ? (
            <View style={[s.logTabsRow, { paddingHorizontal: SPACING.lg, marginBottom: 8 }]}>
              <TouchableOpacity style={[s.logTabBtn, s.logTabBtnActive]}>
                <Text style={[s.logTabText, s.logTabTextActive]}>{t('monthly_audit_history_tab', 'Monthly Audit History')}</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={[s.logTabsRow, { paddingHorizontal: SPACING.lg, marginBottom: 8 }]}>
              <TouchableOpacity style={[s.logTabBtn, logTab === 'submitted' && s.logTabBtnActive]} onPress={() => setLogTab('submitted')}>
                <Text style={[s.logTabText, logTab === 'submitted' && s.logTabTextActive]}>{t('tab_submitted', 'Submitted Logs')} ({fieldLogs.length})</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[s.logTabBtn, logTab === 'drafts' && s.logTabBtnActive]} onPress={() => setLogTab('drafts')}>
                <Text style={[s.logTabText, logTab === 'drafts' && s.logTabTextActive]}>
                  {t('tab_drafts', 'Drafts')} ({scopedDrafts.length})
                </Text>
              </TouchableOpacity>
              <TouchableOpacity style={[s.logTabBtn, logTab === 'past' && s.logTabBtnActive]} onPress={() => setLogTab('past')}>
                <Text style={[s.logTabText, logTab === 'past' && s.logTabTextActive]}>{t('tab_past', 'Past Cycles')}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[s.logTabBtn, logTab === 'audit_history' && s.logTabBtnActive]} onPress={() => setLogTab('audit_history')}>
                <Text style={[s.logTabText, logTab === 'audit_history' && s.logTabTextActive]}>{t('tab_audits', 'Audits')}</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Scrollable Modal Body */}
          <ScrollView contentContainerStyle={{ padding: SPACING.lg, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
            {logTab === 'past' ? (
              <>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                  <Text style={[s.sectionLabel, { flexGrow: 1, flexBasis: 210, minWidth: 0 }]}>
                    {t('past_cycles_title', 'Past Crop Year Cycle Records')} ({pastLogs.length})
                  </Text>
                  {!archiveState.isCleared && (
                    <TouchableOpacity onPress={clearArchiveView} disabled={pastLogs.length === 0} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: COLORS.border, opacity: pastLogs.length === 0 ? 0.4 : 1 }}>
                      <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.textSecondary }}>Clear View</Text>
                    </TouchableOpacity>
                  )}
                </View>

                <View style={[s.logSearchBox, { marginBottom: 10 }]}>
                  <Ionicons name="search-outline" size={16} color={COLORS.textMuted} />
                  <TextInput
                    style={s.logSearchInput}
                    placeholder="Exact operation record ID"
                    placeholderTextColor={COLORS.textMuted}
                    value={archiveSearchDraft}
                    autoCapitalize="characters"
                    returnKeyType="search"
                    onChangeText={setArchiveSearchDraft}
                    onSubmitEditing={() => updateArchiveFilter('search', archiveSearchDraft)}
                  />
                  {archiveSearchDraft.length > 0 && (
                    <TouchableOpacity
                      onPress={() => {
                        setArchiveSearchDraft('');
                        updateArchiveFilter('search', '');
                      }}
                      style={{ padding: 4 }}
                      accessibilityRole="button"
                      accessibilityLabel="Clear archive search"
                    >
                      <Ionicons name="close-circle" size={16} color={COLORS.textMuted} />
                    </TouchableOpacity>
                  )}
                </View>

                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                  <Text style={{ flex: 1, fontSize: 12, lineHeight: 18, color: COLORS.textSecondary }}>
                    {[archiveFilters.cropYearCycle || 'All crop years', archiveFilters.fieldId || 'All plots', archiveFilters.operationDefinitionId && (SRA_OPERATIONS_CATALOGUE.find(op => op.id === archiveFilters.operationDefinitionId)?.name || archiveFilters.operationDefinitionId)].filter(Boolean).join(' · ')}
                  </Text>
                  <TouchableOpacity accessibilityRole="button" onPress={() => setShowArchiveFilters(true)} style={{ minHeight: 44, paddingHorizontal: 12, borderRadius: 10, backgroundColor: COLORS.primaryBg, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Ionicons name="filter-outline" size={17} color={COLORS.primary} />
                    <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.primary, textAlignVertical: 'center', includeFontPadding: false }}>Filters{[archiveFilters.cropYearCycle, archiveFilters.fieldId, archiveFilters.operationDefinitionId].filter(Boolean).length ? ' (' + [archiveFilters.cropYearCycle, archiveFilters.fieldId, archiveFilters.operationDefinitionId].filter(Boolean).length + ')' : ''}</Text>
                  </TouchableOpacity>
                </View>
                <ArchiveFilters visible={showArchiveFilters} onClose={() => setShowArchiveFilters(false)} filters={archiveFilters} onApply={setArchiveFilters} cropYears={archiveCropYears} fields={orderedArchiveFields} operations={SRA_OPERATIONS_CATALOGUE} />
                {invalidArchiveCycles.length > 0 && <Text style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 10 }}>{invalidArchiveCycles.length} cycle(s) need a recorded crop year.</Text>}

                {archiveState.isLoading ? (
                  <View style={[s.emptyCard, { gap: 8 }]}>
                    <ActivityIndicator color={COLORS.primary} />
                    <Text style={s.emptyText}>Loading archived records…</Text>
                  </View>
                ) : archiveState.error ? (
                  <View style={[s.emptyCard, { gap: 8 }]}>
                    <Ionicons name="alert-circle-outline" size={28} color="#B91C1C" />
                    <Text style={s.emptyText}>Unable to load archived records.</Text>
                    <Text style={{ fontSize: 11, color: COLORS.textMuted, textAlign: 'center' }}>{archiveState.error}</Text>
                    <TouchableOpacity onPress={showArchiveRecords} style={{ paddingHorizontal: 14, paddingVertical: 8, backgroundColor: COLORS.primary, borderRadius: RADIUS.sm }}>
                      <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>Retry</Text>
                    </TouchableOpacity>
                  </View>
                ) : archiveState.isCleared ? (
                  <View style={[s.emptyCard, { gap: 8 }]}>
                    <Ionicons name="eye-off-outline" size={28} color={COLORS.textMuted} />
                    <Text style={[s.emptyText, { fontWeight: '800', color: COLORS.text }]}>View cleared.</Text>
                    <Text style={s.emptyText}>Your archived records are still safely stored.</Text>
                    <TouchableOpacity onPress={() => loadArchivePage({ append: false })} style={{ paddingHorizontal: 14, paddingVertical: 8, backgroundColor: COLORS.primary, borderRadius: RADIUS.sm }}>
                      <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>Show Records</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <>
                    {renderCompactLogList(pastLogs, false, activeRole === 'Farm Manager', true)}
                    {archiveState.hasMore && (
                      <TouchableOpacity disabled={archiveState.isLoadingMore} onPress={() => loadArchivePage({ append: true })} style={{ marginTop: 12, paddingVertical: 10, alignItems: 'center', borderRadius: RADIUS.md, backgroundColor: COLORS.primary, opacity: archiveState.isLoadingMore ? 0.65 : 1 }}>
                        {archiveState.isLoadingMore ? <ActivityIndicator color="#fff" /> : <Text style={{ color: '#fff', fontSize: 12.5, fontWeight: '800' }}>Load More</Text>}
                      </TouchableOpacity>
                    )}
                    {archiveState.loadMoreError && (
                      <Text style={{ textAlign: 'center', fontSize: 11, color: '#B91C1C', marginTop: 8 }}>
                        {archiveState.loadMoreError} Displayed records were preserved.
                      </Text>
                    )}
                    {!archiveState.hasMore && pastLogs.length > 0 && (
                      <Text style={{ textAlign: 'center', fontSize: 11, color: COLORS.textMuted, marginTop: 10 }}>End of archive records.</Text>
                    )}
                  </>
                )}
              </>
            ) : logTab === 'drafts' ? (
              renderCompactLogList(draftLogs.filter(l => (l.fieldId || '').trim().toUpperCase() === (safeField.id || '').trim().toUpperCase()), true, activeRole === 'Farm Manager')
            ) : activeRole === 'Farm Manager' && logTab === 'submitted' ? (
              <>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                  <Text style={s.sectionLabel}>
                    {managerLedgerScope === 'all'
                      ? t('all_block_farm_ops', 'All Block Farm Operations & Edits')
                      : `${selectedField?.id || 'Plot'} Operations & Edits`}
                  </Text>
                  {(() => {
                    const amendedCount = managerSubmittedLogs.filter(l => Array.isArray(l.amendments) && l.amendments.length > 0).length;
                    return (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#EBF3FB', paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#CCE0F5', flexShrink: 0 }}>
                        <Ionicons name="shield-checkmark" size={12} color="#0B63B7" />
                        <Text style={{ fontSize: 10.5, fontWeight: '800', color: '#0B63B7' }}>
                          {amendedCount} Amended
                        </Text>
                      </View>
                    );
                  })()}
                </View>
                {renderCompactLogList(managerSubmittedLogs, false, true)}
              </>
            ) : logTab === 'submitted' ? (
              renderCompactLogList(fieldLogs, false, false)
            ) : (
              <View style={{ gap: SPACING.md }}>
                <Text style={s.sectionLabel}>{t('compiled_monthly_audit_title', 'Compiled Monthly Regulatory Audit')}</Text>
                {Array.from(new Map(((auditReports && auditReports.length > 0 ? auditReports : auditHistoryReports) || []).map(a => [a.reportId || a.id, a])).values()).map((audit, idx) => (
                  <View key={audit.reportId || audit.id || `audit-${idx}`} style={[s.auditCard, { marginBottom: 6 }]}>
                    {/* Header: Audit ID & Status */}
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                        <Ionicons name="document-text" size={16} color={COLORS.primary} />
                        <Text style={{ fontSize: 14.5, fontWeight: '900', color: COLORS.text, flex: 1 }}>{displayPeriod(audit.periodKey || audit.period || audit.month)} {t('audit_report_suffix', 'Audit Report')}</Text>
                      </View>
                      {audit.status === 'CERTIFIED' ? (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: COLORS.primaryBg, paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.xs, flexShrink: 0 }}>
                          <Ionicons name="checkmark-done-circle" size={13} color={COLORS.primary} />
                          <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.primary }}>{t('verified_sra_badge', 'Certified Audit')}</Text>
                        </View>
                      ) : (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#FEF3C7', paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#FEF0D0', flexShrink: 0 }}>
                          <Ionicons name="time-outline" size={13} color="#D97706" />
                          <Text style={{ fontSize: 10, fontWeight: '800', color: '#D97706' }}>{t('pending_sra_badge', 'Pending SRA')}</Text>
                        </View>
                      )}
                    </View>

                    {/* Date & Time + QR Payload Signature */}
                    <View style={{ backgroundColor: '#F8FAF5', padding: 10, borderRadius: RADIUS.sm, gap: 5, borderWidth: 1, borderColor: COLORS.border }}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>{t('date_time_gen', 'Date & Time Generated:')}</Text>
                        <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text, flexShrink: 1, textAlign: 'right' }}>{audit.dateGenerated}</Text>
                      </View>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>{t('qr_payload_id', 'QR Payload ID:')}</Text>
                        <Text selectable style={{ fontSize: 10.5, fontWeight: '800', color: COLORS.primary, fontFamily: 'monospace', flexShrink: 1, textAlign: 'right' }}>
                          {audit.qrSignature}
                        </Text>
                      </View>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>{t('summary_metrics_lbl', 'Summary Metrics:')}</Text>
                        <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text, flexShrink: 1, textAlign: 'right' }}>
                          {audit.fieldCount ?? audit.fieldsReported ?? 0} {t('plots_word', 'Plots')} · {audit.operationCount ?? audit.logsCount ?? audit.totalLogs ?? 0} {t('logs_unit', 'Logs')} · ₱{Number(audit.totalCost || 0).toLocaleString()}
                        </Text>
                      </View>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>{t('inspector_verifier', 'Inspector Verifier:')}</Text>
                        <Text style={{ fontSize: 11, fontWeight: '700', color: audit.status === 'CERTIFIED' ? COLORS.textSecondary : '#D97706', fontStyle: audit.status === 'CERTIFIED' ? 'normal' : 'italic', flexShrink: 1, textAlign: 'right' }}>
                          {audit.verifiedBy || (audit.status === 'CERTIFIED' ? 'SRA Admin' : 'Pending SRA Admin Review')}
                        </Text>
                      </View>
                    </View>

                    {/* Actions: View QR & Export PDF */}
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 2 }}>
                      <TouchableOpacity
                        style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: COLORS.primary, paddingVertical: 10, borderRadius: RADIUS.md }}
                        onPress={() => handleViewHistoricalAuditQR(audit)}
                        activeOpacity={0.8}
                      >
                        <Ionicons name="qr-code-outline" size={14} color="#fff" />
                        <Text style={{ fontSize: 12, fontWeight: '800', color: '#fff' }}>{t('view_qr_code_btn', 'View SRA QR Code')}</Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: COLORS.primaryBg, borderWidth: 1, borderColor: COLORS.primary + '40', paddingVertical: 10, borderRadius: RADIUS.md, opacity: exportingAuditId ? 0.65 : 1 }}
                        onPress={() => handleExportAuditPdf(audit)}
                        disabled={Boolean(exportingAuditId)}
                        activeOpacity={0.8}
                      >
                        {exportingAuditId === (audit.reportId || audit.id || audit.periodKey || audit.period || audit.month || 'report') ? (
                          <ActivityIndicator size="small" color={COLORS.primary} />
                        ) : (
                          <Ionicons name="download-outline" size={14} color={COLORS.primary} />
                        )}
                        <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.primary }}>
                          {exportingAuditId === (audit.reportId || audit.id || audit.periodKey || audit.period || audit.month || 'report')
                            ? 'Preparing PDF...'
                            : t('export_pdf_btn', 'Export PDF')}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </ScrollView>
        {editAuthorizationModal}
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Record Field Operation (Add / Edit Log) ──
  if (showLog) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title={logForm.id ? t('log_modal_edit_title', 'Edit Operation Record') : t('log_modal_record_title', 'Record Field Operation')}
          subtitle={`Field ${logForm.fieldId || safeField.id} (${safeField.ha} Ha)`}
          onBackPress={closeLog}
        />
        <ScrollView contentContainerStyle={{ padding: SPACING.lg, gap: SPACING.lg, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">

            {logForm.isSupplemental && (
              <View style={{ backgroundColor: '#FFF7E6', borderWidth: 1.5, borderColor: '#D97706', borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 10 }}>
                <Text style={{ fontSize: 13, fontWeight: '800', color: '#92400E' }}>Supplemental Entry</Text>
                <Text style={{ marginTop: 3, fontSize: 12, lineHeight: 17, color: '#92400E' }}>
                  This stage is already completed. The operation will be added to its history without changing the current stage.
                </Text>
              </View>
            )}

            {!getNetworkStatus() && (
              <View style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                backgroundColor: '#FFFBEB',
                borderWidth: 1,
                borderColor: '#FEF0D0',
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: RADIUS.md
              }}>
                <Ionicons name="cloud-offline-outline" size={18} color="#B45309" />
                <Text style={{ flex: 1, fontSize: 12, color: '#92400E', fontWeight: '500', lineHeight: 18 }}>
                  Offline Mode Active · Saved locally on device and automatically synced once connected.
                </Text>
              </View>
            )}

            {/* ── SECTION 1: FIELD & OPERATION ── */}
            <View style={{ gap: 12 }}>
              <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                {t('section_field_op', 'Field & Operation')}
              </Text>

              {/* Compact Field Context (shown once) */}
              <View style={{ backgroundColor: '#F8FAF5', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, padding: 12 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text }}>{logForm.fieldId || safeField.id}</Text>
                  <Text style={{ fontSize: 13, fontWeight: '500', color: COLORS.textSecondary }}>{safeField.ha} Ha</Text>
                </View>
                <Text style={{ fontSize: 13, color: COLORS.textSecondary }}>
                  {safeField.member || safeField.memberName || session?.name || 'Farm Member'}
                </Text>
                <Text style={{ fontSize: 12, color: COLORS.primary, fontWeight: '600', marginTop: 2 }}>
                  Current Stage: {getFieldStageLabel(safeField)}
                </Text>
              </View>

              {/* Target Operation Details */}
              <View style={{ backgroundColor: '#F0F8EC', borderRadius: RADIUS.md, padding: 14, borderWidth: 1, borderColor: COLORS.primaryBorder }}>
                <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
                  <View style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: COLORS.primary, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <Ionicons name="construct" size={18} color="#fff" />
                  </View>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ backgroundColor: COLORS.primary, paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                        <Text style={{ fontSize: 11, fontWeight: '700', color: '#fff' }}>{logForm.sraOperationId || 'SRA'}</Text>
                      </View>
                      <Text style={{ fontSize: 11, fontWeight: '600', color: COLORS.primary, textTransform: 'uppercase' }}>
                        {logForm.sraOperationId === 'CUSTOM' ? 'Custom Operation' : t('log_target_op', 'Target Operation')}
                      </Text>
                    </View>

                    {logForm.sraOperationId === 'CUSTOM' ? (
                      <View style={{ marginTop: 6, marginBottom: 4 }}>
                        <Text style={{ fontSize: 12, fontWeight: '500', color: COLORS.textSecondary, marginBottom: 4 }}>Operation / Activity Title *</Text>
                        <TextInput
                          style={{ backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 12, paddingVertical: 8, fontSize: 15, fontWeight: '600', color: COLORS.text }}
                          value={logForm.operationName || logForm.activity}
                          onChangeText={v => setLogForm(p => ({ ...p, operationName: v, activity: v }))}
                          placeholder="e.g. Canal Maintenance, Foliar Spray"
                          placeholderTextColor={COLORS.textMuted}
                        />
                      </View>
                    ) : (
                      <Text style={{ fontSize: 16, fontWeight: '700', color: COLORS.text, marginTop: 3 }}>
                        {formatOperationName ? formatOperationName(logForm.operationName || logForm.activity) : (logForm.operationName || logForm.activity || 'Field Operation')}
                      </Text>
                    )}

                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 3 }}>
                      <Ionicons name="git-branch-outline" size={12} color={COLORS.primary} />
                      <Text style={{ fontSize: 12, fontWeight: '600', color: COLORS.primary }}>
                        {t('log_connected_to', 'Connected to:')} {formatStageName ? formatStageName(logForm.stageName || (logForm.stageNumber ? `Stage ${logForm.stageNumber}` : 'Stage 1: Pre-Planting & Land Preparation')) : (logForm.stageName || 'Stage 1')}
                      </Text>
                    </View>
                    {logForm.sraOperationId !== 'CUSTOM' && (
                      <Text style={{ fontSize: 12, color: COLORS.textSecondary, marginTop: 3 }}>
                        {t('log_std_cost', 'Standard Cost')}: ₱ {Number(SRA_OPERATIONS_CATALOGUE.find(o => o.id === logForm.sraOperationId)?.costPerHa || 0).toLocaleString()} / hectare
                      </Text>
                    )}
                  </View>
                </View>
              </View>

              {Number(logForm.stageNumber) === 2 && (() => {
                const storedVariety = cropCycles.find(cycle => cycle.id === safeField.currentCycleId)?.variety;
                const isLocked = Boolean(storedVariety) && !logForm.id;
                return (
                  <SearchableSelect
                    variant="capsule"
                    label="Sugarcane Variety *"
                    options={SUGARCANE_VARIETIES.map(v => ({
                      id: v,
                      label: v,
                      sublabel: 'SRA Approved High-Yielding Variety',
                      icon: 'leaf-outline'
                    }))}
                    selectedValue={logForm.variety || ''}
                    onSelect={(opt) => setLogForm(previous => ({ ...previous, variety: opt?.id || opt }))}
                    placeholder="Select sugarcane variety..."
                    modalTitle="Select Sugarcane Variety"
                    subtitle="Select an approved SRA High-Yielding Sugarcane Variety"
                    searchPlaceholder="Search variety (e.g. 2006, 84-77)..."
                    leftIcon="leaf"
                    disabled={isLocked}
                    helperText={
                      storedVariety
                        ? 'Stored on this Crop Year Cycle. Correct it through an operation amendment.'
                        : 'Captured when this Planting operation is recorded.'
                    }
                  />
                );
              })()}

              {/* Field Plot Selector (for new logs with multiple fields) */}
              {!logForm.id && (
                <SearchableSelect
                  variant="capsule"
                  label={t('log_field_plot', 'Field Plot')}
                  options={accessibleFields.map(field => ({
                    id: field.id,
                    label: field.id,
                    sublabel: `${field.ha || 0} Ha · Crop Year ${field.cropYear || 'Current'}`,
                    icon: 'leaf-outline',
                    isSynced: fieldSyncState(field).isSynced,
                    raw: field
                  }))}
                  selectedValue={logForm.fieldId}
                  onSelect={(field) => setLogForm(p => ({ ...p, fieldId: field?.id || field }))}
                  modalTitle="Select Field Plot"
                  searchPlaceholder="Search plot ID or area..."
                  leftIcon="leaf"
                />
              )}

              {/* Date of Operation */}
              <View>
                <Text style={{ fontSize: 14, fontWeight: '500', color: COLORS.text, marginBottom: 6 }}>{t('log_date_of_op', 'Date of Operation')}</Text>
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#F8FAF5', borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 14, paddingVertical: 12 }}
                  onPress={openOperationDatePicker}
                  activeOpacity={0.8}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <Ionicons name="calendar-outline" size={18} color={COLORS.primary} />
                    <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text }}>{formatDisplayDate(logForm.period) || t('log_tap_date', 'Tap to select date')}</Text>
                  </View>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }}>{t('btn_change_date', 'Change Date')}</Text>
                </TouchableOpacity>
                {logForm.plannedDate && (
                  <Text style={{ marginTop: 6, fontSize: 12, lineHeight: 17, color: COLORS.textMuted }}>
                    {t('log_planned_for')} {formatDisplayDate(logForm.plannedDate)}. {t('log_actual_date_help')}
                  </Text>
                )}
              </View>
            </View>

            {/* ── SECTION 2: LABOR & RESOURCES ── */}
            <View style={{ gap: 12 }}>
              <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                {t('section_labor_res', 'Labor & Resources')}
              </Text>
              {/* Clean 2-column row of tightly related fields */}
              <View style={{ flexDirection: 'row', gap: 12 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14, fontWeight: '500', color: COLORS.textSecondary, marginBottom: 6 }}>{t('log_ha_covered', 'Hectares Covered')}</Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#F8FAF5', borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 12 }}>
                    <TextInput
                      style={{ flex: 1, minHeight: 52, fontSize: 16, fontWeight: '600', color: COLORS.text, paddingVertical: 10 }}
                      value={logForm.hectares}
                      onChangeText={v => {
                        setLogForm(p => ({ ...p, hectares: v }));
                        if (logForm.sraOperationId) selectSraOperation(logForm.sraOperationId, v);
                      }}
                      keyboardType="decimal-pad"
                      placeholder='1.5'
                      placeholderTextColor={COLORS.textMuted}
                    />
                    <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.textMuted }}>Ha</Text>
                  </View>
                  {operationFieldAreaHa > 0 && (
                    <Text style={{ marginTop: 5, fontSize: 11, color: COLORS.textMuted }}>
                      Maximum: {operationFieldAreaHa.toFixed(2)} ha registered for this field
                    </Text>
                  )}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14, fontWeight: '500', color: COLORS.textSecondary, marginBottom: 6 }}>{t('log_workers_crew', 'Workers / Crew')}</Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#F8FAF5', borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 12 }}>
                    <TextInput
                      style={{ flex: 1, minHeight: 52, fontSize: 16, fontWeight: '600', color: COLORS.text, paddingVertical: 10 }}
                      value={String(logForm.people || '')}
                      onChangeText={people => setLogForm(previous => ({ ...previous, people, workers: [] }))}
                      keyboardType="number-pad"
                      placeholder='0'
                      placeholderTextColor={COLORS.textMuted}
                    />
                    <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.textMuted }}>workers</Text>
                  </View>
                </View>
              </View>
              {(logForm.workers || []).map((worker, index) => (
                <View key={worker.id || index} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 10, borderRadius: RADIUS.sm, backgroundColor: '#F8FAF5', borderWidth: 1, borderColor: COLORS.border }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{worker.workerCount} workers</Text>
                    <Text style={{ fontSize: 12, color: COLORS.textSecondary }}>{worker.days} day × ₱{Number(worker.rate || 0).toLocaleString()} = ₱{Number(worker.subtotal || 0).toLocaleString()}</Text>
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <TouchableOpacity onPress={() => setLogForm(previous => {
                      const workers = (previous.workers || []).filter((_, workerIndex) => workerIndex !== index);
                      return { ...previous, workers, people: String(workers.reduce((sum, item) => sum + Number(item.workerCount || 0), 0)) };
                    })} style={{ padding: 6 }}>
                      <Ionicons name="trash-outline" size={18} color={COLORS.danger} />
                    </TouchableOpacity>
                  </View>
                </View>
              ))}
              <View style={{ gap: 8, padding: 10, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#F8FAF5' }}>
                <Text style={{ fontSize: 12, color: COLORS.textSecondary }}>{t('log_labor_input_help')}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ marginBottom: 6, fontSize: 13, fontWeight: '700', color: COLORS.textSecondary }}>{t('log_work_days')}</Text>
                    <TextInput accessibilityLabel={t('log_work_days')} style={s.formInput} value={workerDraft.days} onChangeText={days => setWorkerDraft(previous => ({ ...previous, days }))} keyboardType="decimal-pad" placeholder="1" placeholderTextColor={COLORS.textMuted} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ marginBottom: 6, fontSize: 13, fontWeight: '700', color: COLORS.textSecondary }}>{t('log_rate_per_day')}</Text>
                    <TextInput accessibilityLabel={t('log_rate_per_day')} style={s.formInput} value={workerDraft.rate} onChangeText={rate => setWorkerDraft(previous => ({ ...previous, rate }))} keyboardType="decimal-pad" placeholder="0.00" placeholderTextColor={COLORS.textMuted} />
                  </View>
                </View>
                {Number(logForm.people || 0) > 0 && Number(workerDraft.days || 0) > 0 && String(workerDraft.rate ?? '').trim() !== '' && (
                  <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.primary }}>{t('log_labor_cost')}: ₱{displayedLaborCost.toLocaleString()}</Text>
                )}
              </View>
            </View>

            {/* ── SECTION 3: COST DETAILS ── */}
            <View style={{ gap: 12 }}>
              <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                {t('section_cost_details', 'Cost Details')}
              </Text>

              {/* Mode Switcher */}
              <View style={{ flexDirection: 'row', backgroundColor: '#EDEFE9', borderRadius: RADIUS.sm, padding: 3 }}>
                <TouchableOpacity
                  style={[
                    { flex: 1, paddingVertical: 8, paddingHorizontal: 10, borderRadius: RADIUS.xs, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6 },
                    logForm.isGroup && { backgroundColor: '#fff', ...SHADOW.card }
                  ]}
                  onPress={() => {
                    if (!logForm.isGroup) {
                      setLogForm(p => ({ ...p, isGroup: true, inputType: 'group', subItems: [], cost: '0' }));
                    }
                  }}
                  activeOpacity={0.8}
                >
                  <Ionicons name="layers-outline" size={16} color={logForm.isGroup ? COLORS.primary : COLORS.textMuted} />
                  <Text style={{ fontSize: 13, fontWeight: logForm.isGroup ? '700' : '500', color: logForm.isGroup ? COLORS.primary : COLORS.textSecondary, textAlign: 'center', flexShrink: 1 }}>{t('mode_title_child', 'Itemized Costs')}</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[
                    { flex: 1, paddingVertical: 8, paddingHorizontal: 10, borderRadius: RADIUS.xs, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6 },
                    !logForm.isGroup && { backgroundColor: '#fff', ...SHADOW.card }
                  ]}
                  onPress={() => {
                    if (logForm.isGroup) {
                      setLogForm(p => ({
                        ...p,
                        isGroup: false,
                        inputType: 'direct',
                        inputQty: String(p.inputQty ?? ''),
                        inputUnit: p.inputUnit || 'HA',
                        directRate: String(p.directRate ?? ''),
                        cost: String(Number(p.inputQty || 0) * Number(p.directRate || 0))
                      }));
                    }
                  }}
                  activeOpacity={0.8}
                >
                  <Ionicons name="create-outline" size={16} color={!logForm.isGroup ? COLORS.primary : COLORS.textMuted} />
                  <Text style={{ fontSize: 13, fontWeight: !logForm.isGroup ? '700' : '500', color: !logForm.isGroup ? COLORS.primary : COLORS.textSecondary, textAlign: 'center', flexShrink: 1 }}>{t('mode_direct_input', 'Direct Input')}</Text>
                </TouchableOpacity>
              </View>

              {/* Group Mode vs Direct Mode View */}
              <Text style={{ fontSize: 12, color: COLORS.textSecondary }}>Labor-only work needs an operation quantity and unit. Use Direct Input with rate 0 when all costs are entered in the crew details.</Text>
              {logForm.isGroup ? (
                /* Group Mode: Compact Editable Rows */
                <View style={{ backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, padding: SPACING.md, gap: 10 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>Materials / Expenses</Text>
                    <Text style={{ fontSize: 12, color: COLORS.textMuted }}>{logForm.subItems?.length || 0} item{(logForm.subItems?.length || 0) !== 1 ? 's' : ''}</Text>
                  </View>

                  {(logForm.subItems || []).map((item, index) => {
                    const isExpanded = editingSubItemIdx === index;
                    const isSubmittingThisChild = submittingChildId === canonicalLineItemId(item.id);
                    return (
                      <View key={item.id || index} style={{ borderBottomWidth: index !== (logForm.subItems.length - 1) ? 1 : 0, borderBottomColor: COLORS.border, paddingBottom: 10, paddingTop: index > 0 ? 6 : 0, gap: 8 }}>
                        {/* Compact row summary */}
                        <View style={{ gap: 8 }}>
                          <View>
                            <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>{item.description || `Item #${index + 1}`}</Text>
                            <Text style={{ fontSize: 13, color: COLORS.textSecondary, marginTop: 2 }}>
                              {item.qty} {item.unit} × ₱{Number(item.unitCost || 0).toLocaleString()}
                            </Text>
                            <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.primary, marginTop: 2 }}>
                              ₱ {(item.subTotal || 0).toLocaleString()}
                            </Text>
                          </View>
                          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
                            {!operationLogs.some(log => log.id === logForm.id) && (
                              <>
                                <TouchableOpacity
                                  onPress={() => handleLineItemAction(true, item, index)}
                                  disabled={isSavingLog || Boolean(submittingChildId)}
                                  style={{ minWidth: 82, minHeight: 31, paddingVertical: 5, paddingHorizontal: 10, borderRadius: RADIUS.xs, backgroundColor: COLORS.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, opacity: (isSavingLog && !isSubmittingThisChild) ? 0.55 : 1 }}
                                >
                                  {isSubmittingThisChild && <ActivityIndicator size="small" color="#fff" />}
                                  <Text style={{ fontSize: 12, fontWeight: '700', color: '#fff' }}>{isSubmittingThisChild ? 'Submitting' : 'Submit'}</Text>
                                </TouchableOpacity>
                                {operationCapabilities.canDraft && (
                                  <TouchableOpacity
                                    onPress={() => handleLineItemAction(false, item, index)}
                                    disabled={isSavingLog || Boolean(submittingChildId)}
                                    style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: RADIUS.xs, backgroundColor: '#FFFBF0', borderWidth: 1, borderColor: COLORS.warning }}
                                  >
                                    <Text style={{ fontSize: 12, fontWeight: '700', color: '#C97A00' }}>Draft</Text>
                                  </TouchableOpacity>
                                )}
                              </>
                            )}
                            <TouchableOpacity
                              onPress={() => setEditingSubItemIdx(isExpanded ? null : index)}
                              style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: RADIUS.xs, backgroundColor: COLORS.primaryBg, borderWidth: 1, borderColor: COLORS.primaryBorder }}
                            >
                              <Text style={{ fontSize: 12, fontWeight: '600', color: COLORS.primary }}>
                                {isExpanded ? 'Done' : 'Edit'}
                              </Text>
                            </TouchableOpacity>
                            <TouchableOpacity onPress={() => removeSubItemRow(index)} style={{ padding: 4 }}>
                              <Ionicons name="trash-outline" size={18} color={COLORS.danger} />
                            </TouchableOpacity>
                          </View>
                        </View>

                        {/* Inline Editor Drawer (only shown when editing this row) */}
                        {isExpanded && (
                          <View style={{ backgroundColor: '#F8FAF5', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm, padding: 10, gap: 8, marginTop: 4 }}>
                            <TextInput
                              style={{ fontSize: 14, fontWeight: '600', color: COLORS.text, backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.xs, paddingHorizontal: 10, paddingVertical: 7 }}
                              value={item.description}
                              onChangeText={v => updateSubItemRow(index, 'description', v)}
                              placeholder="Description / Material name"
                              placeholderTextColor={COLORS.textMuted}
                            />
                            <View style={{ flexDirection: 'row', gap: 8 }}>
                              <View style={{ flex: 1 }}>
                                <Text style={{ fontSize: 12, color: COLORS.textSecondary, fontWeight: '500', marginBottom: 2 }}>Qty</Text>
                                <TextInput
                                  style={{ minHeight: 48, backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.xs, paddingHorizontal: 8, paddingVertical: 8, fontSize: 14, fontWeight: '600', color: COLORS.text }}
                                  value={String(item.qty || '')}
                                  onChangeText={v => updateSubItemRow(index, 'qty', v)}
                                  keyboardType="decimal-pad"
                                />
                              </View>
                              <View style={{ flex: 1.4 }}>
                                <Text style={{ fontSize: 12, color: COLORS.textSecondary, fontWeight: '500', marginBottom: 2 }}>Unit Cost (₱)</Text>
                                <TextInput
                                  style={{ minHeight: 48, backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.xs, paddingHorizontal: 8, paddingVertical: 8, fontSize: 14, fontWeight: '600', color: COLORS.text }}
                                  value={String(item.unitCost || '')}
                                  onChangeText={v => updateSubItemRow(index, 'unitCost', v)}
                                  keyboardType="decimal-pad"
                                />
                              </View>
                            </View>
                            {/* Unit Selector Chips */}
                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingTop: 2 }}>
                              {OPERATION_UNITS.map(u => (
                                <TouchableOpacity
                                  key={u}
                                  style={[
                                    { paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff' },
                                    canonicalOperationUnit(item.unit) === u && { borderColor: COLORS.primary, backgroundColor: COLORS.primaryBg }
                                  ]}
                                  onPress={() => updateSubItemRow(index, 'unit', u)}
                                >
                                  <Text style={{ fontSize: 11.5, fontWeight: '700', color: canonicalOperationUnit(item.unit) === u ? COLORS.primary : COLORS.textSecondary }}>{u}</Text>
                                </TouchableOpacity>
                              ))}
                            </View>
                          </View>
                        )}
                      </View>
                    );
                  })}

                  {(logForm.subItems || []).length === 0 && (
                    <View style={{ paddingVertical: 14, paddingHorizontal: 10, borderRadius: RADIUS.sm, backgroundColor: COLORS.primaryBg }}>
                      <Text style={{ textAlign: 'center', fontSize: 13, fontWeight: '600', color: COLORS.primary }}>No items added yet. Tap Add Expense / Material below.</Text>
                    </View>
                  )}

                  {showExpenseEditor && (
                    <View style={{ gap: 8, padding: 10, borderRadius: RADIUS.sm, backgroundColor: '#F8FAF5', borderWidth: 1, borderColor: COLORS.primaryBorder }}>
                      <TextInput style={s.formInput} value={expenseDraft.description} onChangeText={description => setExpenseDraft(previous => ({ ...previous, description }))} placeholder="Material or expense" placeholderTextColor={COLORS.textMuted} />
                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        <TextInput style={[s.formInput, { flex: 1 }]} value={expenseDraft.qty} onChangeText={qty => setExpenseDraft(previous => ({ ...previous, qty }))} keyboardType="decimal-pad" placeholder="Quantity" placeholderTextColor={COLORS.textMuted} />
                        <TextInput style={[s.formInput, { flex: 1 }]} value={expenseDraft.unitCost} onChangeText={unitCost => setExpenseDraft(previous => ({ ...previous, unitCost }))} keyboardType="decimal-pad" placeholder="Unit cost" placeholderTextColor={COLORS.textMuted} />
                      </View>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {OPERATION_UNITS.map(unit => (
                          <TouchableOpacity key={unit} onPress={() => setExpenseDraft(previous => ({ ...previous, unit }))} style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: expenseDraft.unit === unit ? COLORS.primary : COLORS.border, backgroundColor: expenseDraft.unit === unit ? COLORS.primaryBg : '#fff' }}>
                            <Text style={{ fontSize: 11.5, fontWeight: '700', color: expenseDraft.unit === unit ? COLORS.primary : COLORS.textSecondary }}>{unit}</Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        <TouchableOpacity onPress={() => setShowExpenseEditor(false)} style={{ flex: 1, alignItems: 'center', paddingVertical: 9 }}><Text style={{ color: COLORS.textSecondary, fontWeight: '700' }}>Cancel</Text></TouchableOpacity>
                        <TouchableOpacity onPress={addCustomSubItem} style={{ flex: 1, alignItems: 'center', paddingVertical: 9, borderRadius: RADIUS.sm, backgroundColor: COLORS.primary }}><Text style={{ color: '#fff', fontWeight: '700' }}>Confirm item</Text></TouchableOpacity>
                      </View>
                    </View>
                  )}

                  <TouchableOpacity
                    style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#fff', borderWidth: 1.5, borderColor: COLORS.primary, borderStyle: 'dashed', borderRadius: RADIUS.sm, paddingVertical: 10, marginTop: 4 }}
                    onPress={() => setShowExpenseEditor(true)}
                    disabled={showExpenseEditor}
                    activeOpacity={0.8}
                  >
                    <Ionicons name="add-circle" size={18} color={COLORS.primary} />
                    <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }}>
                      {t('log_add_expense', 'Add Expense / Material')}
                    </Text>
                  </TouchableOpacity>
                </View>
              ) : (
                /* Direct Mode: Simplified Hierarchy */
                <View style={{ backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, padding: SPACING.md, gap: 12 }}>
                  <View>
                    <Text style={{ fontSize: 14, fontWeight: '500', color: COLORS.textSecondary, marginBottom: 6 }}>Quantity</Text>
                    <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#F8FAF5', borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 12 }}>
                      <TextInput
                        style={{ flex: 1, minHeight: 52, fontSize: 16, fontWeight: '600', color: COLORS.text, paddingVertical: 10 }}
                        value={String(logForm.inputQty || '')}
                        onChangeText={v => {
                          const q = parseFloat(v) || 0;
                          const r = parseFloat(logForm.directRate) || 0;
                          setLogForm(p => ({ ...p, inputQty: v, cost: String(Math.round(q * r)) }));
                        }}
                        keyboardType="decimal-pad"
                        placeholder="1.0"
                        placeholderTextColor={COLORS.textMuted}
                      />
                      <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.textMuted }}>{logForm.inputUnit || 'HA'}</Text>
                    </View>
                  </View>

                  <View>
                    <Text style={{ fontSize: 14, fontWeight: '500', color: COLORS.textSecondary, marginBottom: 6 }}>{t('log_unit_rate', 'Unit Rate / Cost (₱)')}</Text>
                    <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#F8FAF5', borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 12 }}>
                      <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.textMuted, marginRight: 4 }}>₱</Text>
                      <TextInput
                        style={{ flex: 1, minHeight: 52, fontSize: 16, fontWeight: '600', color: COLORS.text, paddingVertical: 10 }}
                        value={String(logForm.directRate || '')}
                        onChangeText={v => {
                          const r = parseFloat(v) || 0;
                          const q = parseFloat(logForm.inputQty) || 0;
                          setLogForm(p => ({ ...p, directRate: v, cost: String(Math.round(q * r)) }));
                        }}
                        keyboardType="decimal-pad"
                        placeholder="0"
                        placeholderTextColor={COLORS.textMuted}
                      />
                    </View>
                  </View>

                  {/* Unit Selector Chips */}
                  <View>
                    <Text style={{ fontSize: 13, color: COLORS.textSecondary, fontWeight: '500', marginBottom: 6 }}>Unit:</Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                      {OPERATION_UNITS.map(u => (
                        <TouchableOpacity
                          key={u}
                          style={[
                            { paddingHorizontal: 14, paddingVertical: 7, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff' },
                            canonicalOperationUnit(logForm.inputUnit) === u && { borderColor: COLORS.primary, backgroundColor: COLORS.primaryBg }
                          ]}
                          onPress={() => setLogForm(p => ({ ...p, inputUnit: u }))}
                        >
                          <Text style={{ fontSize: 12.5, fontWeight: '700', color: canonicalOperationUnit(logForm.inputUnit) === u ? COLORS.primary : COLORS.textSecondary }}>{u}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>

                  {/* Estimated Total - Prominent */}
                  <View style={{ marginTop: 4, padding: 14, backgroundColor: '#F0F8EC', borderRadius: RADIUS.md, borderWidth: 1.5, borderColor: COLORS.primaryBorder }}>
                    <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.textSecondary }}>Estimated Total</Text>
                    <Text style={{ fontSize: 24, fontWeight: '700', color: COLORS.primary, marginTop: 2 }}>
                      ₱ {displayedOperationCost.toLocaleString()}
                    </Text>
                  </View>
                </View>
              )}

              {/* Total Operation Cost Banner */}
              <View style={{ backgroundColor: '#1E4D2B', borderRadius: RADIUS.md, padding: SPACING.lg, marginTop: 4 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <View>
                    <Text style={{ fontSize: 12, fontWeight: '600', color: '#D4EAD6', textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('log_total_cost', 'Total Operation Cost')}</Text>
                    <Text style={{ fontSize: 24, fontWeight: '700', color: '#fff', marginTop: 2 }}>₱ {displayedOperationCost.toLocaleString()}</Text>
                  </View>
                  <View style={{ alignItems: 'flex-end', backgroundColor: 'rgba(255,255,255,0.15)', paddingHorizontal: 10, paddingVertical: 6, borderRadius: RADIUS.sm }}>
                    <Text style={{ fontSize: 11, fontWeight: '500', color: '#D4EAD6' }}>{t('log_per_ha', 'Per Hectare')}</Text>
                    <Text style={{ fontSize: 14, fontWeight: '700', color: '#fff', marginTop: 1 }}>
                      ₱ {Math.round(displayedOperationCost / Math.max(parseFloat(logForm.hectares) || 1, 0.1)).toLocaleString()} / ha
                    </Text>
                  </View>
                </View>
              </View>
            </View>

            {/* ── SECTION 4: NOTES ── */}
            <View style={{ gap: 8 }}>
              <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                {t('log_notes_lbl', 'Notes & Remarks')}
              </Text>
              <TextInput
                style={{ minHeight: 64, backgroundColor: '#F8FAF5', borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, color: COLORS.text, textAlignVertical: 'top' }}
                value={logForm.notes || ''}
                onChangeText={v => setLogForm(p => ({ ...p, notes: v }))}
                placeholder={t('log_notes_placeholder', 'Optional notes or remarks on field observations...')}
                placeholderTextColor={COLORS.textMuted}
                multiline
              />
            </View>

            {/* ── SECTION 5: REVIEW & SUBMIT ── */}
            <View style={{ gap: 10, paddingBottom: SPACING.lg }}>
              {!logForm.isGroup && (
                <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                  {t('review_and_submit', 'Review & Submit')}
                </Text>
              )}
              {(!logForm.isGroup || operationLogs.some(log => log.id === logForm.id)) && <TouchableOpacity
                style={{
                  backgroundColor: isSavingLog ? COLORS.primary + '99' : COLORS.primary,
                  borderRadius: RADIUS.md,
                  minHeight: 48,
                  flexDirection: 'row',
                  justifyContent: 'center',
                  alignItems: 'center',
                  gap: 8,
                  ...SHADOW.card
                }}
                disabled={isSavingLog}
                onPress={() => handleSaveLog(true)}
                activeOpacity={0.8}
              >
                {isSavingLog ? (
                  <>
                    <ActivityIndicator size="small" color="#fff" />
                    <Text style={{ fontSize: 15, fontWeight: '700', color: '#fff' }}>
                      {logForm.id ? 'Saving changes...' : (getNetworkStatus() ? 'Recording...' : 'Saving offline...')}
                    </Text>
                  </>
                ) : (
                  <>
                    <Ionicons name={logForm.id ? "checkmark-circle" : (getNetworkStatus() ? "paper-plane" : "save-outline")} size={18} color="#fff" />
                    <Text style={{ fontSize: 15, fontWeight: '700', color: '#fff' }}>
                      {logForm.id
                        ? t('log_save_changes', 'Save Changes')
                        : (getNetworkStatus() ? t('log_record_op', 'Record Operation') : 'Save Offline to Device')}
                    </Text>
                  </>
                )}
              </TouchableOpacity>}

              {operationCapabilities.canDraft && !logForm.isGroup && !operationLogs.some(log => log.id === logForm.id) && (
                <TouchableOpacity
                  style={{
                    backgroundColor: '#FFFBF0',
                    borderWidth: 1.5,
                    borderColor: COLORS.warning,
                    borderRadius: RADIUS.md,
                    minHeight: 46,
                    flexDirection: 'row',
                    justifyContent: 'center',
                    alignItems: 'center',
                    gap: 6,
                    opacity: isSavingLog ? 0.6 : 1
                  }}
                  disabled={isSavingLog}
                  onPress={() => handleSaveLog(false)}
                  activeOpacity={0.8}
                >
                  <Ionicons name="document-text-outline" size={16} color="#C97A00" />
                  <Text style={{ fontSize: 14, fontWeight: '600', color: '#C97A00' }}>
                    {t('log_save_draft', 'Save as Draft')}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </ScrollView>
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Monthly Audit History ──
  if (showCropYearCompilation && canonicalRole(session?.role) === 'SRA_ADMIN') {
    return <CropYearCompilationScreen onClose={() => setShowCropYearCompilation(false)} />;
  }

  if (showAuditHistoryModal) {
    return (
      <AuditHistoryModal
        visible={true}
        onClose={() => setShowAuditHistoryModal(false)}
        onOpenCropYear={canonicalRole(session?.role) === 'SRA_ADMIN' ? () => { setShowAuditHistoryModal(false); setShowCropYearCompilation(true); } : null}
        reports={canonicalRole(session?.role) === 'SRA_ADMIN' ? auditHistoryReports : null}
        hasMore={canonicalRole(session?.role) === 'SRA_ADMIN' && auditHistoryHasMore}
        isLoading={isLoadingAuditHistory}
        onLoadMore={() => loadAuditHistory(true)}
        isOffline={!deviceOnline}
        lastSyncedAt={getSraOfflineSnapshotStatus().syncedAt}
        onOpenQR={(audit) => {
          setShowAuditHistoryModal(false);
          handleViewHistoricalAuditQR(audit);
        }}
      />
    );
  }

  // ── In-App Sub-Screen: Block Farm Fields ──
  if (showFieldsModal) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title="Block Farm Fields"
          subtitle={`${activeRole === 'Farm Manager' ? accessibleFields.length : fields.length} Plots in Farm`}
          onBackPress={() => { setShowFieldsModal(false); setFieldSearch(''); }}
        />
        <View style={{ padding: SPACING.lg, borderBottomWidth: 1, borderBottomColor: COLORS.border, backgroundColor: COLORS.background }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#fff', borderRadius: RADIUS.md, paddingHorizontal: 12, borderWidth: 1, borderColor: COLORS.border }}>
              <Ionicons name="search" size={16} color={COLORS.textMuted} />
              <TextInput 
                placeholder="Search by Field ID or Farm Member name..."
                style={{ flex: 1, paddingVertical: 12, paddingHorizontal: 8, fontSize: 13 }}
                value={fieldSearch}
                onChangeText={setFieldSearch}
              />
              {fieldSearch.length > 0 && (
                <TouchableOpacity onPress={() => setFieldSearch('')}>
                  <Ionicons name="close-circle" size={16} color={COLORS.textMuted} />
                </TouchableOpacity>
              )}
            </View>
          </View>
          {(() => {
            const q = fieldSearch.toLowerCase();
            const sourceFields = activeRole === 'Farm Manager' ? accessibleFields : fields;
            const filtered = sourceFields.filter(f => 
              (f.id || '').toLowerCase().includes(q) || 
              (f.member || '').toLowerCase().includes(q) ||
              (f.memberId && f.memberId.toLowerCase().includes(q))
            );
            const pageSize = 4;
            const totalPages = Math.ceil(filtered.length / pageSize) || 1;
            const curPage = Math.min(fieldsModalPage, totalPages);
            const paginated = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);

            return (
              <>
                {/* Pagination Controls */}
                {totalPages > 1 && (
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.lg, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: COLORS.border, backgroundColor: '#fff' }}>
                    <TouchableOpacity
                      disabled={curPage === 1}
                      onPress={() => setFieldsModalPage(p => Math.max(1, p - 1))}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6, paddingHorizontal: 12, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: curPage === 1 ? COLORS.border : COLORS.primary, backgroundColor: curPage === 1 ? '#F8F9FA' : COLORS.primaryBg, opacity: curPage === 1 ? 0.6 : 1 }}
                    >
                      <Ionicons name="chevron-back" size={14} color={curPage === 1 ? COLORS.textMuted : COLORS.primary} />
                      <Text style={{ fontSize: 12, fontWeight: '700', color: curPage === 1 ? COLORS.textMuted : COLORS.primary }}>Prev</Text>
                    </TouchableOpacity>

                    <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.textSecondary }}>
                      Page {curPage} of {totalPages} ({filtered.length} Fields)
                    </Text>

                    <TouchableOpacity
                      disabled={curPage === totalPages}
                      onPress={() => setFieldsModalPage(p => Math.min(totalPages, p + 1))}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6, paddingHorizontal: 12, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: curPage === totalPages ? COLORS.border : COLORS.primary, backgroundColor: curPage === totalPages ? '#F8F9FA' : COLORS.primaryBg, opacity: curPage === totalPages ? 0.6 : 1 }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '700', color: curPage === totalPages ? COLORS.textMuted : COLORS.primary }}>Next</Text>
                      <Ionicons name="chevron-forward" size={14} color={curPage === totalPages ? COLORS.textMuted : COLORS.primary} />
                    </TouchableOpacity>
                  </View>
                )}
                <ScrollView contentContainerStyle={{ padding: SPACING.lg, gap: 10, paddingBottom: 16 }}>
                  {filtered.length === 0 && (
                    <Text style={s.emptyText}>No fields match your search.</Text>
                  )}
                  {paginated.map(field => (
                    <View key={field.id} style={[s.receiptCard, (selectedField?.id || safeField.id) === field.id && { borderColor: COLORS.primary, backgroundColor: COLORS.primaryBg, marginBottom: 0 }, { marginBottom: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: SPACING.md }]}>
                      <TouchableOpacity style={{ flex: 1 }} onPress={() => {
                        setSelectedField(field);
                        setManagerLedgerScope('selected');
                        updateSessionFieldId(field.id);
                        setShowFieldsModal(false);
                        setFieldSearch('');
                        setFieldsModalPage(1);
                      }}>
                        <View style={s.receiptHeader}>
                          <Text style={[s.receiptTitle, { color: COLORS.text }]}>{field.id}</Text>
                          <Text style={s.receiptId}>{field.ha} Ha</Text>
                        </View>
                        <Text style={{ fontSize: 12, color: COLORS.textMuted, marginTop: 4 }}>
                          Farm Member: <Text style={{ color: COLORS.text, fontWeight: '700' }}>{field.member}</Text>
                          {field.memberId ? (
                            <Text style={{ fontFamily: 'monospace', fontSize: 11, color: COLORS.primary, fontWeight: '700' }}> · ID: {field.memberId}</Text>
                          ) : null}
                        </Text>
                        <Text style={{ fontSize: 12, color: COLORS.textMuted, marginTop: 2 }}>Stage: <Text style={{ color: COLORS.text }}>{field.stage}</Text></Text>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 }}>
                          <View style={[s.syncDot, { backgroundColor: fieldSyncState(field).isSynced ? COLORS.success : '#C97A00' }]} />
                          <Text style={{ fontSize: 11, fontWeight: '600', color: fieldSyncState(field).isSynced ? COLORS.success : '#C97A00' }}>
                            {fieldSyncLabel(field)}
                          </Text>
                        </View>
                      </TouchableOpacity>
                      {activeRole === 'Farm Manager' && (
                        <TouchableOpacity 
                          style={{ padding: 10, backgroundColor: '#fff', borderRadius: 8, borderWidth: 1, borderColor: COLORS.border, marginLeft: 10, alignItems: 'center', justifyContent: 'center' }}
                          onPress={() => {
                            if (field.editStatus?.editable) setShowFieldsModal(false);
                            openAssignModal(field);
                          }}
                          accessibilityLabel={field.editStatus?.editable ? 'Edit Field Ownership' : field.editStatus?.reason || 'Field editing status is unavailable'}
                        >
                          <Ionicons name={field.editStatus?.editable ? 'pencil' : 'lock-closed-outline'} size={16} color={field.editStatus?.editable ? COLORS.primary : COLORS.textMuted} />
                        </TouchableOpacity>
                      )}
                    </View>
                  ))}
                </ScrollView>

                {/* Pagination Controls */}
                {totalPages > 1 && (
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.lg, paddingVertical: 12, borderTopWidth: 1, borderTopColor: COLORS.border, backgroundColor: '#fff' }}>
                    <TouchableOpacity
                      disabled={curPage === 1}
                      onPress={() => setFieldsModalPage(p => Math.max(1, p - 1))}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6, paddingHorizontal: 12, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: curPage === 1 ? COLORS.border : COLORS.primary, backgroundColor: curPage === 1 ? '#F8F9FA' : COLORS.primaryBg, opacity: curPage === 1 ? 0.6 : 1 }}
                    >
                      <Ionicons name="chevron-back" size={14} color={curPage === 1 ? COLORS.textMuted : COLORS.primary} />
                      <Text style={{ fontSize: 12, fontWeight: '700', color: curPage === 1 ? COLORS.textMuted : COLORS.primary }}>Prev</Text>
                    </TouchableOpacity>

                    <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.textSecondary }}>
                      Page {curPage} of {totalPages} ({filtered.length} Fields)
                    </Text>

                    <TouchableOpacity
                      disabled={curPage === totalPages}
                      onPress={() => setFieldsModalPage(p => Math.min(totalPages, p + 1))}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6, paddingHorizontal: 12, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: curPage === totalPages ? COLORS.border : COLORS.primary, backgroundColor: curPage === totalPages ? '#F8F9FA' : COLORS.primaryBg, opacity: curPage === totalPages ? 0.6 : 1 }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '700', color: curPage === totalPages ? COLORS.textMuted : COLORS.primary }}>Next</Text>
                      <Ionicons name="chevron-forward" size={14} color={curPage === totalPages ? COLORS.textMuted : COLORS.primary} />
                    </TouchableOpacity>
                  </View>
                )}
              </>
            );
          })()}
        
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Log Revision History & Audit Trail ──
  const closeLogAuditTrail = () => {
    setShowLogAuditModal(false);
    setActiveLogForAudit(null);
    if (auditTrailReturnTarget) {
      restoreLedgerTarget(auditTrailReturnTarget);
      setAuditTrailReturnTarget(null);
    }
  };

  if (showLogAuditModal) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title="Log Audit Trail"
          subtitle={`#${activeLogForAudit?.id || ''} · ${activeLogForAudit?.operationName || activeLogForAudit?.activity || ''}`}
          onBackPress={closeLogAuditTrail}
        />
        <ScrollView contentContainerStyle={{ padding: SPACING.lg, gap: 14, paddingBottom: 32 }}>
            {/* Log Header Summary */}
            <View style={{ backgroundColor: '#F9FAF7', borderRadius: RADIUS.md, padding: 14, borderWidth: 1, borderColor: COLORS.border }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text, flex: 1, marginRight: 12 }}>
                  {activeLogForAudit?.operationName || activeLogForAudit?.activity}
                </Text>
                <Text style={{ fontSize: 14, fontWeight: '800', color: COLORS.primary }}>
                  ₱{Number(activeLogForAudit?.totalCost != null ? activeLogForAudit?.totalCost : activeLogForAudit?.cost || 0).toLocaleString()}
                </Text>
              </View>
              <Text style={{ fontSize: 12, color: COLORS.textSecondary, marginTop: 4 }}>
                {activeLogForAudit?.stageName || `Stage ${activeLogForAudit?.stageNumber || 1}`} · {activeLogForAudit?.date || activeLogForAudit?.period} · {activeLogForAudit?.hectares} Ha · {activeLogForAudit?.people} Workers
              </Text>
            </View>

            {/* Audit History Timeline */}
            <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text, textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 4 }}>
              Revision History ({activeLogForAudit?.amendments?.length || 0} Amendment{activeLogForAudit?.amendments?.length !== 1 ? 's' : ''})
            </Text>

            {(!activeLogForAudit?.amendments || activeLogForAudit.amendments.length === 0) ? (
              <View style={{ alignItems: 'center', paddingVertical: 24, gap: 6 }}>
                <Ionicons name="checkmark-circle-outline" size={36} color={COLORS.success} />
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Original Immutable Entry</Text>
                <Text style={{ fontSize: 11.5, color: COLORS.textMuted, textAlign: 'center', maxWidth: 280 }}>
                  This operation log has not undergone any administrative amendments since submission.
                </Text>
              </View>
            ) : (
              activeLogForAudit.amendments.map((am, aIdx) => {
                const editor = amendmentEditor(am, users);
                const presentedChanges = formatAmendmentChanges(am.changes);
                return (
                <View key={am.amendmentId || aIdx} style={{ backgroundColor: '#FFF', borderRadius: RADIUS.md, padding: 14, borderWidth: 1, borderColor: '#E2E8DC', gap: 8, ...SHADOW.sm }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: '#EBF3FB', alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ fontSize: 11, fontWeight: '900', color: '#0B63B7' }}>{aIdx + 1}</Text>
                      </View>
                      <View>
                        <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text }}>{editor.name}</Text>
                        <Text style={{ fontSize: 10.5, color: COLORS.textMuted }}>{editor.role}</Text>
                      </View>
                    </View>
                    <Text style={{ fontSize: 10, color: COLORS.textMuted }}>{formatAmendmentDate(am.amendedAt, true)}</Text>
                  </View>

                  <View style={{ backgroundColor: '#F8FAF5', padding: 8, borderRadius: RADIUS.xs, gap: 2 }}>
                    <Text style={{ fontSize: 10, fontWeight: '700', color: COLORS.textSecondary }}>REASON FOR CORRECTION:</Text>
                    <Text style={{ fontSize: 11.5, color: COLORS.text, fontWeight: '600' }}>"{am.reason}"</Text>
                  </View>

                  {presentedChanges.length > 0 && (
                    <View style={{ gap: 3, marginTop: 2 }}>
                      <Text style={{ fontSize: 10, fontWeight: '700', color: COLORS.textMuted }}>CHANGES</Text>
                      {presentedChanges.map((change, cIdx) => change.kind === 'group' ? (
                        <View key={`${change.label}-${cIdx}`} style={{ paddingVertical: 5, gap: 5 }}>
                          <Text style={{ fontSize: 12, color: COLORS.text, fontWeight: '800' }}>{change.label}</Text>
                          {change.items.map((item, itemIndex) => (
                            <View key={`${item.label}-${itemIndex}`} style={{ backgroundColor: '#F8FAF5', padding: 8, borderRadius: RADIUS.xs }}>
                              <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text }}>{item.label}{item.action ? ` · ${item.action}` : ''}</Text>
                              {item.before ? <Text style={{ fontSize: 11, color: COLORS.textSecondary, marginTop: 2 }}>{item.before}</Text> : null}
                              {item.after ? <Text style={{ fontSize: 11, color: COLORS.primary, fontWeight: '700' }}>→ {item.after}</Text> : null}
                              {(item.details || []).map((detail, detailIndex) => <Text key={detailIndex} style={{ fontSize: 10.5, color: COLORS.textSecondary }}>{detail.label}: {detail.before} → {detail.after}</Text>)}
                            </View>
                          ))}
                        </View>
                      ) : (
                        <View key={`${change.field}-${cIdx}`} style={{ paddingVertical: 5, borderBottomWidth: 0.5, borderBottomColor: '#F0F0F0' }}>
                          <Text style={{ fontSize: 11, color: COLORS.textSecondary, fontWeight: '700' }}>{change.label}</Text>
                          <Text style={{ fontSize: 11.5, color: COLORS.text, marginTop: 2 }}>{change.before} → <Text style={{ color: COLORS.primary, fontWeight: '800' }}>{change.after}</Text></Text>
                        </View>
                      ))}
                    </View>
                  )}
                </View>
              );})
            )}

            <TouchableOpacity
              style={[s.submitBtn, { marginTop: 12 }]}
              onPress={closeLogAuditTrail}
            >
              <Text style={s.submitBtnText}>Close Audit Trail</Text>
            </TouchableOpacity>
          </ScrollView>
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Field Parcel Allocation ──
  if (showManagerAssignModal) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title={managerAssignForm.isEditing ? 'Edit Field Plot & Ownership' : 'Enroll New Field Plot'}
          subtitle={managerAssignForm.isEditing ? 'Modify plot specifications and assigned member' : 'Register an individual sugarcane field and assign its field owner'}
          onBackPress={() => {
            setShowOwnerDropdown(false);
            setShowManagerAssignModal(false);
          }}
        />
        <ScrollView style={{ paddingHorizontal: SPACING.lg }} showsVerticalScrollIndicator={false}>
            <View style={{ gap: 16, paddingVertical: 16 }}>

              {/* 1. Field Plot ID (Web Parity) */}
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Field Plot ID</Text>
                  <View style={{ backgroundColor: '#F3F4F6', paddingHorizontal: 7, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                    <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.textMuted }}>
                      {managerAssignForm.isEditing ? 'Existing Plot' : 'System generated'}
                    </Text>
                  </View>
                </View>
                <View style={{ backgroundColor: '#F9FAFB', borderWidth: 1.2, borderColor: '#E5E7EB', borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 11, flexDirection: 'row', alignItems: 'center', gap: 9 }}>
                  <Ionicons name="barcode-outline" size={17} color={COLORS.textMuted} />
                  <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.textSecondary, fontFamily: 'monospace' }}>
                    {managerAssignForm.isEditing ? managerAssignForm.fieldId : 'Generated after enrollment'}
                  </Text>
                </View>
                <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                  {managerAssignForm.isEditing ? 'Permanent plot identifier.' : 'Generated by the server after enrollment.'}
                </Text>
              </View>

              {/* 2. Parent Block Farm (Web Parity) */}
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>
                    Parent Block Farm <Text style={{ color: COLORS.required }}>*</Text>
                  </Text>
                    <View style={{ backgroundColor: COLORS.primaryBg, paddingHorizontal: 7, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                      <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.primary }}>Assigned Cluster</Text>
                    </View>
                </View>

                  <View style={{ backgroundColor: '#F9FAFB', borderWidth: 1.2, borderColor: '#E5E7EB', borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 11, flexDirection: 'row', alignItems: 'center', gap: 9 }}>
                    <Ionicons name="business-outline" size={17} color={COLORS.primary} />
                    <Text style={{ flex: 1, fontSize: 13.5, fontWeight: '700', color: COLORS.text }}>
                      {managerSelectedFarm
                        ? `${managerSelectedFarm.name || managerSelectedFarm.id} (${managerSelectedFarm.code || managerSelectedFarm.id})`
                        : 'Assigned Block Farm unavailable'}
                    </Text>
                  </View>
                <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                  {canSaveManagerPlot
                    ? 'Automatically assigned from your Farm Manager account.'
                    : 'No active assigned Block Farm is available. Refresh or contact your SRA Admin.'}
                </Text>
              </View>

              {/* 3. Assigned Field Owner (Dropdown with Assign Later option) */}
              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>
                  Assigned Field Owner
                </Text>

                {(() => {
                  const eligibleMembers = users.filter(user => {
                    const role = canonicalRole(user.role);
                    const userId = user.employeeId || user.id;
                    return String(user.status || 'ACTIVE').toUpperCase() !== 'ARCHIVED' && (
                      role === 'MEMBER_FARMER' || (role === 'FARM_MANAGER' && userId === sessionUserId)
                    );
                  });
                  const selectedOwner = managerAssignForm.userId ? users.find(u => {
                    const uid = u.employeeId || u.id;
                    return uid === managerAssignForm.userId || u.id === managerAssignForm.userId || u.employeeId === managerAssignForm.userId;
                  }) : null;

                  return (
                    <View>
                      {/* Dropdown Selector Trigger */}
                      <TouchableOpacity
                        onPress={() => setShowOwnerDropdown(prev => !prev)}
                        activeOpacity={0.8}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          backgroundColor: '#FFFFFF',
                          borderWidth: 1.2,
                          borderColor: showOwnerDropdown ? COLORS.primary : '#D1D5DB',
                          borderRadius: RADIUS.md,
                          paddingHorizontal: 12,
                          paddingVertical: 10,
                          minHeight: 50,
                          ...SHADOW.sm
                        }}
                      >
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, paddingRight: 8 }}>
                          <View style={{
                            width: 34,
                            height: 34,
                            borderRadius: 17,
                            backgroundColor: selectedOwner ? COLORS.primaryBg : '#F3F4F6',
                            alignItems: 'center',
                            justifyContent: 'center'
                          }}>
                            <Ionicons
                              name={selectedOwner ? "person" : "person-outline"}
                              size={17}
                              color={selectedOwner ? COLORS.primary : COLORS.textMuted}
                            />
                          </View>
                          <View style={{ flex: 1 }}>
                            {selectedOwner ? (
                              <View>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                  <Text style={{ fontSize: 13.5, fontWeight: '700', color: COLORS.text, flexShrink: 1 }}>
                                    {selectedOwner.name || selectedOwner.displayName}
                                  </Text>
                                  <View style={{
                                    backgroundColor: canonicalRole(selectedOwner.role) === 'FARM_MANAGER' ? '#FEF3C7' : '#EBF7EE',
                                    paddingHorizontal: 6,
                                    paddingVertical: 1.5,
                                    borderRadius: RADIUS.xs
                                  }}>
                                    <Text style={{
                                      fontSize: 9.5,
                                      fontWeight: '800',
                                      color: canonicalRole(selectedOwner.role) === 'FARM_MANAGER' ? '#B45309' : COLORS.primary
                                    }}>
                                      {canonicalRole(selectedOwner.role) === 'FARM_MANAGER' ? 'Manager' : 'Member'}
                                    </Text>
                                  </View>
                                </View>
                                <Text selectable style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 1 }}>
                                  {selectedOwner.contact || selectedOwner.mobile || (selectedOwner.employeeId || selectedOwner.id)}
                                </Text>
                              </View>
                            ) : (
                              <View>
                                <Text style={{ fontSize: 13.5, fontWeight: '600', color: COLORS.textSecondary }}>
                                  Unassigned (Can assign later)...
                                </Text>
                                <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 1 }}>
                                  No owner assigned · Tap to select
                                </Text>
                              </View>
                            )}
                          </View>
                        </View>
                        <Ionicons
                          name={showOwnerDropdown ? "chevron-up" : "chevron-down"}
                          size={19}
                          color={showOwnerDropdown ? COLORS.primary : COLORS.textMuted}
                        />
                      </TouchableOpacity>

                      {/* Dropdown Options List */}
                      {showOwnerDropdown && (
                        <View style={{
                          marginTop: 6,
                          backgroundColor: '#FFFFFF',
                          borderRadius: RADIUS.md,
                          borderWidth: 1.2,
                          borderColor: '#D1D5DB',
                          overflow: 'hidden',
                          ...SHADOW.card,
                          maxHeight: 250
                        }}>
                          <ScrollView nestedScrollEnabled={true} style={{ maxHeight: 250 }} showsVerticalScrollIndicator={true}>
                            {/* Option 1: Unassigned (Can assign later) */}
                            <TouchableOpacity
                              onPress={() => {
                                setManagerAssignForm(prev => ({ ...prev, userId: '' }));
                                setShowOwnerDropdown(false);
                              }}
                              activeOpacity={0.8}
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                padding: 12,
                                backgroundColor: !managerAssignForm.userId ? '#F0F8EC' : '#FFFFFF',
                                borderBottomWidth: 1,
                                borderBottomColor: '#F3F4F6',
                                gap: 10
                              }}
                            >
                              <View style={{
                                width: 32,
                                height: 32,
                                borderRadius: 16,
                                backgroundColor: !managerAssignForm.userId ? COLORS.primaryBg : '#F3F4F6',
                                alignItems: 'center',
                                justifyContent: 'center'
                              }}>
                                <Ionicons
                                  name="time-outline"
                                  size={16}
                                  color={!managerAssignForm.userId ? COLORS.primary : COLORS.textMuted}
                                />
                              </View>
                              <View style={{ flex: 1 }}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                  <Text style={{ fontSize: 13, fontWeight: !managerAssignForm.userId ? '800' : '600', color: !managerAssignForm.userId ? COLORS.primary : COLORS.text }}>
                                    Unassigned (Can assign later)
                                  </Text>
                                  <View style={{ backgroundColor: '#F3F4F6', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs }}>
                                    <Text style={{ fontSize: 9.5, fontWeight: '800', color: COLORS.textMuted }}>
                                      Assign Later
                                    </Text>
                                  </View>
                                </View>
                                <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 1 }}>
                                  Leave owner unallocated · Assign anytime later
                                </Text>
                              </View>
                              {!managerAssignForm.userId && (
                                <Ionicons name="checkmark-circle" size={18} color={COLORS.primary} />
                              )}
                            </TouchableOpacity>

                            {/* Registered Member Options */}
                            {eligibleMembers.map((member, idx) => {
                              const memberId = member.employeeId || member.id;
                              const isSelected = managerAssignForm.userId === memberId || managerAssignForm.userId === member.id || managerAssignForm.userId === member.employeeId;
                              const role = canonicalRole(member.role);
                              const isManagerRole = role === 'FARM_MANAGER';
                              const isLast = idx === eligibleMembers.length - 1;

                              return (
                                <TouchableOpacity
                                  key={memberId}
                                  onPress={() => {
                                    setManagerAssignForm(prev => ({ ...prev, userId: memberId }));
                                    setShowOwnerDropdown(false);
                                  }}
                                  activeOpacity={0.8}
                                  style={{
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    padding: 12,
                                    backgroundColor: isSelected ? '#F0F8EC' : '#FFFFFF',
                                    borderBottomWidth: isLast ? 0 : 1,
                                    borderBottomColor: '#F3F4F6',
                                    gap: 10
                                  }}
                                >
                                  <View style={{
                                    width: 32,
                                    height: 32,
                                    borderRadius: 16,
                                    backgroundColor: isSelected ? COLORS.primaryBg : '#F3F4F6',
                                    alignItems: 'center',
                                    justifyContent: 'center'
                                  }}>
                                    <Ionicons
                                      name="person"
                                      size={15}
                                      color={isSelected ? COLORS.primary : COLORS.textMuted}
                                    />
                                  </View>
                                  <View style={{ flex: 1 }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                      <Text style={{ fontSize: 13, fontWeight: isSelected ? '800' : '600', color: isSelected ? COLORS.primary : COLORS.text }}>
                                        {member.name || member.displayName}
                                      </Text>
                                      <View style={{ backgroundColor: isManagerRole ? '#FEF3C7' : '#EBF7EE', paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: RADIUS.xs }}>
                                        <Text style={{ fontSize: 9.5, fontWeight: '800', color: isManagerRole ? '#B45309' : COLORS.primary }}>
                                          {isManagerRole ? 'Manager' : 'Member'}
                                        </Text>
                                      </View>
                                    </View>
                                    <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 1 }}>
                                      {member.contact || member.mobile || memberId}
                                    </Text>
                                  </View>
                                  {isSelected && (
                                    <Ionicons name="checkmark-circle" size={18} color={COLORS.primary} />
                                  )}
                                </TouchableOpacity>
                              );
                            })}
                          </ScrollView>
                        </View>
                      )}
                    </View>
                  );
                })()}

                <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                  Select a registered Farm Member, assign yourself, or leave unassigned to assign later.
                </Text>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>
                  Plot Area <Text style={{ color: COLORS.required }}>*</Text>
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#FFFFFF', borderWidth: 1.2, borderColor: '#D1D5DB', borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 10, minHeight: 46 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                    <Ionicons name="scan-outline" size={17} color={COLORS.primary} />
                    <TextInput
                      style={{ flex: 1, fontSize: 15, fontWeight: '800', color: COLORS.text, padding: 0 }}
                      placeholder="1.50"
                      placeholderTextColor={COLORS.textMuted}
                      keyboardType="numeric"
                      value={managerAssignForm.ha}
                      onChangeText={value => setManagerAssignForm({ ...managerAssignForm, ha: value })}
                    />
                  </View>
                  <View style={{ backgroundColor: '#F3F4F6', paddingHorizontal: 9, paddingVertical: 4, borderRadius: RADIUS.xs }}>
                    <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text }}>ha</Text>
                  </View>
                </View>
                <View style={{ flexDirection: 'row', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
                  {['0.50', '1.00', '1.50', '2.00', '3.00'].map(value => (
                    <TouchableOpacity
                      key={value}
                      onPress={() => setManagerAssignForm(previous => ({ ...previous, ha: value }))}
                      style={{
                        paddingHorizontal: 9,
                        paddingVertical: 4,
                        borderRadius: RADIUS.xs,
                        backgroundColor: managerAssignForm.ha === value ? COLORS.primaryBg : '#F3F4F6',
                        borderWidth: 1,
                        borderColor: managerAssignForm.ha === value ? COLORS.primary : '#E5E7EB'
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: managerAssignForm.ha === value ? '800' : '600', color: managerAssignForm.ha === value ? COLORS.primary : COLORS.textMuted }}>
                        {value} ha
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                  {managerAvailableAreaHa == null
                    ? 'Enter a valid area in hectares (> 0).'
                    : `Maximum available allocation: ${managerAvailableAreaHa.toFixed(2)} ha.`}
                </Text>
              </View>

              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Crop Year Cycle</Text>
                  <View style={{ backgroundColor: '#F3F4F6', paddingHorizontal: 7, paddingVertical: 2, borderRadius: RADIUS.xs }}>
                    <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.textMuted }}>Preview only</Text>
                  </View>
                </View>
                <View style={{ backgroundColor: '#F9FAFB', borderWidth: 1.2, borderColor: '#E5E7EB', borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 11, flexDirection: 'row', alignItems: 'center', gap: 9 }}>
                  <Ionicons name="calendar-outline" size={17} color={COLORS.textMuted} />
                  <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.textSecondary }}>
                    {`${new Date().getFullYear()}–${new Date().getFullYear() + 1}`}
                  </Text>
                </View>
                <Text style={{ fontSize: 11, color: COLORS.textMuted }}>
                  Preview only. The server sets the canonical year when the field is enrolled.
                </Text>
              </View>
            </View>
          </ScrollView>

          <View style={{ paddingHorizontal: SPACING.lg, paddingVertical: 14, borderTopWidth: 1, borderTopColor: '#E5E7EB', backgroundColor: '#FFFFFF', flexDirection: 'row', gap: 10 }}>
            <TouchableOpacity
              style={{ flex: 1, minHeight: 48, borderWidth: 1.2, borderColor: '#D1D5DB', borderRadius: RADIUS.md, backgroundColor: '#F9FAFB', alignItems: 'center', justifyContent: 'center', opacity: isAssigningPlot ? 0.5 : 1 }}
              disabled={isAssigningPlot}
              onPress={() => {
                setShowOwnerDropdown(false);
                setShowManagerAssignModal(false);
              }}
            >
              <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.submitBtn, !canSaveManagerPlot && { opacity: 0.5 }, isAssigningPlot && { opacity: 0.85, backgroundColor: COLORS.primaryDark }]}
              disabled={isAssigningPlot || !canSaveManagerPlot}
              onPress={async () => {
                if (!canSaveManagerPlot) {
                  Alert.alert('Assigned Block Farm Required', 'An active assigned Block Farm is required. Refresh or contact your SRA Admin.');
                  return;
                }
                const rawInput = (managerAssignForm.userId || '').trim();
                const rawFieldId = (managerAssignForm.fieldId || '').trim().toUpperCase();
                const rawHa = (managerAssignForm.ha || '').trim();

                if (!rawHa || (managerAssignForm.isEditing && !rawFieldId)) {
                  Alert.alert('Required Fields', 'Please complete the land area.');
                  return;
                }
                if (managerAssignForm.isEditing && !/^[A-Za-z0-9_-]{3,80}$/.test(rawFieldId)) {
                  Alert.alert('Invalid Field ID', 'The existing Field ID is invalid.');
                  return;
                }

                const parsedHa = parseFloat(rawHa);
                if (isNaN(parsedHa) || parsedHa <= 0 || parsedHa > 500) {
                  Alert.alert('Invalid Hectares', 'Please enter a valid land area greater than 0 (e.g., 1.5 Ha).');
                  return;
                }
                if (managerAvailableAreaHa != null && parsedHa > managerAvailableAreaHa + 0.0001) {
                  Alert.alert('Area Exceeds Block Farm', `Only ${managerAvailableAreaHa.toFixed(2)} ha remains available in this Block Farm.`);
                  return;
                }

                let memberDisplayName = 'Unassigned';
                let memberIdVal = null;
                let memberContactVal = '';
                if (rawInput && rawInput.toLowerCase() !== 'unassigned') {
                  const matchedUser = findUserByIdOrContact(rawInput);
                  if (!matchedUser) {
                    Alert.alert('Farm Member Unavailable', 'The selected Farm Member is no longer available. Refresh and select an authorized member again.');
                    return;
                  }
                  memberDisplayName = matchedUser.name || matchedUser.displayName || 'Unassigned';
                  memberIdVal = matchedUser.employeeId || matchedUser.id || matchedUser.contact || null;
                  memberContactVal = matchedUser.contact || matchedUser.mobile || '';
                }

                const existingIdx = fields.findIndex(field => field.id.toUpperCase() === rawFieldId);
                if (managerAssignForm.isEditing && existingIdx === -1) {
                  Alert.alert('Field Not Found', `Field plot ${rawFieldId} does not exist in the database.`);
                  return;
                }

                const existingField = existingIdx >= 0 ? fields[existingIdx] : null;
                const matchedFarm = managerSelectedFarm;
                const activeFarmName = matchedFarm.name || matchedFarm.id;

                const fieldPayload = {
                  ...(existingField || {}),
                  ...(managerAssignForm.isEditing ? { id: rawFieldId } : {}),
                  blockFarmId: matchedFarm.id,
                  blockFarm: activeFarmName,
                  memberId: memberIdVal,
                  memberUserId: memberIdVal,
                  userId: memberIdVal,
                  memberName: memberDisplayName,
                  member: memberDisplayName,
                  memberContact: memberContactVal,
                  ha: parsedHa,
                  synced: true,
                  lastSync: 'Just now'
                };

                setIsAssigningPlot(true);
                try {
                  const result = await saveFieldPlot(fieldPayload, !managerAssignForm.isEditing);
                  if (!result || !result.success) {
                    Alert.alert('Validation Error', result?.message || 'Failed to save field plot.');
                    return;
                  }
                  if (result.queued) {
                    setShowManagerAssignModal(false);
                    setShowOwnerDropdown(false);
                    Alert.alert('Field edit queued', 'The edit will apply when the server confirms the field is still editable.');
                    return;
                  }
                  if (selectedField?.id === rawFieldId || !managerAssignForm.isEditing) setSelectedField(result.field);
                  setShowManagerAssignModal(false);
                  setShowOwnerDropdown(false);
                  Alert.alert(
                    'Plot Allocated Successfully',
                    managerAssignForm.isEditing
                      ? `Field plot ${rawFieldId} updated successfully${memberIdVal ? ` and assigned to ${memberDisplayName} (${memberIdVal}).` : ' (Unassigned).'}`
                      : `Field plot ${result.field.id} (${parsedHa} Ha) successfully enrolled${memberIdVal ? ` and assigned to ${memberDisplayName}.` : ' (Unassigned - can assign later).'}`
                  );
                  setManagerAssignForm({ userId: '', fieldId: '', blockFarm: '', blockFarmId: '', ha: '1.5', isEditing: false });
                } catch (error) {
                  Alert.alert('Error', error?.message || 'An unexpected error occurred while allocating field plot.');
                } finally {
                  setIsAssigningPlot(false);
                }
              }}
            >
              {isAssigningPlot ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                  <ActivityIndicator size="small" color="#FFFFFF" />
                  <Text style={s.submitBtnText}>{managerAssignForm.isEditing ? 'Updating Plot & Assignment...' : 'Registering & Allocating Plot...'}</Text>
                </View>
              ) : (
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                  <Ionicons name="checkmark-circle-outline" size={16} color="#FFFFFF" />
                  <Text style={s.submitBtnText}>{managerAssignForm.isEditing ? 'Save Changes' : 'Enroll Field Plot'}</Text>
                </View>
              )}
            </TouchableOpacity>
          </View>
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Pending Farmer Registrations ──
  if (showPendingModal) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title="Pending Users"
          subtitle={`${pendingUsersList.length} account(s) awaiting approval or phone verification`}
          onBackPress={() => setShowPendingModal(false)}
        />
        <ScrollView style={{ paddingHorizontal: SPACING.lg, paddingBottom: 20 }}>
            {pendingUsersList.length === 0 ? (
              <View style={{ padding: 28, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="checkmark-circle-outline" size={44} color={COLORS.success} />
                <Text style={{ fontSize: 14, fontWeight: '800', color: COLORS.text, marginTop: 8 }}>All Pending Users Processed</Text>
                <Text style={{ fontSize: 12, color: COLORS.textMuted, textAlign: 'center', marginTop: 4 }}>
                  No account approvals or phone-verification reviews are waiting in your scope.
                </Text>
              </View>
            ) : (
              pendingUsersList.map(u => {
                const pendingKey = u.employeeId || u.id || u.contact;
                const requestedFarmId = u.requestedBlockFarmId
                  || canonicalBlockFarms.find(farm => farm.name === u.blockFarm)?.id
                  || '';
                const selectedPendingFarmId = pendingFarmSelections[pendingKey] ?? requestedFarmId;
                const isPendingRegistration = String(u.status || '').toUpperCase() === 'PENDING';
                const requiresPhoneVerification = u.phoneVerified !== true;
                const actorRole = canonicalRole(session?.role || session?.roleKey);
                const targetRole = canonicalRole(u.canonicalRole || u.role) || 'MEMBER_FARMER';
                const reviewFarmId = requestedFarmId || u.affiliatedBlockFarmId || u.assignment?.blockFarmId || '';
                const managerOwnsReviewFarm = canonicalBlockFarms.some(farm => (
                  String(farm.id) === String(reviewFarmId)
                  && String(farm.managerUserId || '').trim() === String(session?.employeeId || session?.id || '').trim()
                ));
                const canVerifyPhone = actorRole === 'SUPER_ADMIN'
                  || (actorRole === 'SRA_ADMIN' && ['MEMBER_FARMER', 'FARM_MANAGER'].includes(targetRole))
                  || (actorRole === 'FARM_MANAGER' && targetRole === 'MEMBER_FARMER' && managerOwnsReviewFarm);
                const verificationReasonCode = pendingVerificationReasonCodes[pendingKey] || DEFAULT_PHONE_VERIFICATION_REASON;
                const verificationReasonDetails = pendingVerificationReasonDetails[pendingKey] || '';
                const verificationDecision = requiresPhoneVerification ? (pendingVerificationDecisions[pendingKey] || 'NOW') : 'NOW';
                const canAssignField = isPendingRegistration && targetRole === 'MEMBER_FARMER' && actorRole === 'FARM_MANAGER';
                const fieldAssignmentMode = pendingFieldAssignmentModes[pendingKey] || 'LATER';
                const assigningFieldNow = canAssignField && fieldAssignmentMode === 'NOW' && (!requiresPhoneVerification || verificationDecision !== 'LATER');
                const fieldAreaHa = Number(pendingFieldAreas[pendingKey]);
                const invalidFieldArea = assigningFieldNow && (!Number.isFinite(fieldAreaHa) || fieldAreaHa < 0.01 || fieldAreaHa > 500);
                return (
                <View key={u.contact} style={{
                  backgroundColor: '#fff',
                  borderWidth: 1.5,
                  borderColor: '#E2EBDC',
                  borderRadius: RADIUS.lg,
                  padding: 14,
                  marginBottom: 10,
                  ...SHADOW.xs
                }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 15, fontWeight: '900', color: COLORS.text }}>{u.name}</Text>
                      <Text style={{ fontSize: 12, color: COLORS.textMuted, marginTop: 1 }}>
                        <Ionicons name="call-outline" size={12} color={COLORS.textMuted} /> {u.contact}
                      </Text>
                    </View>
                    <View style={{ backgroundColor: '#EBF7EE', paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: '#B7E4C7' }}>
                      <Text style={{ fontSize: 10.5, fontWeight: '800', color: COLORS.primary }}>{u.role || 'Farm Member'}</Text>
                    </View>
                  </View>

                  <View style={{ backgroundColor: '#F9FAF7', padding: 8, borderRadius: RADIUS.md, marginVertical: 6, gap: 4 }}>
                    <Text style={{ fontSize: 11, color: COLORS.textSecondary }}>
                      <Text style={{ fontWeight: '700' }}>Block Farm:</Text> {blockFarmDisplayName(accountBlockFarmId(u), canonicalBlockFarms, 'No block farm assigned')}
                    </Text>
                    <Text style={{ fontSize: 11, color: COLORS.textSecondary }}>
                      <Text style={{ fontWeight: '700' }}>Allocated Plot:</Text> {u.assignment?.fieldIds?.join(', ') || u.assignment?.fieldId || u.fieldId || 'No plot allocated yet'}
                    </Text>
                    <Text style={{ fontSize: 10.5, color: COLORS.textMuted }}>
                      <Text style={{ fontWeight: '700' }}>Applied:</Text> {u.regDate || 'Recently'}
                    </Text>
                  </View>

                  {isPendingRegistration && <>
                  <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.text, marginTop: 4, marginBottom: 6 }}>Assign Block Farm</Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                    {canonicalBlockFarms.filter(farm => String(farm.status || 'ACTIVE').toUpperCase() === 'ACTIVE').map(farm => {
                      const selected = selectedPendingFarmId === farm.id;
                      return (
                        <TouchableOpacity
                          key={farm.id}
                          disabled={pendingActionLoading}
                          onPress={() => setPendingFarmSelections(current => ({ ...current, [pendingKey]: farm.id }))}
                          style={{
                            borderWidth: 1,
                            borderColor: selected ? COLORS.primary : COLORS.border,
                            backgroundColor: selected ? COLORS.primaryBg : '#fff',
                            borderRadius: RADIUS.md,
                            paddingHorizontal: 10,
                            paddingVertical: 8
                          }}
                        >
                          <Text style={{ fontSize: 11, fontWeight: '700', color: selected ? COLORS.primary : COLORS.textSecondary }}>
                            {farm.name || farm.code || farm.id}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                  {!selectedPendingFarmId && (
                    <Text style={{ color: '#B45309', fontSize: 10.5, marginBottom: 8 }}>Select the member's Block Farm before approval.</Text>
                  )}
                  </>}

                  {canAssignField && (!requiresPhoneVerification || verificationDecision !== 'LATER') && (
                    <View style={{ marginTop: 8, gap: 6 }}>
                      <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.text }}>Field assignment after approval</Text>
                      {[
                        { value: 'LATER', label: 'Approve and assign later' },
                        { value: 'NOW', label: 'Approve and assign field' }
                      ].map(option => {
                        const selected = fieldAssignmentMode === option.value;
                        return (
                          <TouchableOpacity key={option.value} disabled={pendingActionLoading}
                            accessibilityRole="radio" accessibilityState={{ selected }}
                            onPress={() => setPendingFieldAssignmentModes(current => ({ ...current, [pendingKey]: option.value }))}
                            style={{ borderWidth: 1, borderColor: selected ? COLORS.primary : COLORS.border, backgroundColor: selected ? COLORS.primaryBg : '#fff', borderRadius: RADIUS.md, padding: 10 }}>
                            <Text style={{ fontSize: 11, fontWeight: '800', color: selected ? COLORS.primary : COLORS.textSecondary }}>{option.label}</Text>
                          </TouchableOpacity>
                        );
                      })}
                      {assigningFieldNow ? (
                        <View style={{ borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, padding: 10, gap: 6 }}>
                          <Text style={{ fontSize: 11, fontWeight: '800', color: COLORS.text }}>Add field for {u.name}</Text>
                          <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.text }}>Plot area (ha)</Text>
                          <TextInput value={pendingFieldAreas[pendingKey] || ''} keyboardType="decimal-pad"
                            accessibilityLabel={`Plot area in hectares for ${u.name}`} editable={!pendingActionLoading}
                            placeholder="1.50" placeholderTextColor={COLORS.textMuted}
                            onChangeText={value => setPendingFieldAreas(current => ({ ...current, [pendingKey]: value }))}
                            style={{ borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, padding: 10, color: COLORS.text, fontSize: 12 }} />
                          {invalidFieldArea && <Text style={{ fontSize: 10.5, color: '#B45309' }}>Enter an area between 0.01 and 500 hectares.</Text>}
                          <Text style={{ fontSize: 10.5, color: COLORS.textMuted }}>The field belongs to this member in the selected Block Farm. A Field ID and first Crop Year Cycle are created on approval.</Text>
                        </View>
                      ) : <Text style={{ fontSize: 10.5, color: COLORS.textMuted }}>Activate the account now. Add its field later in the field registry.</Text>}
                    </View>
                  )}

                  {requiresPhoneVerification && (
                    <View style={{ backgroundColor: '#FFF7E6', borderWidth: 1, borderColor: '#F3C969', borderRadius: RADIUS.md, padding: 10, marginTop: 4 }}>
                      <Text style={{ color: '#92400E', fontSize: 11.5, fontWeight: '800' }}>Phone not verified by SMS</Text>
                      {canVerifyPhone ? (
                        <>
                          <Text style={{ color: COLORS.text, fontSize: 10.5, fontWeight: '800', marginTop: 7, marginBottom: 5 }}>
                            Reviewer comment {isOtherPhoneVerificationReason(verificationReasonCode) ? '(required)' : '(optional)'}
                          </Text>
                          <TextInput
                            value={verificationReasonDetails}
                            onChangeText={value => setPendingVerificationReasonDetails(current => ({ ...current, [pendingKey]: value }))}
                            editable={!pendingActionLoading}
                            maxLength={500}
                            multiline
                            placeholder="Add a short note about how you confirmed this number."
                            placeholderTextColor={COLORS.textMuted}
                            style={{ minHeight: 72, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#fff', borderRadius: RADIUS.md, padding: 9, fontSize: 11.5, color: COLORS.text, textAlignVertical: 'top' }}
                          />
                          <Text style={{ color: COLORS.text, fontSize: 10.5, fontWeight: '800', marginTop: 9, marginBottom: 5 }}>How did you verify the number?</Text>
                          <View style={{ gap: 5 }}>
                            {PHONE_VERIFICATION_REASONS.map(reason => {
                              const selected = verificationReasonCode === reason.value;
                              return (
                                <TouchableOpacity
                                  key={reason.value}
                                  disabled={pendingActionLoading}
                                  onPress={() => setPendingVerificationReasonCodes(current => ({ ...current, [pendingKey]: reason.value }))}
                                  style={{
                                    borderWidth: 1,
                                    borderColor: selected ? COLORS.primary : COLORS.border,
                                    backgroundColor: selected ? COLORS.primaryBg : '#fff',
                                    borderRadius: RADIUS.md,
                                    paddingHorizontal: 9,
                                    paddingVertical: 7
                                  }}
                                >
                                  <Text style={{ fontSize: 10.5, fontWeight: selected ? '800' : '600', color: selected ? COLORS.primary : COLORS.textSecondary }}>
                                    {reason.label}
                                  </Text>
                                </TouchableOpacity>
                              );
                            })}
                          </View>
                          {isPendingRegistration && (
                            <View style={{ marginTop: 9, gap: 5 }}>
                              <Text style={{ color: COLORS.text, fontSize: 10.5, fontWeight: '800' }}>After verifying the number</Text>
                              {[
                                { value: 'NOW', label: 'Verify and accept now' },
                                { value: 'LATER', label: 'Verify number only—accept later' }
                              ].map(option => {
                                const selected = verificationDecision === option.value;
                                return (
                                  <TouchableOpacity
                                    key={option.value}
                                    disabled={pendingActionLoading}
                                    onPress={() => setPendingVerificationDecisions(current => ({ ...current, [pendingKey]: option.value }))}
                                    style={{ borderWidth: 1, borderColor: selected ? COLORS.primary : COLORS.border, backgroundColor: selected ? COLORS.primaryBg : '#fff', borderRadius: RADIUS.md, paddingHorizontal: 9, paddingVertical: 8 }}
                                  >
                                    <Text style={{ fontSize: 10.5, fontWeight: '800', color: selected ? COLORS.primary : COLORS.textSecondary }}>{option.label}</Text>
                                  </TouchableOpacity>
                                );
                              })}
                            </View>
                          )}
                          <Text style={{ color: '#92400E', fontSize: 10.5, marginTop: 5 }}>Confirm identity and SIM ownership. This action is recorded in the audit trail.</Text>
                        </>
                      ) : (
                        <Text style={{ color: '#92400E', fontSize: 10.5, marginTop: 4 }}>Your role or Block Farm assignment does not authorize this verification.</Text>
                      )}
                    </View>
                  )}

                  <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                    <TouchableOpacity
                      disabled={pendingActionLoading
                        || invalidFieldArea
                        || (isPendingRegistration && verificationDecision !== 'LATER' && !selectedPendingFarmId)
                        || (requiresPhoneVerification && (!canVerifyPhone
                          || (isOtherPhoneVerificationReason(verificationReasonCode) && verificationReasonDetails.trim().length < 10)))}
                      onPress={async () => {
                        setPendingActionLoading(true);
                        try {
                          const res = await approvePendingRegistration(u.contact, {
                            fieldAssignmentMode,
                            ...(assigningFieldNow ? { fieldAreaHa } : {}),
                            blockFarmId: selectedPendingFarmId,
                            verificationReasonCode,
                            verificationReasonDetails,
                            acceptUserNow: verificationDecision !== 'LATER'
                          });
                          setPendingActionLoading(false);
                          if (res.success) {
                            Alert.alert(
                              res.pendingApproval ? 'Phone Verified' : (isPendingRegistration ? 'Registration Approved' : 'Phone Verified'),
                              res.pendingApproval
                                ? `${u.name}'s phone number is verified. The account remains pending and can be accepted later.`
                                : !isPendingRegistration
                                ? `${u.name}'s phone number is now verified.`
                                : res.fieldId
                                ? `Farm Member ${u.name} activated. Login ID: ${res.accountId}. Assigned field: ${res.fieldId}. Share the Login ID with the account owner.`
                                : `Farm Member ${u.name} activated under ${canonicalBlockFarms.find(farm => farm.id === res.blockFarmId)?.name || res.blockFarmId}. The Farm Manager can now assign the field plot. Login ID: ${res.accountId}.`
                            );
                            setPendingUsersList([...pendingUsers]);
                          } else {
                            Alert.alert('Approval Not Completed', res.message || 'Could not approve registration.');
                          }
                        } catch (e) {
                          setPendingActionLoading(false);
                          Alert.alert('Error', 'Could not approve registration.');
                        }
                      }}
                      style={{
                        flex: 1.4,
                        backgroundColor: !invalidFieldArea && (!isPendingRegistration || verificationDecision === 'LATER' || selectedPendingFarmId)
                          && (!requiresPhoneVerification || (canVerifyPhone
                            && (!isOtherPhoneVerificationReason(verificationReasonCode) || verificationReasonDetails.trim().length >= 10)))
                          ? COLORS.primary
                          : COLORS.border,
                        paddingVertical: 10,
                        borderRadius: RADIUS.md,
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6
                      }}
                    >
                      {pendingActionLoading ? (
                        <>
                          <ActivityIndicator size="small" color="#fff" />
                          <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>
                            {canonicalRole(session?.role) === 'SRA_ADMIN' ? 'Approving Member...' : 'Allocating Plot...'}
                          </Text>
                        </>
                      ) : (
                        <>
                          <Ionicons name="checkmark-circle-outline" size={15} color="#fff" />
                          <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800' }}>
                            {assigningFieldNow ? (requiresPhoneVerification ? 'Verify, Approve & Assign Field' : 'Approve & Assign Field') : requiresPhoneVerification
                              ? (canVerifyPhone
                                ? (isPendingRegistration
                                  ? (verificationDecision === 'LATER' ? 'Verify Phone Only' : 'Verify & Approve')
                                  : 'Verify Phone')
                                : 'Awaiting Authorized Review')
                              : (canAssignField ? 'Approve & Assign Later' : 'Approve Application')}
                          </Text>
                        </>
                      )}
                    </TouchableOpacity>

                  </View>
                </View>
                );
              })
            )}
          </ScrollView>
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Crop Year Cycle Configuration ──
  if (showCycleModal) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title="Crop Year Cycle Configuration"
          subtitle={`Field ${safeField.id} (${safeField.ha} Ha)`}
          onBackPress={() => { if (!isStartingCycle) setShowCycleModal(false); }}
        />
        <ScrollView contentContainerStyle={{ padding: SPACING.lg, gap: 16 }}>
            <Text style={s.formLabel}>Select Sugarcane Cycle Type *</Text>
            <View style={{ gap: 10 }}>
              {[
                { type: 'Plant Cane (New Plant)', duration: '12–14 months', icon: 'leaf', desc: 'New planting cycle: Full soil prep, canepoints planting, basal & top-dress.' },
                { type: '1st Ratoon (Ratoon 1)', duration: '10–12 months', icon: 'git-branch', desc: 'First ratoon stubble shaving, trash blanketing, off-barring & fertilization.' },
                { type: '2nd Ratoon (Ratoon 2)', duration: '10–12 months', icon: 'water', desc: 'Second ratoon maintenance, cultivation, fertilization & harvesting.' }
              ].map(item => {
                const isSel = cycleTypeForm.cycleType === item.type;
                return (
                  <TouchableOpacity
                    key={item.type}
                    style={{
                      padding: 14,
                      borderRadius: RADIUS.md,
                      borderWidth: 1.5,
                      borderColor: isSel ? COLORS.primary : COLORS.border,
                      backgroundColor: isSel ? COLORS.primaryBg : '#fff',
                      flexDirection: 'row',
                      alignItems: 'flex-start',
                      gap: 12,
                    }}
                    onPress={() => setCycleTypeForm(prev => ({ ...prev, cycleType: item.type }))}
                  >
                    <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: isSel ? '#E2EBDC' : '#F4F7F2', alignItems: 'center', justifyContent: 'center' }}>
                      <Ionicons name={item.icon} size={18} color={isSel ? COLORS.primary : COLORS.textMuted} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ fontSize: 13, fontWeight: '700', color: isSel ? COLORS.primary : COLORS.text }}>{item.type}</Text>
                        <Text style={{ fontSize: 11, color: COLORS.textMuted }}>{item.duration}</Text>
                      </View>
                      <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 4, lineHeight: 16 }}>{item.desc}</Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={{ gap: 6, marginTop: 4 }}>
              <Text style={s.formLabel}>Crop Year Cycle</Text>
              <TextInput
                style={s.formInput}
                value={formatCropYearDisplay(cycleTypeForm.cropYear)}
                editable={false}
              />
              <Text style={{ fontSize: 12, lineHeight: 18, color: COLORS.textMuted }}>The next annual cycle becomes available when its starting year begins. Your completed cycle and records remain available.</Text>
            </View>

            <View style={s.responsiveActionRow}>
              <TouchableOpacity
                style={s.cancelBtn}
                onPress={() => setShowCycleModal(false)}
                disabled={isStartingCycle}
              >
                <Text style={s.cancelBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[s.submitBtn, isStartingCycle && { opacity: 0.65 }]}
                disabled={isStartingCycle}
                onPress={() => {
                  if (handleStartNewCycle) {
                    handleStartNewCycle(safeField.id, cycleTypeForm.cycleType, cycleTypeForm.cropYear);
                  }
                }}
              >
                {isStartingCycle ? <ActivityIndicator size="small" color="#fff" /> : <Text style={s.submitBtnText}>Start & Save Cycle</Text>}
              </TouchableOpacity>
            </View>
          </ScrollView>
      </SafeAreaView>
    );
  }

  // ── In-App Sub-Screen: Field Stages Editor ──
  if (showStageEditor) {
    return (
      <SafeAreaView style={s.safe} edges={['top']}>
        <ScreenHeader
          title={t('btn_stage_editor', 'Field Stages')}
          subtitle={`${safeField.id} · ${t('stage_reorder_hint', 'reorder or manage crop stages')}`}
          onBackPress={() => setShowStageEditor(false)}
        />
        <ScrollView contentContainerStyle={{ padding: SPACING.lg, gap: 10, paddingBottom: 32 }} keyboardShouldPersistTaps="handled">

              {/* Current stages list */}
              {editingStages.length === 0 && (
                <View style={[s.emptyCard, { marginBottom: 8 }]}>
                  <Ionicons name="list-outline" size={28} color={COLORS.border} />
                  <Text style={s.emptyText}>{t('no_stages_yet', 'No stages yet. Add your first stage below.')}</Text>
                </View>
              )}
              {editingStages.map((stage, idx) => {
                const hasLogs = logs.some(l => l.fieldId === safeField.id && l.taskId === stage.id && l.status === 'ACTIVE');
                return (
                  <View key={stage.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#fff', borderRadius: RADIUS.md, padding: 12, borderWidth: 1, borderColor: COLORS.border, ...SHADOW.card }}>
                    <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: stage.color, flexShrink: 0 }} />
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{getTaskLabel(stage)}</Text>
                      {stage.done && <Text style={{ fontSize: 10, color: COLORS.success, marginTop: 2 }}>{t('status_completed', 'Completed')}</Text>}
                      {stage.active && <Text style={{ fontSize: 10, color: stage.color, marginTop: 2 }}>{t('status_in_progress', 'In Progress')}</Text>}
                      {!stage.done && !stage.active && <Text style={{ fontSize: 10, color: COLORS.textMuted, marginTop: 2 }}>{t('status_pending', 'Pending')}</Text>}
                      {hasLogs && <Text style={{ fontSize: 10, color: '#C97A00', marginTop: 2 }}>{t('stage_has_logs', 'Has submitted logs')}</Text>}
                    </View>
                    <View style={{ flexDirection: 'row', gap: 6 }}>
                      <TouchableOpacity
                        disabled={idx === 0}
                        onPress={() => {
                          const updated = [...editingStages];
                          [updated[idx - 1], updated[idx]] = [updated[idx], updated[idx - 1]];
                          setEditingStages(updated);
                        }}
                        style={{ padding: 6, opacity: idx === 0 ? 0.3 : 1 }}
                      >
                        <Ionicons name="chevron-up" size={18} color={COLORS.textSecondary} />
                      </TouchableOpacity>
                      <TouchableOpacity
                        disabled={idx === editingStages.length - 1}
                        onPress={() => {
                          const updated = [...editingStages];
                          [updated[idx], updated[idx + 1]] = [updated[idx + 1], updated[idx]];
                          setEditingStages(updated);
                        }}
                        style={{ padding: 6, opacity: idx === editingStages.length - 1 ? 0.3 : 1 }}
                      >
                        <Ionicons name="chevron-down" size={18} color={COLORS.textSecondary} />
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => {
                          if (hasLogs) {
                            Alert.alert('Cannot Remove', `"${getTaskLabel(stage)}" ${t('cannot_remove_stage_with_logs', 'has submitted logs. You cannot remove it while logs exist for this stage.')}`);
                            return;
                          }
                          Alert.alert(t('remove_stage_confirm', 'Remove Stage'), `${t('remove_stage_confirm', 'Remove')} "${getTaskLabel(stage)}"?`, [
                            { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
                            { text: t('btn_delete', 'Remove'), style: 'destructive', onPress: () => setEditingStages(prev => prev.filter((_, i) => i !== idx)) }
                          ]);
                        }}
                        style={{ padding: 6 }}
                      >
                        <Ionicons name="trash-outline" size={18} color="#D9534F" />
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}

              {/* Add new stage */}
              {(() => {
                const defaultStagesForCycle = CROP_CYCLE_STAGES_BY_TYPE[selectedField?.cycleType || 'Plant Cane (New Plant)'] || CROP_CYCLE_STAGES_BY_TYPE['Plant Cane (New Plant)'];

                return (
                  <>
                    <View style={{ marginTop: 8, backgroundColor: COLORS.background, borderRadius: RADIUS.md, padding: 14, gap: 10 }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{t('add_new_stage', 'Add New Stage')}</Text>
                      
                      {/* Quick Sugarcane Stage Presets */}
                      <Text style={{ fontSize: 11, fontWeight: '600', color: COLORS.textSecondary }}>{t('suggested_presets', 'Suggested SRA Operations (Tap to fill)')}</Text>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {defaultStagesForCycle.map(tItem => {
                          const preset = getTaskLabel(tItem);
                          return (
                            <TouchableOpacity
                              key={tItem.id}
                              style={{ backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 6 }}
                              onPress={() => setNewStageLabel(preset)}
                            >
                              <Text style={{ fontSize: 11.5, color: COLORS.textSecondary, fontWeight: '600' }}>+ {preset}</Text>
                            </TouchableOpacity>
                          );
                        })}
                      </View>

                      <TextInput
                        style={s.formInput}
                        placeholder={t('stage_name_placeholder', 'Stage name (e.g. Weeding – Hilamon)')}
                        placeholderTextColor={COLORS.textMuted}
                        value={newStageLabel}
                        onChangeText={setNewStageLabel}
                      />
                      <Text style={{ fontSize: 11, fontWeight: '600', color: COLORS.textSecondary }}>{t('stage_color', 'Stage Color')}</Text>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
                        {STAGE_COLORS.map(c => (
                          <TouchableOpacity key={c} onPress={() => setNewStageColor(c)}
                            style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: c, borderWidth: newStageColor === c ? 3 : 0, borderColor: '#fff', ...SHADOW.card }}
                          />
                        ))}
                      </View>
                      <TouchableOpacity
                        style={[s.submitBtn, { marginTop: 4, opacity: newStageLabel.trim() ? 1 : 0.45 }]}
                        disabled={!newStageLabel.trim()}
                        onPress={() => {
                          const stage = {
                            id: generateCustomOpId(editingStages.length + 1),
                            label: newStageLabel.trim(),
                            phase: newStageLabel.trim(),
                            color: newStageColor,
                            done: false,
                            active: false, // Starts as Pending until explicitly activated
                          };
                          setEditingStages(prev => [...prev, stage]);
                          setNewStageLabel('');
                        }}
                      >
                        <Ionicons name="add" size={16} color="#fff" />
                        <Text style={s.submitBtnText}>{t('btn_add_stage', 'Add Stage')}</Text>
                      </TouchableOpacity>
                    </View>

                    {/* Reset to SRA Default */}
                    <TouchableOpacity
                      style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 12, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md }}
                      onPress={() => {
                        Alert.alert(t('btn_reset', 'Reset to Default'), t('reset_sra_confirm_msg', 'Replace your custom stages with the standard template for this Crop Year Cycle?'), [
                          { text: t('btn_cancel', 'Cancel'), style: 'cancel' },
                          { text: t('btn_reset', 'Reset'), style: 'destructive', onPress: () => setEditingStages(defaultStagesForCycle.map((t) => ({ ...t, label: getTaskLabel(t), done: false, active: false }))) }
                        ]);
                      }}
                    >
                      <Ionicons name="refresh-outline" size={14} color={COLORS.textMuted} />
                      <Text style={{ fontSize: 12, color: COLORS.textMuted, fontWeight: '600' }}>{t('btn_reset_sra_template', 'Reset to SRA Standard Template')}</Text>
                    </TouchableOpacity>
                  </>
                );
              })()}

              {/* Save */}
              <TouchableOpacity
                style={[s.submitBtn, { marginTop: 4 }]}
                onPress={() => {
                  const updatedStages = [...editingStages];
                  updateFieldCustomStages(safeField.id, updatedStages);
                  setCycleTasksByField(p => ({ ...p, [safeField.id]: updatedStages }));

                  const activeTask = updatedStages.find(t => t.active);
                  const currentLabel = activeTask 
                    ? getTaskLabel(activeTask) 
                    : (updatedStages.length > 0 
                        ? (updatedStages.every(t => t.done) ? `${t('task_t11', 'Harvesting / Cutting')} (${t('status_completed', 'Completed')})` : (updatedStages.some(t => t.done) ? t('status_pending', 'Waiting to Start Next Stage') : t('status_pending', 'Not Started'))) 
                        : 'Not Started');

                  setSelectedField(prevF => ({ ...prevF, stage: currentLabel, customStages: updatedStages }));
                  const mf = fields.find(f => f.id === safeField.id);
                  if (mf) {
                    mf.stage = currentLabel;
                    mf.customStages = updatedStages;
                  }
                  setShowStageEditor(false);
                  Alert.alert(t('saved_title', 'Saved'), t('stage_plan_saved_msg', 'Your field stages have been updated.'));
                }}
              >
                <Ionicons name="save-outline" size={16} color="#fff" />
                <Text style={s.submitBtnText}>{t('btn_save_stage_plan', 'Save Stage Plan')}</Text>
              </TouchableOpacity>

            </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={s.safe} edges={['top']}>
      <AppHeader
        right={
          activeRole === 'SRA Admin' ? (
            <TouchableOpacity style={{ minHeight: 44, paddingHorizontal: 8, flexDirection: 'row', gap: 5, alignItems: 'center' }} onPress={openSraAuditHistory} accessibilityRole="button" accessibilityLabel="Reports" accessibilityHint="Monthly audits and Crop Year compilations">
              <Ionicons name="documents-outline" size={21} color={COLORS.primary} />
              <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.primary }}>Reports</Text>
            </TouchableOpacity>
          ) : activeRole === 'Farm Manager' ? (
            <TouchableOpacity
              style={s.topbarLedgerBtn}
              onPress={() => {
                setLogTab('submitted');
                setManagerLedgerScope('selected');
                setShowHistoryModal(true);
              }}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel={`Operations Ledger, ${fieldLogs.length} submitted operation${fieldLogs.length === 1 ? '' : 's'}`}
              accessibilityHint="Opens submitted operations and regulatory history"
            >
              <Ionicons name="receipt-outline" size={22} color={COLORS.primary} />
              <LedgerCountBadges submittedCount={fieldLogs.length} />
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={s.topbarLedgerBtn}
              onPress={() => setShowHistoryModal(true)}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel={`Field Ledger, ${fieldLogs.length} submitted log${fieldLogs.length === 1 ? '' : 's'}, ${scopedDrafts.length} draft${scopedDrafts.length === 1 ? '' : 's'}`}
              accessibilityHint="Opens separate Submitted, Drafts, and Past Cycles tabs"
            >
              <Ionicons name="receipt-outline" size={22} color={COLORS.text} />
              <LedgerCountBadges
                submittedCount={fieldLogs.length}
                draftCount={scopedDrafts.length}
                showDrafts={activeRole === 'Farm Member'}
              />
            </TouchableOpacity>
          )
        }
      />

      <ScrollView contentContainerStyle={s.scroll} showsVerticalScrollIndicator={false} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled">

        {/* ═══════════════════════════════════════════════════════════════ */}
        {/* MEMBER VIEW */}
        {/* ═══════════════════════════════════════════════════════════════ */}
        {activeRole === 'Farm Member' && (
          <>
            {(() => {
              const sess = getCurrentSession() || {};
              const sName = (sess.name || '').trim().toLowerCase();
              const uId = sess.employeeId || sess.id || '';
              const memberFieldList = (fields || []).filter(Boolean).filter(f => {
                const mName = (f.member || f.memberName || '').trim().toLowerCase();
                return (sess.fieldId && sess.fieldId !== 'Unassigned (Pending Manager Allocation)' && f.id === sess.fieldId) || 
                       (uId && (f.memberId === uId || f.memberUserId === uId)) || 
                       (sName && (mName === sName || mName.includes(sName) || sName.includes(mName)));
              });

              if (memberFieldList.length === 0) {
                return (
                  <View style={{ marginBottom: SPACING.lg }}>
                    <Text style={s.sectionLabel}>{t('my_fields', 'My Sugarcane Plots')}</Text>
                    
                    <View style={{
                      backgroundColor: '#FFFBEB',
                      borderWidth: 1.5,
                      borderColor: '#FEF0D0',
                      borderRadius: RADIUS.xl,
                      padding: SPACING.lg,
                      marginBottom: SPACING.md,
                      ...SHADOW.xs
                    }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                        <View style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: '#FEF3C7', alignItems: 'center', justifyContent: 'center' }}>
                          <Ionicons name="hourglass-outline" size={20} color="#B45309" />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={{ fontSize: 14, fontWeight: '800', color: '#92400E' }}>No Sugarcane Plot Allocated</Text>
                          <Text style={{ fontSize: 11.5, color: '#B45309', fontWeight: '600', marginTop: 1 }}>Status: Pending Farm Manager Allocation</Text>
                        </View>
                        <View style={{ backgroundColor: '#FEF3C7', paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.full }}>
                          <Text style={{ fontSize: 10, fontWeight: '800', color: '#B45309' }}>UNASSIGNED</Text>
                        </View>
                      </View>

                      <Text style={{ fontSize: 12.5, color: '#78350F', lineHeight: 18, marginTop: 4 }}>
                        Your Farm Member account is registered under <Text style={{ fontWeight: '800' }}>{blockFarmDisplayName(accountBlockFarmId(sess), canonicalBlockFarms, 'a Block Farm awaiting assignment')}</Text>. Your Farm Manager has not yet allocated a sugarcane field plot to your account in the cooperative registry.
                      </Text>

                      <View style={{ marginTop: 12, padding: 10, backgroundColor: '#FFF', borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#FEF0D0' }}>
                        <Text style={{ fontSize: 11.5, color: '#92400E', lineHeight: 16 }}>
                          <Text style={{ fontWeight: '700' }}>Next Steps:</Text> Once your Farm Manager registers your field plot (e.g. FLD-NCY-00X) and declares your land hectarage and cane variety, your 6-stage growth cycle timeline and operation logging will activate here automatically.
                        </Text>
                      </View>
                    </View>
                  </View>
                );
              }

              return (
                <>
                  {/* My Fields Selector */}
                  <SearchableSelect
                    variant="capsule"
                    label={t('my_fields', 'My Sugarcane Plots')}
                    options={memberFieldList.filter(f => f && f.id).map(f => ({
                      id: f.id,
                      label: f.id,
                      sublabel: `${Number(f.ha) > 0 ? `${f.ha} Ha` : 'Area not recorded'} · ${f.cropYear || 'Current Cycle'}`,
                      icon: 'leaf-outline',
                      isSynced: fieldSyncState(f).isSynced,
                      raw: f
                    }))}
                    selectedValue={selectedField?.id || safeField?.id}
                    onSelect={(f) => {
                      const targetField = f.raw || f;
                      setSelectedField(targetField);
                      updateSessionFieldId(targetField.id);
                    }}
                    modalTitle={t('select_field_plot', 'Select Sugarcane Plot')}
                    searchPlaceholder={t('search_fields', 'Search by plot ID or size...')}
                    leftIcon="leaf"
                  />

                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: SPACING.md, backgroundColor: COLORS.primaryBg, borderRadius: RADIUS.md, padding: 10 }}>
                    <Ionicons name="information-circle-outline" size={14} color={COLORS.primary} />
                    <Text style={{ fontSize: 12, color: COLORS.primary, flex: 1 }}>{t('field_alloc_notice')}</Text>
                  </View>

                  <Text style={s.sectionLabel}>{t('field_plot', 'Selected Field')}</Text>
                  <View style={{ backgroundColor: '#fff', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, padding: SPACING.md, marginBottom: SPACING.md }}>
                    <View style={{ alignItems: 'flex-start', gap: 8, marginBottom: 4 }}>
                      <View style={[s.fieldIdBadge, { maxWidth: '100%' }]}><Text selectable style={s.fieldIdText}>{safeField?.id || 'No Field'}</Text></View>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%' }}>
                        <Ionicons name={fieldSyncState(safeField).isSynced ? 'cloud-done-outline' : 'cloud-offline-outline'} size={13} color={fieldSyncState(safeField).isSynced ? COLORS.success : COLORS.warning} />
                        <Text style={{ flexShrink: 1, fontSize: 12, color: fieldSyncState(safeField).isSynced ? COLORS.success : COLORS.warning, fontWeight: '500' }}>
                          {fieldSyncLabel(safeField)}
                        </Text>
                      </View>
                    </View>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text, marginTop: 2 }}>
                      {safeField?.member || safeField?.memberName || resolveFieldMember(selectedField) || (session?.name || 'Farm Member')} · {Number(safeField?.ha) > 0 ? `${safeField.ha} ha` : 'Area not recorded'}
                    </Text>
                    <Text style={{ fontSize: 13, color: COLORS.textSecondary, marginTop: 2 }}>
                      Crop Year Cycle: <Text style={{ fontWeight: '600', color: COLORS.text }}>{formatCropYearDisplay(safeField.cropYear)}</Text>
                    </Text>
                    <Text style={{ fontSize: 13, color: COLORS.textSecondary, marginTop: 2 }}>
                      Current Stage: <Text style={{ fontWeight: '600', color: COLORS.primary }}>{getFieldStageLabel(safeField)}</Text>
                    </Text>
                  </View>

                  {/* Crop Cycle Timeline */}
                  {renderTimeline()}
                </>
              );
            })()}
          </>
        )}

        {/* ═══════════════════════════════════════════════════════════════ */}
        {/* FARM MANAGER VIEW */}
        {/* ═══════════════════════════════════════════════════════════════ */}
        {activeRole === 'Farm Manager' && (
          <>
            {(() => {
              const session = getCurrentSession();
              const actorId = session?.employeeId || session?.id || '';
              const assignedFarm = blockFarms.find(farm => farm.managerUserId === actorId);
              const targetFarmId = assignedFarm?.id || '';
              const targetFarm = assignedFarm?.name || assignedFarm?.code || assignedFarm?.id || 'Unassigned Block Farm';
              const farmFields = accessibleFields.filter(field => !targetFarmId || field.blockFarmId === targetFarmId);
              const farmFieldIds = new Set(farmFields.map(field => field.id));
              const totalHa = farmFields.reduce((sum, f) => sum + (Number(f.ha) || 0), 0) || 0;
              const auditEligibleLogs = logs.filter(l => farmFieldIds.has(l.fieldId)
                && !l.declined
                && ['ACTIVE', 'ARCHIVED'].includes(String(l.status || '').toUpperCase())
                && Boolean(l.cycleId));
              const selectedPeriod = toReportPeriod(compileMonth);
              const farmLogs = auditEligibleLogs.filter(l => isLogFromMonth(l, compileMonth));
              const monthReports = auditReportsForFarmPeriod(auditReports, targetFarmId, selectedPeriod);
              const reportedIds = reportedOperationIds(monthReports);
              const uncompiledLogs = farmLogs.filter(l => !reportedIds.has(String(l.id)));
              const monthReport = monthReports[0] || null;
              const monthReportId = monthReport?.reportId || monthReport?.id || null;
              const isSubmittingThisAudit = Boolean(monthReportId && submittingAuditId === monthReportId);
              const isAuditCardBusy = isCompilingAudit || isCheckingAuditReadiness || isSubmittingThisAudit;
              const auditStatus = monthReport ? canonicalAuditStatus(monthReport.status) : null;
              const needsSubmission = Boolean(monthReport && [AUDIT_STATUS.COMPILED, AUDIT_STATUS.PENDING_SUBMISSION].includes(auditStatus));
              const isQrDeliverySelected = Boolean(auditStatus === AUDIT_STATUS.COMPILED && String(monthReport?.deliveryMethod || '').toLowerCase() === 'qr');
              const isAwaitingReview = auditStatus === AUDIT_STATUS.PENDING_REVIEW;
              const needsCompilation = auditStatus === AUDIT_STATUS.RETURNED || !monthReport || uncompiledLogs.length > 0;
              const isAllCompiled = Boolean(monthReport && !needsCompilation && !needsSubmission);
              const isOfflineQueued = Boolean(monthReport && auditStatus === AUDIT_STATUS.PENDING_SUBMISSION);
              const totalCost = farmLogs.reduce((sum, l) => sum + (Number(l.totalCost || l.cost) || 0), 0);
              const compiledCount = reportedIds.size || monthReports
                .filter(report => canonicalAuditStatus(report.status) !== AUDIT_STATUS.RETURNED)
                .reduce((sum, report) => sum + Number(report.operationCount || report.logsCount || report.operationSnapshots?.length || 0), 0);
              const statusText = needsSubmission
                ? (isOfflineQueued ? 'Submission Queued' : (isQrDeliverySelected ? 'QR Transfer Ready' : 'Choose Delivery'))
                : isAwaitingReview
                  ? 'Awaiting SRA Review'
                  : auditStatus === AUDIT_STATUS.RETURNED
                    ? 'Correction Required'
                    : auditStatus === AUDIT_STATUS.CERTIFIED && uncompiledLogs.length === 0
                      ? 'Audit Up to Date'
                      : `${uncompiledLogs.length} Ready to Compile`;
              const statusNeedsAttention = needsSubmission || needsCompilation || isAwaitingReview;

              return (
                /* Elevated Monthly Regulatory Audit Card */
                <View style={{
                  backgroundColor: '#fff',
                  borderRadius: RADIUS.lg,
                  padding: SPACING.md + 2,
                  marginBottom: SPACING.md,
                  borderWidth: 1,
                  borderColor: '#E2EBDC',
                  ...SHADOW.card,
                }}>
                  {/* Keep the long farm name full-width; the badge must not squeeze it. */}
                  <View style={s.monthlyAuditHeader}>
                    <View style={s.monthlyAuditEyebrow}>
                      <Ionicons name="shield-checkmark" size={13} color={COLORS.primary} />
                      <Text style={s.monthlyAuditLabel}>
                        {t('monthly_audit_package_badge', 'Monthly Regulatory Audit')}
                      </Text>
                    </View>
                    <Text style={s.monthlyAuditFarmName}>{targetFarm}</Text>
                    <Text style={s.monthlyAuditPeriod}>
                      {t('audit_period_label', 'Period')}: <Text style={{ fontWeight: '700', color: COLORS.text }}>{compileMonth}</Text>
                    </Text>
                    <View style={s.monthlyAuditStatusRow}>
                      <Text style={s.monthlyAuditArea}>{totalHa.toFixed(2)} Ha</Text>
                      <View style={[s.monthlyAuditStatusBadge, {
                        backgroundColor: farmLogs.length === 0 && !monthReport ? '#F4F7F2' : (statusNeedsAttention ? '#FEF3C7' : '#EBF7EE'),
                        borderColor: farmLogs.length === 0 && !monthReport ? '#E2EBDC' : (statusNeedsAttention ? '#F6D98B' : '#B7E4C7'),
                      }]}>
                        <Ionicons
                          name={farmLogs.length === 0 && !monthReport ? 'document-text-outline' : (statusNeedsAttention ? 'time-outline' : 'checkmark-circle')}
                          size={12}
                          color={farmLogs.length === 0 && !monthReport ? COLORS.textMuted : (statusNeedsAttention ? '#B45309' : COLORS.success)}
                        />
                        <Text style={[s.monthlyAuditStatusText, {
                          color: farmLogs.length === 0 && !monthReport ? COLORS.textMuted : (statusNeedsAttention ? '#B45309' : COLORS.success),
                        }]}>
                          {farmLogs.length === 0 && !monthReport ? '0 Logs' : statusText}
                        </Text>
                      </View>
                    </View>
                    {monthReport?.remainingOperationCount > 0 && <Text style={s.monthlyAuditNote}>{monthReport.remainingOperationCount} more operations were available at compilation. Complete this version's review, then compile the next version.</Text>}
                  </View>

                  <Text style={{ fontSize: 12, lineHeight: 18, color: COLORS.textMuted, marginBottom: 10 }}>
                    Compiles available synchronized operations for this month. Plots with no recorded operations do not block compilation and are not counted as audited.
                  </Text>
                  {incompleteAuditFields.length > 0
                    && auditCoverageContext?.blockFarmId === targetFarmId
                    && auditCoverageContext?.periodKey === toReportPeriod(compileMonth) && (
                    <TouchableOpacity onPress={() => setShowIncompleteAuditFields(true)} accessibilityRole="button" style={{ paddingVertical: 10, marginBottom: 8 }}>
                      <Text style={{ color: COLORS.primary, fontWeight: '700', fontSize: 12 }}>View {incompleteAuditFields.length} plots with no recorded operations</Text>
                    </TouchableOpacity>
                  )}
                  {/* 3 Metric Cards: Equal Width, Equal Height & Clean Typography */}
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                    <View style={{ flexGrow: 1, flexBasis: 100, minHeight: 68, justifyContent: 'space-between', backgroundColor: '#F8FAF5', paddingVertical: 10, paddingHorizontal: 9, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#E4EEE1' }}>
                      <Text style={{ fontSize: 9.5, fontWeight: '700', color: COLORS.textMuted, textTransform: 'uppercase', letterSpacing: 0.3 }}>{t('stat_recorded_logs', 'Compiled Logs')}</Text>
                      <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.primary, marginTop: 4 }}>
                        {compiledCount > 0
                          ? (uncompiledLogs.length > 0 ? `${compiledCount} done / ${uncompiledLogs.length} ready` : `${compiledCount} logs`)
                          : (farmLogs.length > 0 ? `${uncompiledLogs.length} ready` : '0 logs')}
                      </Text>
                    </View>
                    <View style={{ flexGrow: 1, flexBasis: 100, minHeight: 68, justifyContent: 'space-between', backgroundColor: '#F8FAF5', paddingVertical: 10, paddingHorizontal: 9, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#E4EEE1' }}>
                      <Text style={{ fontSize: 9.5, fontWeight: '700', color: COLORS.textMuted, textTransform: 'uppercase', letterSpacing: 0.3 }}>Active Area</Text>
                      <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.text, marginTop: 4 }}>{totalHa.toFixed(2)} Ha</Text>
                    </View>
                    <View style={{ flexGrow: 1, flexBasis: 100, minHeight: 68, justifyContent: 'space-between', backgroundColor: '#F8FAF5', paddingVertical: 10, paddingHorizontal: 9, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#E4EEE1' }}>
                      <Text style={{ fontSize: 9.5, fontWeight: '700', color: COLORS.danger || '#B91C1C', textTransform: 'uppercase', letterSpacing: 0.3 }}>{monthReport ? 'Total production cost' : 'Recorded monthly cost'}</Text>
                      <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.danger || '#B91C1C', marginTop: 4 }}>₱{Number(monthReport?.totalCost ?? totalCost).toLocaleString()}</Text>
                    </View>
                  </View>

                  {monthReport && <>
                    <Text style={s.monthlyAuditNote}>{monthlyCostExplanation}</Text>
                    <AuditCostBreakdown path={monthlyBreakdownPath(monthReport)} />
                  </>}

                  {/* Polished Primary Action Button */}
                  <TouchableOpacity
                    disabled={isAuditCardBusy}
                    style={{
                      backgroundColor: isAllCompiled ? '#234D1E' : COLORS.primary,
                      paddingVertical: 13,
                      paddingHorizontal: 16,
                      borderRadius: RADIUS.md,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      opacity: isAuditCardBusy ? 0.7 : 1,
                      ...SHADOW.card,
                    }}
                    onPress={() => {
                      if (needsSubmission) {
                        if (isQrDeliverySelected) {
                          openAuditQrTransfer(monthReport);
                          return;
                        }
                        safeAlert(
                          'Compiled Report Ready',
                          `${displayPeriod(monthReport.periodKey || selectedPeriod)}\n${monthReport.blockFarmName || targetFarm}\n\n${monthReport.fieldCount || monthReport.fieldSnapshots?.length || 0} Fields\n${monthReport.operationCount || monthReport.operationSnapshots?.length || 0} Operations\nPhp ${Number(monthReport.totalCost || 0).toLocaleString()} Total Production Cost\n\nChoose how to deliver this report to SRA:`,
                          [
                            { text: 'Later', style: 'cancel' },
                            { text: 'Generate QR Transfer', onPress: () => openAuditQrTransfer(monthReport) },
                            { text: 'Send Through Cloud', onPress: () => handleSubmitAuditReport(monthReport) }
                          ]
                        );
                      } else if (monthReport && (isAwaitingReview || (auditStatus === AUDIT_STATUS.CERTIFIED && !needsCompilation))) {
                        handleViewHistoricalAuditQR(monthReport);
                      } else {
                        handleGenerateAudit();
                      }
                    }}
                    activeOpacity={0.85}
                  >
                    {isAuditCardBusy
                      ? <ActivityIndicator size="small" color="#fff" />
                      : <Ionicons
                          name={needsSubmission ? "swap-horizontal-outline" : (isAllCompiled ? "qr-code" : "flash")}
                          size={17}
                          color="#fff"
                        />}
                    <Text style={{ color: '#fff', fontSize: 13.5, fontWeight: '800', letterSpacing: 0.3 }}>
                      {isSubmittingThisAudit
                        ? 'Submitting Audit to SRA...'
                        : isCheckingAuditReadiness
                        ? 'Checking Member Submissions...'
                        : isCompilingAudit
                        ? 'Compiling Monthly Audit...'
                      : needsSubmission
                        ? (isQrDeliverySelected ? 'View QR & Delivery Options' : 'Choose Delivery Method')
                        : isAwaitingReview
                        ? 'View Submitted Audit QR'
                        : auditStatus === AUDIT_STATUS.CERTIFIED && !needsCompilation
                        ? 'View Certificate QR'
                        : auditStatus === AUDIT_STATUS.RETURNED
                        ? 'Compile Corrected Version'
                        : (uncompiledLogs.length > 0 && compiledCount > 0
                          ? `Compile ${uncompiledLogs.length} New Logs · Update QR`
                          : t('btn_compile_sra_audit', 'Compile Monthly SRA Audit Package'))}
                    </Text>
                  </TouchableOpacity>
                </View>
              );
            })()}

            {deviceOnline && ['Farm Manager', 'SRA Admin'].includes(activeRole) && (
              <TouchableOpacity
                onPress={() => setShowProvisionUserModal(true)}
                style={{
                  backgroundColor: '#fff', borderWidth: 1.5, borderColor: COLORS.primary,
                  borderRadius: RADIUS.lg, paddingVertical: 12, paddingHorizontal: 16,
                  flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
                  marginBottom: 12, minHeight: 48, ...SHADOW.xs
                }}
              >
                <Ionicons name="person-add-outline" size={19} color={COLORS.primary} />
                <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.primary }}>Add User</Text>
              </TouchableOpacity>
            )}

            {/* Big Prominent Register Plot Button (Under Audit Card) */}
            {deviceOnline && activeRole === 'Farm Manager' && (
              <TouchableOpacity
                onPress={() => openAssignModal()}
                activeOpacity={0.85}
                style={{
                  backgroundColor: '#EBF7EE',
                  borderWidth: 1.5,
                  borderColor: COLORS.primary,
                  borderRadius: RADIUS.lg,
                  paddingVertical: 12,
                  paddingHorizontal: 16,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  marginBottom: 12,
                  minHeight: 48,
                  ...SHADOW.xs
                }}
              >
                <Ionicons name="add-circle" size={20} color={COLORS.primary} />
                <Text style={{ fontSize: 14.5, fontWeight: '900', color: COLORS.primary, letterSpacing: 0.2 }}>
                  {t('btn_register_plot', 'Register Plot')}
                </Text>
              </TouchableOpacity>
            )}

            {/* Pending account approvals and phone-verification reviews. */}
            {deviceOnline && ['Farm Manager', 'SRA Admin'].includes(activeRole) && <RecoveryReviewQueue />}
            {pendingUsersList && pendingUsersList.length > 0 && (
              <View style={{
                backgroundColor: '#FFFBEB',
                borderWidth: 1.5,
                borderColor: '#FEF0D0',
                borderRadius: RADIUS.lg,
                padding: 12,
                marginBottom: 12,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                ...SHADOW.xs
              }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
                  <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: '#FEF3C7', alignItems: 'center', justifyContent: 'center' }}>
                    <Ionicons name="people" size={18} color="#B45309" />
                  </View>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 12.5, fontWeight: '800', color: '#92400E' }}>
                        {pendingUsersList.length} Pending User{pendingUsersList.length !== 1 ? 's' : ''}
                      </Text>
                      <View style={{ backgroundColor: '#B45309', paddingHorizontal: 5, paddingVertical: 1, borderRadius: RADIUS.full }}>
                        <Text style={{ fontSize: 9, fontWeight: '900', color: '#fff' }}>ACTION</Text>
                      </View>
                    </View>
                    <Text style={{ fontSize: 11, color: '#B45309', marginTop: 1 }}>
                      {pendingUsersList.map(u => u.name).join(' · ')}
                    </Text>
                  </View>
                </View>
                <TouchableOpacity
                  onPress={() => setShowPendingModal(true)}
                  activeOpacity={0.8}
                  style={{
                    backgroundColor: '#B45309',
                    paddingHorizontal: 11,
                    paddingVertical: 7,
                    borderRadius: RADIUS.md
                  }}
                >
                  <Text style={{ color: '#fff', fontSize: 11, fontWeight: '800' }}>Review →</Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Sync Status Warning */}
            {unsynced.length > 0 && (
              <View style={s.syncWarning}>
                <Ionicons name="alert-circle" size={18} color='#C97A00' />
                <View style={{ flex: 1 }}>
                  <Text style={[s.syncWarningText, { fontWeight: '700' }]}>
                    Farm Member Device Sync Notice
                  </Text>
                  {unsynced.map(f => (
                    <Text key={f.id} style={[s.syncWarningText, { marginTop: 2 }]}>
                      • <Text style={{ fontWeight: '700' }}>{f.id}</Text> ({f.member}): <Text style={{ fontWeight: '700', color: '#C97A00' }}>{fieldSyncLabel(f)}</Text>
                    </Text>
                  ))}
                </View>
              </View>
            )}

            {/* Field Scope Filter Switcher */}
            {/* Field Selector & Segmented Scope Switcher */}
            {(() => {
              const myFieldList = personalFields;
              const displayedFields = scopedFields;

              return (
                <View style={{ marginBottom: 4 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
                    <Text style={[s.sectionLabel, { marginBottom: 0 }]}>
                      {!deviceOnline ? t('my_fields', 'My Personal Field Plot') : (managerFieldFilter === 'my' ? t('my_fields', 'My Personal Plot') : t('view_all_fields', 'All Block Farm Fields'))}
                    </Text>
                    
                    {!deviceOnline ? (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: '#FFFBEB', paddingHorizontal: 10, paddingVertical: 6, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#FEF0D0' }}>
                        <Ionicons name="cloud-offline-outline" size={13} color="#D97706" />
                        <Text style={{ fontSize: 11, fontWeight: '800', color: '#92400E' }}>Offline Mode: Personal Plot Only</Text>
                      </View>
                    ) : (
                      /* Sleek Segmented Pill Switcher matching Planner UI */
                      <View style={{ flexDirection: 'row', backgroundColor: '#EEF2E6', borderRadius: RADIUS.full, padding: 3, minHeight: 40, alignItems: 'center' }}>
                        <TouchableOpacity
                          style={[{ flex: 1, paddingVertical: 8, paddingHorizontal: 12, borderRadius: RADIUS.full, alignItems: 'center', justifyContent: 'center' }, managerFieldFilter === 'my' && { backgroundColor: '#fff', borderRadius: RADIUS.full, ...SHADOW.card }]}
                          onPress={() => {
                            setManagerFieldFilter('my');
                            setSelectedField(myFieldList[0] || null);
                          }}
                        >
                          <Text style={{ fontSize: 12.5, fontWeight: managerFieldFilter === 'my' ? '900' : '700', color: managerFieldFilter === 'my' ? COLORS.primary : COLORS.textMuted }}>
                            My Plot ({myFieldList.length})
                          </Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={[{ flex: 1, paddingVertical: 8, paddingHorizontal: 12, borderRadius: RADIUS.full, alignItems: 'center', justifyContent: 'center' }, managerFieldFilter === 'all' && { backgroundColor: '#fff', borderRadius: RADIUS.full, ...SHADOW.card }]}
                          onPress={() => {
                            setManagerFieldFilter('all');
                            if (accessibleFields.length > 0 && !accessibleFields.some(f => f.id === safeField.id)) {
                              setSelectedField(accessibleFields[0]);
                            }
                          }}
                        >
                          <Text style={{ fontSize: 12.5, fontWeight: managerFieldFilter === 'all' ? '900' : '700', color: managerFieldFilter === 'all' ? COLORS.primary : COLORS.textMuted }}>
                            Managed Plots ({accessibleFields.length})
                          </Text>
                        </TouchableOpacity>
                      </View>
                    )}
                  </View>

                  {displayedFields.length === 0 ? (
                    <View style={{ padding: 14, backgroundColor: '#F8FAF5', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, marginBottom: SPACING.md }}>
                      <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text }}>No Personal Plot Assigned</Text>
                      <Text style={{ fontSize: 12, color: COLORS.textMuted, marginTop: 3, lineHeight: 17 }}>
                        {!deviceOnline
                          ? 'You do not have a personal field plot allocated to your account. In offline mode, managed member plots cannot be viewed or taken over.'
                          : 'You do not have a personal plot allocated. Switch to "Managed Plots" to oversee member plots.'}
                      </Text>
                    </View>
                  ) : (
                    <SearchableSelect
                      variant="capsule"
                      label={managerFieldFilter === 'my' ? t('my_fields', 'My Personal Field Plot') : t('block_farm_fields', 'Block Farm Field Plots')}
                      options={displayedFields.map(f => ({
                        id: f.id,
                        label: f.id,
                        sublabel: `${f.ha || 0} Ha · ${f.memberName || f.farmerName || 'Assigned Member'}`,
                        icon: 'leaf-outline',
                        isSynced: fieldSyncState(f).isSynced,
                        raw: f
                      }))}
                      selectedValue={selectedField?.id || safeField.id}
                      onSelect={(f) => {
                        setSelectedField(f.raw || f);
                        setManagerLedgerScope('selected');
                      }}
                      modalTitle={managerFieldFilter === 'my' ? 'Select Personal Field Plot' : 'Select Block Farm Plot'}
                      searchPlaceholder="Search plot ID or member name..."
                      leftIcon="leaf"
                    />
                  )}
                </View>
              );
            })()}

            {/* Selected Field Detail */}
            {scopedFields.length > 0 && safeField?.id && safeField.id !== 'Unassigned' ? (
              <View style={s.fieldCard}>
                <View style={s.fieldCardTop}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <View style={[s.fieldIdBadge, { width: '100%' }]}><Text selectable style={s.fieldIdText}>{safeField.id}</Text></View>
                    <Text style={s.fieldHa}>{safeField.ha} Ha</Text>
                    {isTakeOver && (
                      <View style={{ backgroundColor: '#FEF2F2', paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: '#FCA5A5' }}>
                        <Text style={{ fontSize: 10, fontWeight: '800', color: '#DC2626' }}>Manager Takeover Active</Text>
                      </View>
                    )}
                  </View>
                  {(() => {
                    if (activeRole === 'Farm Manager' && !operationCapabilities.ownField && deviceOnline && isTakeOver) {
                      return (
                        <TouchableOpacity
                          onPress={handleInitiateTakeOver}
                          style={{
                            backgroundColor: '#FEE2E2',
                            borderWidth: 1.5,
                            borderColor: '#DC2626',
                            paddingHorizontal: 16,
                            paddingVertical: 10,
                            borderRadius: RADIUS.md,
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 7,
                            minHeight: 46,
                            maxWidth: '100%',
                            alignSelf: 'stretch',
                            ...SHADOW.card
                          }}
                          activeOpacity={0.8}
                        >
                          <Ionicons
                            name="close-circle"
                            size={18}
                            color="#DC2626"
                          />
                          <Text style={{ fontSize: 14, fontWeight: '900', color: '#DC2626', flexShrink: 1 }}>
                            Exit Manager Takeover
                          </Text>
                        </TouchableOpacity>
                      );
                    }
                    return null;
                  })()}
                </View>
                <Text style={[s.fieldMember, { fontSize: 14.5 }]}>{t('member_label', 'Farm Member')}: {resolveFieldMember(safeField)}</Text>
                <Text style={{ fontSize: 12.5, color: COLORS.textSecondary, marginTop: 4 }}>
                  Crop Year Cycle: <Text style={{ fontWeight: '800', color: COLORS.text }}>{formatCropYearDisplay(safeField.cropYear)}</Text>
                </Text>
                
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                    <Ionicons name={fieldSyncState(safeField).isSynced ? 'cloud-done-outline' : 'cloud-offline-outline'} size={16} color={fieldSyncState(safeField).isSynced ? COLORS.success : '#C97A00'} />
                    <Text style={[s.fieldSync, { color: fieldSyncState(safeField).isSynced ? COLORS.success : '#C97A00', fontWeight: '700', fontSize: 12.5 }]}>
                      {fieldSyncLabel(safeField)}
                    </Text>
                  </View>
                  
                  <TouchableOpacity 
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: COLORS.background, borderWidth: 1.5, borderColor: COLORS.border, paddingHorizontal: 11, paddingVertical: 6, borderRadius: RADIUS.md, minHeight: 36 }}
                    onPress={() => {
                      Alert.alert(
                        t('sync_info_alert_title', 'Offline Synchronization Info'),
                        `${t('my_field', 'Field')} ${safeField.id} (${resolveFieldMember(safeField)})\n\n` +
                        t('sync_info_alert_msg', 'When a member records operations offline in the field, logs are securely saved on the device. Records automatically upload once reconnected to internet or synced at the office.')
                      );
                    }}
                  >
                    <Ionicons name="information-circle-outline" size={15} color={COLORS.textMuted} />
                    <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.textSecondary }}>{t('sync_info', 'Sync Info')}</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : managerFieldFilter === 'my' && deviceOnline ? null : (
              <View style={{ padding: 18, backgroundColor: '#fff', borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center', marginBottom: SPACING.md }}>
                <Ionicons name="layers-outline" size={26} color={COLORS.textMuted} style={{ marginBottom: 4 }} />
                <Text style={{ fontSize: 12.5, fontWeight: '800', color: COLORS.text }}>No Field Plots Registered Yet</Text>
                <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 2, textAlign: 'center', maxWidth: 280 }}>
                  Tap "+ Register Plot" above to enroll and allocate the first member field plot.
                </Text>
              </View>
            )}

            {/* Crop Cycle Timeline */}
            {scopedFields.length > 0 && safeField.id !== 'Unassigned' ? renderTimeline() : null}
          </>
        )}

        {/* ═══════════════════════════════════════════════════════════════ */}
        {/* SRA Admin view */}
        {/* ═══════════════════════════════════════════════════════════════ */}
        {activeRole === 'SRA Admin' && (
          <>
            {deviceOnline && (
              <TouchableOpacity
                onPress={() => setShowProvisionUserModal(true)}
                style={{
                  backgroundColor: '#fff', borderWidth: 1.5, borderColor: COLORS.primary,
                  borderRadius: RADIUS.lg, paddingVertical: 12, paddingHorizontal: 16,
                  flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
                  marginBottom: 12, minHeight: 48, ...SHADOW.xs
                }}
              >
                <Ionicons name="person-add-outline" size={19} color={COLORS.primary} />
                <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.primary }}>Add User</Text>
              </TouchableOpacity>
            )}
            {!deviceOnline && (() => {
              const snapshotStatus = getSraOfflineSnapshotStatus();
              return (
                <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, backgroundColor: '#FFFBEB', borderWidth: 1, borderColor: '#FDE68A', borderRadius: RADIUS.md, padding: 12, marginBottom: SPACING.md }}>
                  <Ionicons name="cloud-offline-outline" size={19} color="#B45309" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12.5, fontWeight: '900', color: '#92400E' }}>
                      {snapshotStatus.available ? 'Cached district snapshot' : 'No cached district snapshot'}
                    </Text>
                    <Text style={{ fontSize: 11, lineHeight: 16, color: '#B45309', marginTop: 2 }}>
                      {snapshotStatus.available
                        ? `Read-only data last synchronized ${snapshotStatus.syncedAt ? new Date(snapshotStatus.syncedAt).toLocaleString() : 'at an unknown time'}. Pending reviews and official actions remain online-only.`
                        : 'Reconnect once to download analytics and certified audit history for offline viewing.'}
                    </Text>
                  </View>
                </View>
              );
            })()}
            {/* ── Block Farm Summary (SRA Supervision) ── */}
            {(() => {
              const availableFarms = [
                { id: 'All', label: 'All Block Farms', sublabel: `${canonicalBlockFarms.length} Cooperatives across district`, icon: 'business-outline' },
                ...canonicalBlockFarms.map(bf => ({
                  id: bf.id,
                  label: bf.name || bf.code || bf.id,
                  sublabel: `${bf.millDistrict
                    ? `Mill District: ${bf.millDistrict} · `
                    : ((bf.address || bf.location) ? `${bf.address || bf.location} · ` : '')}${Number(
                    bf.effectiveAreaHa ?? bf.declaredAreaHa ?? bf.declaredHa ?? bf.allocatedAreaHa ?? 0
                  ).toFixed(2)} Ha`,
                  icon: 'business-outline',
                  raw: bf
                }))
              ];

              return (
                <SearchableSelect
                  variant="capsule"
                  label="District Block Farms Overview"
                  options={availableFarms}
                  selectedValue={selectedFarm}
                  onSelect={(farm) => setSelectedFarm(farm.id)}
                  modalTitle="Select Block Farm"
                  searchPlaceholder="Search block farm or cooperative..."
                  leftIcon="business"
                />
              );
            })()}

            <View style={[s.receiptCard, s.sraSummaryCard]}>
              <View style={s.sraSummaryHeader}>
                <View style={s.sraSummaryHeading}>
                  <View style={s.sraSummaryIcon}>
                    <Ionicons name="stats-chart-outline" size={18} color={COLORS.primary} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={s.sraSummaryTitle}>Descriptive Summary</Text>
                    <Text style={s.sraSummarySubtitle}>
                      {selectedFarm === 'All'
                        ? 'All District Block Farms'
                        : (canonicalBlockFarms.find(farm => farm.id === selectedFarm)?.name || selectedFarm)}
                    </Text>
                  </View>
                </View>
                <TouchableOpacity
                  onPress={() => navigation.navigate('Analytics', {
                    blockFarmId: selectedFarm === 'All' ? undefined : selectedFarm
                  })}
                  style={s.sraAnalyticsButton}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Open district analytics"
                >
                  <Ionicons name="bar-chart-outline" size={15} color={COLORS.primary} />
                  <Text style={s.sraAnalyticsButtonText}>Analytics</Text>
                  <Ionicons name="arrow-forward" size={14} color={COLORS.primary} />
                </TouchableOpacity>
              </View>

              {(() => {
                const isAll = selectedFarm === 'All' || selectedFarm === 'All Block Farms';
                const selectedFarmRecords = isAll
                  ? canonicalBlockFarms
                  : canonicalBlockFarms.filter(farm => farm.id === selectedFarm || farm.name === selectedFarm);
                const selectedFarmIds = new Set(selectedFarmRecords.map(farm => farm.id));
                const farmFields = fields.filter(field => selectedFarmIds.has(field.blockFarmId));
                const farmFieldIds = farmFields.map(f => f.id);
                const farmFieldById = new Map(farmFields.map(field => [field.id, field]));
                const farmLogs = operationLogs.filter(log => {
                  const field = farmFieldById.get(log.fieldId);
                  return Boolean(
                    field
                    && log.status === 'ACTIVE'
                    && log.isDraft !== true
                    && (!field.currentCycleId || log.cycleId === field.currentCycleId)
                  );
                });

                const totalHa = farmFields.reduce((sum, f) => sum + (parseFloat(f.ha) || 0), 0);
                const uniqueFarms = selectedFarmRecords.length;
                const uniqueMembers = new Set(farmFields.map(f => f.memberUserId).filter(Boolean)).size;
                const fManagers = new Set(selectedFarmRecords.map(farm => farm.managerUserId).filter(Boolean)).size;
                const totalCost = Number(farmLogs.reduce((sum, l) => sum + (Number(l.totalCost || l.cost) || 0), 0) || 0);
                const costPerHa = Number(totalHa > 0 ? Math.round(totalCost / totalHa) : 0 || 0);
                const compiledLogsCount = Number(farmLogs.length || 0);

                return (
                  <View style={s.sraSummaryContent}>
                    <View style={s.sraPrimaryMetric}>
                      <View style={s.sraMetricLabelRow}>
                        <Ionicons name="wallet-outline" size={14} color={COLORS.primary} />
                        <Text style={s.sraMetricLabel}>Average Cost / Ha</Text>
                      </View>
                      <Text style={s.sraPrimaryMetricValue}>₱{costPerHa.toLocaleString()}</Text>
                      <Text style={s.sraPrimaryMetricHint}>Current-cycle recorded operations</Text>
                    </View>

                    <View style={s.sraSupportingMetrics}>
                      <View style={s.sraSupportingMetric}>
                        <View style={s.sraMetricLabelRow}>
                          <Ionicons name="map-outline" size={14} color={COLORS.primary} />
                          <Text style={s.sraMetricLabel}>Total Area</Text>
                        </View>
                        <Text style={s.sraSupportingMetricValue}>
                          {totalHa.toFixed(1)} <Text style={s.sraMetricUnit}>Ha</Text>
                        </Text>
                      </View>

                      <View style={s.sraSupportingMetric}>
                        <View style={s.sraMetricLabelRow}>
                          <Ionicons name="reader-outline" size={14} color={COLORS.primary} />
                          <Text style={s.sraMetricLabel}>Current Cycle Logs</Text>
                        </View>
                        <Text style={s.sraSupportingMetricValue}>
                          {compiledLogsCount} <Text style={s.sraMetricUnit}>Logs</Text>
                        </Text>
                      </View>
                    </View>

                    <View style={s.sraContextWrap}>
                      <View style={s.sraContextChip}>
                        <Ionicons name="grid-outline" size={14} color={COLORS.primary} />
                        <Text style={s.sraContextText}>{uniqueFarms} {uniqueFarms === 1 ? 'Farm' : 'Farms'}</Text>
                      </View>
                      <View style={s.sraContextChip}>
                        <Ionicons name="people-outline" size={14} color={COLORS.primary} />
                        <Text style={s.sraContextText}>{uniqueMembers} Member{uniqueMembers === 1 ? '' : 's'}</Text>
                      </View>
                      <View style={s.sraContextChip}>
                        <Ionicons name="briefcase-outline" size={14} color={COLORS.primary} />
                        <Text style={s.sraContextText}>{fManagers} {fManagers === 1 ? 'Manager' : 'Managers'}</Text>
                      </View>
                    </View>
                  </View>
                );
              })()}
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <Text style={[s.sectionLabel, { marginBottom: 0 }]}>Audit Inbox</Text>
              <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.primary }}>
                {deviceOnline
                  ? `${auditReports.filter(report => canonicalAuditStatus(report.status) === AUDIT_STATUS.PENDING_REVIEW).length} Awaiting Review`
                  : 'Online only'}
              </Text>
            </View>

            {pendingAuditPage.items.map(report => (
              <TouchableOpacity
                key={report.reportId || report.id}
                style={[s.auditCard, { marginBottom: 8 }]}
                onPress={() => openPendingAuditInspection(report)}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 10 }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.text }}>{report.blockFarmName || report.blockFarm || report.blockFarmId}</Text>
                    <Text style={{ fontSize: 12, color: COLORS.textMuted, marginTop: 2 }}>{displayPeriod(report.periodKey || report.period)}</Text>
                    <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 3 }}>Manager: {report.compiledByName || report.compiledByUserId || 'Unknown'} · {report.deliveryMethod || report.submissionMethod || 'CLOUD'}</Text>
                    <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 3 }}>{report.operationCount || report.operationSnapshots?.length || 0} Operations · {report.fieldCount || report.fieldSnapshots?.length || 0} Fields · {Number(report.hectaresAudited || 0).toFixed(2)} Ha</Text>
                    <Text style={{ fontSize: 10, color: COLORS.textMuted, marginTop: 3 }}>Submitted: {report.submittedAt ? new Date(report.submittedAt).toLocaleString() : '—'}</Text>
                  </View>
                  <View style={{ alignItems: 'flex-end', justifyContent: 'space-between', gap: 6 }}>
                    <View style={{ backgroundColor: '#FEF3C7', paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.full, borderWidth: 1, borderColor: '#FDE68A', alignSelf: 'flex-end' }}>
                      <Text style={{ fontSize: 10, fontWeight: '800', color: '#92400E' }}>Awaiting Review</Text>
                    </View>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.primary }}>Review →</Text>
                  </View>
                </View>
              </TouchableOpacity>
            ))}



            {/* Scanner Card */}
            <TouchableOpacity style={[s.scannerCard, { marginBottom: SPACING.xl }]} onPress={() => setShowAuditReceiveOptions(true)}>
              <View style={s.scannerIcon}>
                <Ionicons name="qr-code" size={48} color={COLORS.primary} />
              </View>
              <Text style={s.scannerTitle}>Receive Audit Report</Text>
              <Text style={s.scannerSub}>Scan the Farm Manager's real QR transfer or resolve its report ID online.</Text>
              <View style={s.scannerBtn}>
                <Ionicons name="camera-outline" size={18} color="#fff" />
                <Text style={s.scannerBtnText}>Choose Receive Method</Text>
              </View>
            </TouchableOpacity>

            {/* Last Audit Summary Header */}
            <View style={{ marginBottom: SPACING.xs }}>
              <Text style={[s.sectionLabel, { marginBottom: 0 }]}>{t('last_scanned_report', 'Last Scanned Report')}</Text>
            </View>
            {(() => {
              const activeReport = lastScannedAuditReport;
              if (!activeReport) {
                return (
                  <View style={[s.auditCard, { alignItems: 'center', justifyContent: 'center', paddingVertical: 28, borderStyle: 'dashed', backgroundColor: '#FAFBFA' }]}>
                    <Ionicons name="qr-code-outline" size={36} color={COLORS.textMuted} style={{ marginBottom: 8 }} />
                    <Text style={{ fontSize: 13, fontWeight: '800', color: COLORS.text }}>No Report Scanned Yet</Text>
                    <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 3, textAlign: 'center', paddingHorizontal: 24, lineHeight: 16 }}>
                      Choose Scan QR or Input Code above to receive a Farm Manager audit report.
                    </Text>
                  </View>
                );
              }

              const repFields = activeReport.fieldCount ?? activeReport.fieldSnapshots?.length ?? 0;
              const repCost = Number(activeReport.totalCost || 0);
              const repLogs = activeReport.operationCount ?? activeReport.operationSnapshots?.length ?? 0;
              const repDate = activeReport.submittedAt || activeReport.compiledAt || activeReport.dateGenerated || activeReport.date || '—';
              const repTitle = `${activeReport.blockFarmName || activeReport.blockFarmId || 'Block Farm'} — ${displayPeriod(activeReport.periodKey || activeReport.period || activeReport.month)} Report`;
              const repExportId = activeReport.reportId || activeReport.id || activeReport.periodKey || activeReport.period || activeReport.month || 'report';
              const isExportingReport = exportingAuditId === repExportId;

              return (
                <View style={s.auditCard}>
                  <View style={s.auditHeader}>
                    <Ionicons name="document-text" size={18} color={COLORS.primary} />
                    <Text style={s.auditTitle}>{repTitle}</Text>
                  </View>
                  {activeReport.remainingOperationCount > 0 && (
                    <Text style={{ color: COLORS.textMuted, fontSize: 13, marginBottom: 12 }}>
                      {activeReport.remainingOperationCount} more operations were available when this version was compiled. Complete its review, then compile the next version for the remaining activity.
                    </Text>
                  )}
                  <View style={s.auditRow}>
                    <Text style={s.auditLabel}>{t('report_fields_reported', 'Total Fields Reported')}</Text>
                    <Text style={s.auditVal}>{repFields} {repFields === 1 ? 'field' : 'fields'}</Text>
                  </View>
                  <View style={s.auditRow}>
                    <Text style={[s.auditLabel, { color: COLORS.danger || '#B91C1C' }]}>Total production cost</Text>
                    <Text style={[s.auditVal, { color: COLORS.danger || '#B91C1C' }]}>Php {repCost.toLocaleString()}</Text>
                  </View>
                  <Text style={s.monthlyAuditNote}>{monthlyCostExplanation}</Text>
                  <AuditCostBreakdown path={monthlyBreakdownPath(activeReport)} />
                  <View style={s.auditRow}>
                    <Text style={s.auditLabel}>{t('report_compiled_logs', 'Compiled Operation Logs')}</Text>
                    <Text style={s.auditVal}>{repLogs} {repLogs === 1 ? 'log' : 'logs'}</Text>
                  </View>
                  <View style={s.auditRow}>
                    <Text style={s.auditLabel}>{t('report_generated_date', 'Report Generated')}</Text>
                    <Text style={s.auditVal}>{repDate}</Text>
                  </View>
                  <TouchableOpacity
                    style={[s.pdfBtn, isExportingReport && { opacity: 0.65 }]}
                    onPress={() => handleExportAuditPdf(activeReport)}
                    disabled={Boolean(exportingAuditId)}
                  >
                    {isExportingReport ? (
                      <ActivityIndicator size="small" color={COLORS.primary} />
                    ) : (
                      <Ionicons name="download-outline" size={16} color={COLORS.primary} />
                    )}
                    <Text style={s.pdfBtnText}>{isExportingReport ? 'Preparing PDF...' : 'Export PDF Report'}</Text>
                  </TouchableOpacity>
                </View>
              );
            })()}
          </>
        )}

      </ScrollView>

      {/* ── Add / Edit Log Full-Screen Modal ── */}
      

      {/* ── QR Code Display Modal ── */}
      <ProvisionUserModal
        visible={showProvisionUserModal}
        onClose={() => setShowProvisionUserModal(false)}
        session={session}
        blockFarms={canonicalBlockFarms}
        onCreated={() => setPendingUsersList([...pendingUsers])}
      />

      <AuditMemberReviewSheet
        data={auditMemberReview}
        onClose={() => setAuditMemberReview(null)}
        onContinue={continueAuditMemberReview}
        onCall={contactIncompleteMember}
      />

      <AnimatedBottomSheet
        visible={showIncompleteAuditFields}
        onClose={() => setShowIncompleteAuditFields(false)}
        dismissible
        backdropColor="rgba(0, 0, 0, 0.65)"
        sheetStyle={{ maxHeight: '86%' }}
      >
          <SafeAreaView edges={[]} style={{ flexShrink: 1, backgroundColor: COLORS.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24 }}>
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 18, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
              <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: '#FEF3C7', alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="people-outline" size={21} color="#B45309" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 17, fontWeight: '900', color: COLORS.text }}>Plots With No Recorded Operations</Text>
                <Text style={{ marginTop: 3, fontSize: 12, lineHeight: 17, color: COLORS.textMuted }}>
                  These plots have no synchronized operations for {compileMonth}. This does not block compilation. Follow up only if recorded work is still waiting to sync.
                </Text>
              </View>
              <TouchableOpacity
                accessibilityLabel="Close monthly coverage list"
                onPress={() => setShowIncompleteAuditFields(false)}
                style={{ width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.background }}
              >
                <Ionicons name="close" size={21} color={COLORS.text} />
              </TouchableOpacity>
            </View>

            <ScrollView style={{ flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ padding: 16, gap: 10 }} showsVerticalScrollIndicator={false}>
              {incompleteAuditFields.map(item => {
                const hasContact = Boolean(String(item.contactNumber || '').trim());
                return (
                  <View key={item.fieldId} style={{ borderWidth: 1, borderColor: '#E5E7EB', borderRadius: 14, padding: 13, backgroundColor: '#FFFFFF' }}>
                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
                      <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: '#EEF6EA', alignItems: 'center', justifyContent: 'center' }}>
                        <Ionicons name="person" size={16} color={COLORS.primary} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={{ fontSize: 14, fontWeight: '900', color: COLORS.text, flexShrink: 1 }}>{item.memberName || 'Unassigned member'}</Text>
                        <Text style={{ marginTop: 2, fontSize: 11.5, fontWeight: '700', color: COLORS.textSecondary }}>Field {item.fieldId}</Text>
                        <Text style={{ marginTop: 2, fontSize: 12, color: hasContact ? COLORS.primary : '#B45309' }}>
                          {hasContact ? item.contactNumber : 'No registered contact number'}
                        </Text>
                      </View>
                      <TouchableOpacity
                        accessibilityRole="button"
                        accessibilityLabel={hasContact ? `Call ${item.memberName || 'member'}` : 'Contact number unavailable'}
                        disabled={!hasContact}
                        onPress={() => contactIncompleteMember(item.contactNumber)}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 12, borderRadius: 10, backgroundColor: hasContact ? COLORS.primary : '#E5E7EB', opacity: hasContact ? 1 : 0.75 }}
                      >
                        <Ionicons name="call" size={15} color={hasContact ? '#FFFFFF' : COLORS.textMuted} />
                        <Text style={{ fontSize: 12, fontWeight: '900', color: hasContact ? '#FFFFFF' : COLORS.textMuted }}>Call</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}
            </ScrollView>

            <View style={{ padding: 16, borderTopWidth: 1, borderTopColor: COLORS.border }}>
              <TouchableOpacity
                onPress={() => setShowIncompleteAuditFields(false)}
                style={{ minHeight: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.primary }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '900' }}>Done</Text>
              </TouchableOpacity>
            </View>
          </SafeAreaView>
      </AnimatedBottomSheet>

      <AuditQrSheet
        visible={showQR} onClose={closeAuditQr} data={activeQRData} qrRef={qrSvgRef}
        saving={isSavingQrImage} onSave={saveCurrentQrImage} submitting={submittingAuditId}
        onSendCloud={() => { const report = activeQRData?.report; closeAuditQr(); handleSubmitAuditReport(report); }}
      />

      {/* ── Custom Calendar Modal ── */}
      <Modal visible={showCalendar} transparent animationType="fade" onRequestClose={closeOperationDatePicker}>
        <View style={s.qrOverlay}>
          <View style={[s.qrModal, { width: '92%', maxWidth: 380, padding: 0, overflow: 'hidden', borderRadius: RADIUS.xl }]}>
            
            {/* Calendar Header with Month & Year Navigation */}
            <View style={{ backgroundColor: COLORS.primary, paddingVertical: 14, paddingHorizontal: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <TouchableOpacity 
                style={{ padding: 6, borderRadius: RADIUS.sm, backgroundColor: 'rgba(255,255,255,0.15)' }}
                onPress={() => setCalDate(new Date(calDate.getFullYear(), calDate.getMonth() - 1, 1))}
              >
                <Ionicons name="chevron-back" size={20} color="#fff" />
              </TouchableOpacity>
              <View style={{ alignItems: 'center' }}>
                <Text style={{ color: '#fff', fontSize: 16, fontWeight: '900', letterSpacing: 0.3 }}>
                  {new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(calDate)}
                </Text>
                <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 10.5, fontWeight: '600', marginTop: 1 }}>Select Operation Date</Text>
              </View>
              <TouchableOpacity 
                style={{ padding: 6, borderRadius: RADIUS.sm, backgroundColor: 'rgba(255,255,255,0.15)' }}
                onPress={() => setCalDate(new Date(calDate.getFullYear(), calDate.getMonth() + 1, 1))}
              >
                <Ionicons name="chevron-forward" size={20} color="#fff" />
              </TouchableOpacity>
            </View>

            {/* Quick 1-Tap Preset Date Chips */}
            <View style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4, backgroundColor: '#F8FAF5', borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
              {[
                { label: 'Today', offsetDays: 0 },
                { label: 'Yesterday', offsetDays: 1 },
                { label: '2 Days Ago', offsetDays: 2 },
              ].map(preset => (
                <TouchableOpacity
                  key={preset.label}
                  style={{ flex: 1, paddingVertical: 6, backgroundColor: '#fff', borderRadius: RADIUS.xs, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center' }}
                  onPress={() => {
                    const d = new Date();
                    d.setDate(d.getDate() - preset.offsetDays);
                    setLogForm(p => ({ ...p, period: normalizeCalendarDate(d) }));
                    closeOperationDatePicker();
                  }}
                  activeOpacity={0.75}
                >
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.primary }}>{preset.label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            {/* Calendar Grid */}
            <View style={{ padding: 16, paddingBottom: 12 }}>
              {/* Day of Week Headers */}
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10 }}>
                {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d, idx) => (
                  <Text key={d + idx} style={{ width: 36, textAlign: 'center', fontSize: 11.5, color: COLORS.textMuted, fontWeight: '800' }}>{d}</Text>
                ))}
              </View>

              {/* Day Number Cells */}
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: 6, justifyContent: 'space-between' }}>
                {Array.from({ length: new Date(calDate.getFullYear(), calDate.getMonth(), 1).getDay() }).map((_, i) => (
                  <View key={`blank-${i}`} style={{ width: 36, height: 36 }} />
                ))}
                
                {Array.from({ length: new Date(calDate.getFullYear(), calDate.getMonth() + 1, 0).getDate() }).map((_, i) => {
                  const day = i + 1;
                  const thisDateIso = normalizeCalendarDate(new Date(calDate.getFullYear(), calDate.getMonth(), day, 12));
                  const isSelected = normalizeCalendarDate(logForm.period) === thisDateIso;
                  const now = new Date();
                  const isToday = calDate.getFullYear() === now.getFullYear() && calDate.getMonth() === now.getMonth() && day === now.getDate();

                  return (
                    <TouchableOpacity
                      key={day}
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 18,
                        justifyContent: 'center',
                        alignItems: 'center',
                        backgroundColor: isSelected ? COLORS.primary : isToday ? '#E2EED9' : 'transparent',
                        borderWidth: isToday && !isSelected ? 1.5 : 0,
                        borderColor: COLORS.primary
                      }}
                      onPress={() => {
                        setLogForm(p => ({ ...p, period: thisDateIso }));
                        closeOperationDatePicker();
                      }}
                      activeOpacity={0.7}
                    >
                      <Text style={{
                        fontSize: 13,
                        color: isSelected ? '#fff' : isToday ? COLORS.primary : COLORS.text,
                        fontWeight: isSelected || isToday ? '800' : '500'
                      }}>
                        {day}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>

            {/* Selected Date Summary & Actions */}
            <View style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: COLORS.border, backgroundColor: '#FAFAFA' }}>
              <TouchableOpacity style={{ flex: 1, paddingVertical: 13, alignItems: 'center' }} onPress={closeOperationDatePicker}>
                <Text style={{ color: COLORS.textMuted, fontWeight: '700', fontSize: 13 }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={{ flex: 1, paddingVertical: 13, alignItems: 'center', backgroundColor: COLORS.primary }} onPress={closeOperationDatePicker}>
                <Text style={{ color: '#fff', fontWeight: '800', fontSize: 13 }}>Confirm Date</Text>
              </TouchableOpacity>
            </View>

          </View>
        </View>
      </Modal>

      {/* ── REAL SRA QR SCANNER & VERIFIER MODAL ── */}
      {/* SRA audit receive method selection. Camera and manual entry are separate modes. */}
      <Modal visible={showAuditReceiveOptions} transparent animationType="fade" onRequestClose={() => setShowAuditReceiveOptions(false)}>
        <View style={s.qrOverlay}>
          <View style={[s.qrModal, { width: width > 500 ? 400 : '90%', padding: 22 }]}>
            <Text style={{ fontSize: 18, fontWeight: '900', color: COLORS.text, textAlign: 'center' }}>Receive Audit Report</Text>
            <Text style={{ fontSize: 12, color: COLORS.textMuted, textAlign: 'center', marginTop: 6, marginBottom: 18 }}>Choose one receive method.</Text>
            <TouchableOpacity
              style={{ width: '100%', paddingVertical: 14, borderRadius: 10, backgroundColor: COLORS.primary, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}
              onPress={() => { setShowAuditReceiveOptions(false); setShowScanner(true); }}
            >
              <Ionicons name="camera-outline" size={19} color="#FFFFFF" />
              <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>Scan QR</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={{ width: '100%', marginTop: 10, paddingVertical: 14, borderRadius: 10, borderWidth: 1, borderColor: COLORS.primary, backgroundColor: '#FFFFFF', alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 8 }}
              onPress={() => { setShowAuditReceiveOptions(false); setManualTransferCode(''); setShowTransferCodeInput(true); }}
            >
              <Ionicons name="keypad-outline" size={19} color={COLORS.primary} />
              <Text style={{ color: COLORS.primary, fontSize: 14, fontWeight: '800' }}>Input Code</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ marginTop: 16, paddingVertical: 8 }} onPress={() => setShowAuditReceiveOptions(false)}>
              <Text style={{ color: COLORS.textMuted, fontSize: 13, fontWeight: '700' }}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={showTransferCodeInput} transparent animationType="fade" onRequestClose={() => setShowTransferCodeInput(false)}>
        <View style={s.qrOverlay}>
          <View style={[s.qrModal, { width: width > 500 ? 420 : '90%', padding: 22 }]}>
            <Text style={{ fontSize: 18, fontWeight: '900', color: COLORS.text }}>Enter Transfer Code</Text>
            <Text style={{ fontSize: 12, color: COLORS.textMuted, marginTop: 5, marginBottom: 14 }}>Enter the real report ID or audit hash supplied by the Farm Manager. An internet connection is required.</Text>
            <TextInput
              value={manualTransferCode}
              onChangeText={setManualTransferCode}
              placeholder="AUD-… or HUG-…"
              autoCapitalize="characters"
              autoCorrect={false}
              editable={!isResolvingTransferCode}
              style={{ width: '100%', borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 12, fontSize: 14, backgroundColor: '#FFFFFF' }}
            />
            <TouchableOpacity
              disabled={!manualTransferCode.trim() || isResolvingTransferCode}
              style={{ width: '100%', marginTop: 12, paddingVertical: 13, borderRadius: 10, backgroundColor: COLORS.primary, alignItems: 'center', opacity: !manualTransferCode.trim() || isResolvingTransferCode ? 0.55 : 1 }}
              onPress={handleManualTransferSubmit}
            >
              {isResolvingTransferCode ? <ActivityIndicator size="small" color="#FFFFFF" /> : <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>Submit</Text>}
            </TouchableOpacity>
            <TouchableOpacity disabled={isResolvingTransferCode} style={{ marginTop: 12, paddingVertical: 8 }} onPress={() => setShowTransferCodeInput(false)}>
              <Text style={{ color: COLORS.textMuted, fontSize: 13, fontWeight: '700' }}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Real SRA QR scanner with camera and image-upload inputs. */}
      <LiveQRScanner
        visible={showScanner}
        onClose={() => setShowScanner(false)}
        onCodeDetected={(code, metadata) => handleScanOrSubmitCode(code, metadata)}
      />

      {/* ── SRA Audit Inspection & Certification Modal ── */}
      <Modal
        visible={showSRAInspectModal}
        animationType="none"
        presentationStyle="fullScreen"
        statusBarTranslucent={false}
        onRequestClose={closeAuditInspection}
      >
        <SafeAreaView style={s.auditInspectionPage} edges={['top', 'bottom']}>
            {/* Clean Modal Header */}
            <View style={s.auditInspectionHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, marginLeft: 44, paddingRight: SPACING.sm }}>
                <View style={{ width: 38, height: 38, borderRadius: 10, backgroundColor: COLORS.primaryBg, alignItems: 'center', justifyContent: 'center' }}>
                  <Ionicons name="shield-checkmark-outline" size={20} color={COLORS.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <View style={{ alignSelf: 'flex-start', backgroundColor: COLORS.primaryBg, paddingHorizontal: 7, paddingVertical: 2, borderRadius: RADIUS.xs, marginBottom: 2 }}>
                    <Text style={{ fontSize: 9.5, fontWeight: '900', color: COLORS.primary, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                      {scannedAuditDuplicate
                        ? 'Duplicate Record'
                        : canonicalAuditStatus(scannedAuditReport?.status) === AUDIT_STATUS.CERTIFIED
                          ? 'Certified Inspection'
                          : canonicalAuditStatus(scannedAuditReport?.status) === AUDIT_STATUS.PENDING_REVIEW
                            ? 'SRA Audit Review'
                            : scannedAuditReport?.integrityStatus === 'VERIFIED'
                              ? 'Verified Audit Report'
                              : 'Audit Report Found'}
                    </Text>
                  </View>
                  <Text selectable style={{ fontSize: 15, fontWeight: '800', color: COLORS.text }}>
                    {scannedAuditReport?.reportId || scannedAuditReport?.id || 'HUGPONG Audit Report'}
                  </Text>
                  <Text style={{ fontSize: 11, color: COLORS.textMuted, marginTop: 1 }}>
                    {scannedAuditReport?.blockFarmName || scannedAuditReport?.blockFarmId || 'District Block Farm'} · {scannedAuditReport?.periodKey ? displayPeriod(scannedAuditReport.periodKey) : 'Monthly Audit'}
                  </Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={closeAuditInspection}
                disabled={isAuditActionPending || isCertifyingAudit}
                accessibilityRole="button"
                accessibilityLabel="Back"
                style={{ position: 'absolute', left: SPACING.lg, width: 44, height: 44, alignItems: 'center', justifyContent: 'center', opacity: isAuditActionPending || isCertifyingAudit ? 0.45 : 1 }}
              >
                <Ionicons name="arrow-back" size={22} color={COLORS.text} />
              </TouchableOpacity>
            </View>

            <ScrollView
              style={{ flex: 1 }}
              showsVerticalScrollIndicator
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={s.auditInspectionContent}
            >
              {isLoadingAuditInspection && (
                <View style={s.auditInspectionLoadingCard}>
                  <ActivityIndicator size="small" color={COLORS.primary} />
                  <Text style={s.auditInspectionLoadingText}>Loading the complete report and operation table...</Text>
                </View>
              )}
              {!!auditInspectionError && (
                <View style={s.auditInspectionErrorCard}>
                  <Ionicons name="warning-outline" size={18} color="#B45309" />
                  <Text style={s.auditInspectionErrorText}>{auditInspectionError}</Text>
                </View>
              )}
              {/* Status / Integrity Banner */}
              {scannedAuditReport?.status === 'CERTIFIED' ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#EBF7EE', padding: 12, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#A3E635' }}>
                  <Ionicons name="shield-checkmark" size={20} color={COLORS.success} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.success }}>
                      SRA Certified Record
                    </Text>
                    <Text style={{ fontSize: 10.5, color: '#15803D', marginTop: 1 }}>
                      Hash: {scannedAuditReport?.qrSignature || scannedAuditReport?.qrHash || 'Verified'}
                    </Text>
                  </View>
                  <View style={{ backgroundColor: '#DCFCE7', paddingHorizontal: 7, paddingVertical: 2.5, borderRadius: RADIUS.xs }}>
                    <Text style={{ fontSize: 9.5, fontWeight: '900', color: COLORS.success }}>CERTIFIED</Text>
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#FEF3C7', padding: 12, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#F59E0B' }}>
                  <Ionicons name="time" size={20} color="#D97706" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#92400E' }}>
                      {scannedAuditReport?.integrityStatus === 'VERIFIED'
                        ? 'Awaiting Certification'
                        : scannedAuditReport?.integrityStatus === 'OFFLINE_DECODED'
                          ? 'Offline QR Decoded'
                          : 'Audit Decoded from QR'}
                    </Text>
                    <Text style={{ fontSize: 10.5, color: '#B45309', marginTop: 1 }}>
                      {scannedAuditReport?.integrityStatus === 'VERIFIED'
                        ? 'Integrity verified. Ready for SRA Regulatory Inspector seal.'
                        : scannedAuditReport?.integrityStatus === 'OFFLINE_DECODED'
                          ? 'Package consistency was checked locally. Server confirmation and all regulatory actions remain pending.'
                          : 'Decoded successfully. Ready for cloud import into SRA Audit Inbox.'}
                    </Text>
                  </View>
                  <View style={{ backgroundColor: '#FDE68A', paddingHorizontal: 7, paddingVertical: 2.5, borderRadius: RADIUS.xs }}>
                    <Text style={{ fontSize: 9.5, fontWeight: '900', color: '#92400E' }}>
                      {scannedAuditReport?.integrityStatus === 'VERIFIED'
                        ? 'VERIFIED'
                        : scannedAuditReport?.integrityStatus === 'OFFLINE_DECODED'
                          ? 'OFFLINE'
                          : 'PENDING'}
                    </Text>
                  </View>
                </View>
              )}

              {/* 3 Metrics Tiles: Total Cost, Fields Reported, Compiled Logs */}
              {(() => {
                const opSnapshots = inspectionOperations;
                const fieldCnt = scannedAuditReport?.fieldsReported ?? scannedAuditReport?.fieldCount ?? (
                  Array.isArray(scannedAuditReport?.fieldSnapshots) && scannedAuditReport.fieldSnapshots.length > 0
                    ? scannedAuditReport.fieldSnapshots.length
                    : (opSnapshots.length > 0 ? new Set(opSnapshots.map(o => o.fieldId).filter(Boolean)).size : 1)
                );
                const logCnt = scannedAuditReport?.logsCount ?? scannedAuditReport?.totalLogs ?? scannedAuditReport?.operationCount ?? opSnapshots.length;

                return (
                  <View style={{ flexDirection: 'row', backgroundColor: '#F8FAF5', borderRadius: RADIUS.md, paddingVertical: 11, paddingHorizontal: 8, alignItems: 'center', borderWidth: 1, borderColor: '#E5E7EB' }}>
                    <View style={{ flex: 1, alignItems: 'center' }}>
                      <Text style={{ fontSize: 16, fontWeight: '900', color: COLORS.danger || '#B91C1C' }}>
                        ₱{Number(scannedAuditReport?.totalCost || 0).toLocaleString()}
                      </Text>
                      <Text style={{ fontSize: 10, fontWeight: '600', color: COLORS.danger || '#B91C1C', marginTop: 2 }}>Total production cost</Text>
                    </View>
                    <View style={{ width: 1, height: 24, backgroundColor: '#E2E8DC' }} />
                    <View style={{ flex: 1, alignItems: 'center' }}>
                      <Text style={{ fontSize: 16, fontWeight: '900', color: COLORS.primary }}>
                        {fieldCnt}
                      </Text>
                      <Text style={{ fontSize: 10, fontWeight: '600', color: COLORS.textMuted, marginTop: 2 }}>Fields Reported</Text>
                    </View>
                    <View style={{ width: 1, height: 24, backgroundColor: '#E2E8DC' }} />
                    <View style={{ flex: 1, alignItems: 'center' }}>
                      <Text style={{ fontSize: 16, fontWeight: '900', color: COLORS.text }}>
                        {logCnt}
                      </Text>
                      <Text style={{ fontSize: 10, fontWeight: '600', color: COLORS.textMuted, marginTop: 2 }}>Compiled Logs</Text>
                    </View>
                  </View>
                );
              })()}

              <Text style={s.monthlyAuditNote}>{monthlyCostExplanation}</Text>

              {/* Farm & Report Metadata */}
              <View style={{ backgroundColor: '#F8FAF5', padding: 12, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#E5E7EB', gap: 6 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>Block Farm:</Text>
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text }}>{scannedAuditReport?.blockFarmName || scannedAuditReport?.blockFarmId || 'District Block Farm'}</Text>
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>Audit Period:</Text>
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text }}>{scannedAuditReport?.periodKey ? displayPeriod(scannedAuditReport.periodKey) : (scannedAuditReport?.period || 'Monthly')}</Text>
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>Farm Manager:</Text>
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.text }}>{scannedAuditReport?.compiledByName || scannedAuditReport?.compiledByUserId || 'Farm Manager'}</Text>
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>Generated:</Text>
                  <Text style={{ maxWidth: '65%', fontSize: 11.5, fontWeight: '800', color: COLORS.text, textAlign: 'right' }}>
                    {scannedAuditReport?.compiledAt
                      ? new Date(scannedAuditReport.compiledAt).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })
                      : (scannedAuditReport?.dateGenerated || 'Recently generated')}
                  </Text>
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>Total Audited Area:</Text>
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.primary }}>{Number(scannedAuditReport?.hectaresAudited || scannedAuditReport?.totalHectares || 1).toFixed(2)} Ha</Text>
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.textMuted }}>QR Hash ID:</Text>
                  <Text selectable style={{ maxWidth: '65%', fontSize: 10.5, fontWeight: '800', color: COLORS.primary, fontFamily: 'monospace', textAlign: 'right' }}>
                    {scannedAuditReport?.qrSignature || scannedAuditReport?.qrHash || 'Unavailable'}
                  </Text>
                </View>
              </View>

              {inspectionFields.length > 0 && (
                <View style={{ backgroundColor: '#fff', padding: 12, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#DCE7DA', gap: 7 }}>
                  <Text style={{ fontSize: 12, fontWeight: '900', color: COLORS.text }}>Field Summary ({inspectionFields.length})</Text>
                  <Text style={{ fontSize: 10, color: COLORS.textMuted }}>Swipe sideways to review every column.</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ minWidth: 610 }}>
                    <View style={{ width: 610, borderWidth: 1, borderColor: '#E5E7EB', borderRadius: RADIUS.sm, overflow: 'hidden' }}>
                      <View style={{ flexDirection: 'row', backgroundColor: '#EEF5EA', paddingVertical: 8, paddingHorizontal: 8 }}>
                        <Text style={{ width: 125, fontSize: 9.5, fontWeight: '900', color: COLORS.text }}>FIELD</Text>
                        <Text style={{ width: 150, fontSize: 9.5, fontWeight: '900', color: COLORS.text }}>MEMBER</Text>
                        <Text style={{ width: 70, fontSize: 9.5, fontWeight: '900', color: COLORS.text, textAlign: 'right' }}>AREA</Text>
                        <Text style={{ width: 70, fontSize: 9.5, fontWeight: '900', color: COLORS.text, textAlign: 'right' }}>LOGS</Text>
                        <Text style={{ width: 175, fontSize: 9.5, fontWeight: '900', color: COLORS.text, textAlign: 'right' }}>TOTAL COST</Text>
                      </View>
                      {inspectionFields.map((field, index) => (
                        <View key={field.fieldId || `field-${index}`} style={{ flexDirection: 'row', paddingVertical: 8, paddingHorizontal: 8, borderTopWidth: index === 0 ? 0 : 1, borderTopColor: '#EEF2EC', backgroundColor: index % 2 ? '#FBFCFA' : '#FFFFFF' }}>
                          <Text selectable style={{ width: 125, fontSize: 10.5, fontWeight: '800', color: COLORS.text }}>{field.fieldId || '—'}</Text>
                          <Text style={{ width: 150, fontSize: 10.5, color: COLORS.text }}>{field.memberName || field.memberId || '—'}</Text>
                          <Text style={{ width: 70, fontSize: 10.5, color: COLORS.text, textAlign: 'right' }}>{Number(field.areaHa || 0).toFixed(2)} ha</Text>
                          <Text style={{ width: 70, fontSize: 10.5, color: COLORS.text, textAlign: 'right' }}>{field.operationCount ?? field.operationLogIds?.length ?? 0}</Text>
                          <Text style={{ width: 175, fontSize: 10.5, fontWeight: '800', color: COLORS.primary, textAlign: 'right' }}>Php {Number(field.totalCost || 0).toLocaleString()}</Text>
                        </View>
                      ))}
                    </View>
                  </ScrollView>
                </View>
              )}

              {/* Compiled operation table */}
              {inspectionOperations.length > 0 && <AuditCostBreakdown path={monthlyBreakdownPath(scannedAuditReport)} />}
              {inspectionOperations.length > 0 && (
                <View style={{ backgroundColor: '#fff', padding: 12, borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#E5E7EB', gap: 6 }}>
                  <Text style={{ fontSize: 11.5, fontWeight: '800', color: COLORS.primary, marginBottom: 2 }}>
                    Operation Details ({inspectionOperations.length})
                  </Text>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#EEF5EA', borderRadius: RADIUS.xs, paddingHorizontal: 8, paddingVertical: 6 }}>
                    <Text style={{ fontSize: 9.5, fontWeight: '900', color: COLORS.text }}>OPERATION / FIELD / DATE / STAGE</Text>
                    <Text style={{ fontSize: 9.5, fontWeight: '900', color: COLORS.text }}>COST</Text>
                  </View>
                  {inspectionOperations.map((operation, opIdx) => {
                    const isLast = opIdx === inspectionOperations.length - 1;
                    return (
                      <View key={operation.operationLogId || `op-${opIdx}`} style={{ paddingVertical: 6, borderBottomWidth: isLast ? 0 : 1, borderBottomColor: '#F3F4F6' }}>
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                          <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.text, flex: 1, paddingRight: 6 }}>
                            {operation.operationName || operation.operationDefinitionId}
                          </Text>
                          <Text style={{ fontSize: 12, fontWeight: '900', color: COLORS.primary }}>
                            Php {Number(operation.totalCost || 0).toLocaleString()}
                          </Text>
                        </View>
                        {operation.childOperationName ? (
                          <Text style={{ fontSize: 10.5, fontWeight: '700', color: COLORS.textSecondary, marginTop: 2 }}>
                            Child operation: {operation.childOperationName}
                          </Text>
                        ) : null}
                        <Text style={{ fontSize: 10.5, color: COLORS.textMuted, marginTop: 2 }}>
                          {operation.fieldId} · {operation.performedOn || operation.date} · Stage {operation.stageNumber || 1}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              )}
              {inspectionOperations.length === 0 && (
                <View style={{ padding: 12, borderRadius: RADIUS.md, backgroundColor: '#FEF3C7', borderWidth: 1, borderColor: '#FDE68A', flexDirection: 'row', gap: 8 }}>
                  <Ionicons name="warning-outline" size={18} color="#B45309" />
                  <Text style={{ flex: 1, fontSize: 11, lineHeight: 16, color: '#92400E' }}>
                    Operation rows are unavailable. Reload the authoritative report before certifying it.
                  </Text>
                </View>
              )}

              {/* Verification Info if Certified */}
              {scannedAuditReport?.verifiedBy && (
                <View style={{ padding: 10, backgroundColor: '#F3F4F6', borderRadius: RADIUS.xs }}>
                  <Text style={{ fontSize: 11, color: COLORS.textMuted }}>Certified By: <Text style={{ fontWeight: '700', color: COLORS.text }}>{scannedAuditReport.verifiedBy}</Text></Text>
                  {scannedAuditReport.certifiedAt && <Text style={{ fontSize: 10, color: COLORS.textMuted, marginTop: 2 }}>Certified On: {scannedAuditReport.certifiedAt}</Text>}
                </View>
              )}
            {/* Review actions follow the compiled data so the report is inspected first. */}
            <Text style={{ fontSize: 12, lineHeight: 18, color: COLORS.textMuted }}>This report covers its recorded operations only. Plots without monthly records are not counted as audited.</Text>
            <View style={{ paddingTop: 4, paddingBottom: SPACING.lg, gap: 8, backgroundColor: COLORS.background }}>
              <Text style={{ fontSize: 12, fontWeight: '900', color: COLORS.text, marginTop: 2 }}>Review Decision</Text>
              {scannedAuditDuplicate && (
                <TouchableOpacity
                  style={{ backgroundColor: COLORS.primary, paddingVertical: 13, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 7, ...SHADOW.sm }}
                  onPress={() => setScannedAuditDuplicate(false)}
                >
                  <Ionicons name="document-text-outline" size={17} color="#fff" />
                  <Text style={{ color: '#fff', fontWeight: '800', fontSize: 13 }}>View Existing Report</Text>
                </TouchableOpacity>
              )}
              {!scannedAuditDuplicate && scannedAuditReport?.integrityStatus !== 'VERIFIED' && (
                <TouchableOpacity
                  disabled={isAuditActionPending || isCertifyingAudit}
                  style={{ backgroundColor: COLORS.primary, paddingVertical: 13, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 7, opacity: isAuditActionPending || isCertifyingAudit ? 0.6 : 1, ...SHADOW.sm }}
                  onPress={handleImportScannedAudit}
                >
                  {isAuditActionPending ? <ActivityIndicator size="small" color="#fff" /> : <Ionicons name="cloud-upload-outline" size={17} color="#fff" />}
                  <Text style={{ color: '#fff', fontWeight: '800', fontSize: 13.5 }}>
                    {isAuditActionPending ? 'Importing Report...' : 'Import Report'}
                  </Text>
                </TouchableOpacity>
              )}
              {!scannedAuditDuplicate && scannedAuditReport?.integrityStatus === 'VERIFIED' && canonicalAuditStatus(scannedAuditReport?.status) === AUDIT_STATUS.PENDING_REVIEW && (
                <>
                  <TextInput
                    value={auditReturnReason}
                    onChangeText={setAuditReturnReason}
                    placeholder="Reason for correction"
                    multiline
                    style={{ minHeight: 64, borderWidth: 1, borderColor: '#D1D5DB', borderRadius: RADIUS.md, padding: 10, fontSize: 12, textAlignVertical: 'top', backgroundColor: '#fff' }}
                  />
                  <TouchableOpacity
                    disabled={isAuditActionPending || isCertifyingAudit || !auditReturnReason.trim()}
                    style={{ paddingVertical: 12, borderRadius: RADIUS.md, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 7, borderWidth: 1, borderColor: '#B45309', opacity: isAuditActionPending || isCertifyingAudit || !auditReturnReason.trim() ? 0.5 : 1 }}
                    onPress={() => handleReturnAuditReport(scannedAuditReport)}
                  >
                    {isAuditActionPending && <ActivityIndicator size="small" color="#92400E" />}
                    <Text style={{ color: '#92400E', fontWeight: '800', fontSize: 13 }}>{isAuditActionPending ? 'Returning...' : 'Return Audit'}</Text>
                  </TouchableOpacity>
                </>
              )}
              {!scannedAuditDuplicate && inspectionOperations.length > 0 && scannedAuditReport?.integrityStatus === 'VERIFIED' && canonicalAuditStatus(scannedAuditReport?.status) === AUDIT_STATUS.PENDING_REVIEW && (
                <TouchableOpacity
                  disabled={isAuditActionPending || isCertifyingAudit}
                  style={{ backgroundColor: COLORS.success, paddingVertical: 13, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 7, opacity: isAuditActionPending || isCertifyingAudit ? 0.6 : 1, ...SHADOW.sm }}
                  onPress={() => handleCertifyReport(scannedAuditReport)}
                >
                  {isCertifyingAudit ? <ActivityIndicator size="small" color="#fff" /> : <Ionicons name="shield-checkmark-outline" size={18} color="#fff" />}
                  <Text style={{ color: '#fff', fontWeight: '800', fontSize: 13 }}>{isCertifyingAudit ? 'Certifying Audit...' : 'Certify Audit Report'}</Text>
                </TouchableOpacity>
              )}
              {!scannedAuditDuplicate && scannedAuditReport?.integrityStatus === 'VERIFIED' && canonicalAuditStatus(scannedAuditReport?.status) === AUDIT_STATUS.CERTIFIED && (
                <View style={{ backgroundColor: '#EBF7EE', paddingVertical: 10, borderRadius: RADIUS.md, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6, borderWidth: 1, borderColor: COLORS.success }}>
                  <Ionicons name="checkmark-done" size={17} color={COLORS.success} />
                  <Text style={{ color: COLORS.success, fontWeight: '800', fontSize: 12 }}>Certified &amp; Immutable</Text>
                </View>
              )}
              <TouchableOpacity
                style={{ paddingVertical: 11, borderRadius: RADIUS.md, alignItems: 'center', backgroundColor: '#F3F4F6', borderWidth: 1, borderColor: '#E5E7EB' }}
                onPress={closeAuditInspection}
              >
                <Text style={{ color: COLORS.text, fontWeight: '700', fontSize: 12.5 }}>
                  {scannedAuditReport?.integrityStatus === 'VERIFIED' && !scannedAuditDuplicate ? 'Close Inspector' : 'Cancel'}
                </Text>
              </TouchableOpacity>
            </View>
            </ScrollView>
          </SafeAreaView>
      </Modal>
      {/* ── Fields Search Modal ── */}
      

      {/* ── Audit History & Monthly Breakdown Modal ── */}
      

      <TakeoverAuthorizationModal
        visible={showTakeOverAuthModal} fieldId={selectedField?.id || safeField.id}
        memberName={resolveFieldMember(safeField)} area={Number(safeField.ha) > 0 ? String(safeField.ha) + ' Ha' : 'Area not recorded'}
        farmName={resolveFieldBlockFarm(safeField)} stageName={getFieldStageLabel(safeField)}
        password={takeOverAuthPassword} error={takeOverAuthError} busy={authorizingTakeOver}
        onPasswordChange={value => { setTakeOverAuthPassword(value); setTakeOverAuthError(''); }}
        onAuthorize={handleConfirmTakeOverAuth} onClose={closeTakeOverAuthorization}
      />

      {editAuthorizationModal}

      {/* ── Log Revision History & Audit Trail Modal ── */}
      

      {/* ── Manager Assign Field Modal ── */}
      

      {/* ── Pending Farmer Registrations Modal ── */}
      

      {/* ── Crop Cycle Selection Modal ── */}
      

      {/* ── Stage Editor Modal ── */}
      

      {/* ── Dedicated Full History & Ledger Modal (Full Screen) ── */}
      

    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: COLORS.background },
  scroll: { padding: SPACING.lg, gap: SPACING.md, paddingBottom: 32 },

  // Role switcher
  roleBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderColor: COLORS.primary, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5 },
  roleBtnText: { fontSize: 11, fontWeight: '700', color: COLORS.primary },
  roleBanner: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: SPACING.lg, paddingVertical: 10 },
  bannerMember: { backgroundColor: '#4A7C2F' },
  bannerManager: { backgroundColor: '#1A6B9A' },
  bannerSRA: { backgroundColor: '#8F3A8F' },
  roleBannerText: { fontSize: 12, fontWeight: '600', color: '#fff', flex: 1, lineHeight: 17 },

  // Section
  sectionLabel: { fontSize: 11, fontWeight: '700', color: COLORS.textMuted, textTransform: 'uppercase', letterSpacing: 0.5 },
  sectionRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },

  // Field Card
  fieldCard: { backgroundColor: '#fff', borderRadius: RADIUS.lg, padding: 18, gap: 8, ...SHADOW.card, borderWidth: 1, borderColor: COLORS.border },
  fieldCardTop: { flexDirection: 'column', alignItems: 'stretch', gap: 12 },
  fieldIdBadge: { backgroundColor: COLORS.primaryBg, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
  fieldIdText: { fontSize: 15, fontWeight: '900', color: COLORS.primary },
  fieldHa: { fontSize: 14, fontWeight: '800', color: COLORS.textSecondary },
  fieldMember: { fontSize: 14, fontWeight: '700', color: COLORS.text },
  fieldStage: { fontSize: 13, color: COLORS.textMuted },
  fieldStageVal: { fontWeight: '800', color: COLORS.text },
  fieldSync: { fontSize: 12, color: COLORS.textMuted },

  // Field Chips (Manager & Member)
  fieldChip: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1.5, borderColor: COLORS.border, borderRadius: 22, paddingHorizontal: 16, paddingVertical: 9, backgroundColor: '#fff', minHeight: 42 },
  fieldChipActive: { borderColor: COLORS.primary, backgroundColor: COLORS.primaryBg },
  fieldChipText: { fontSize: 13, fontWeight: '700', color: COLORS.textMuted },
  fieldChipTextActive: { color: COLORS.primary, fontWeight: '900' },
  syncDot: { width: 8, height: 8, borderRadius: 4 },

  // Sync Warning
  syncWarning: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, backgroundColor: '#FFFBF0', borderRadius: RADIUS.md, padding: SPACING.md, borderWidth: 1, borderColor: '#FEF0D0' },
  syncWarningText: { flex: 1, fontSize: 12, color: '#8B6A00', lineHeight: 18 },

  // Receipt Card Layout (Senior Accessible)
  receiptCard: { backgroundColor: '#fff', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, padding: SPACING.md, marginBottom: SPACING.md, ...SHADOW.card },
  sraSummaryCard: { marginBottom: SPACING.md, padding: 14, borderRadius: RADIUS.lg },
  sraSummaryHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 14 },
  sraSummaryHeading: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10 },
  sraSummaryIcon: { width: 36, height: 36, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.primaryBg },
  sraSummaryTitle: { fontSize: 16, fontWeight: '900', color: COLORS.text, letterSpacing: -0.2 },
  sraSummarySubtitle: { fontSize: 11.5, color: COLORS.textMuted, fontWeight: '600', marginTop: 1 },
  sraAnalyticsButton: { flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: '#F5FAF2', borderWidth: 1, borderColor: '#CFE3C7', paddingHorizontal: 10, paddingVertical: 8, borderRadius: RADIUS.md, minHeight: 38 },
  sraAnalyticsButtonText: { fontSize: 12, fontWeight: '800', color: COLORS.primary },
  sraSummaryContent: { gap: 10 },
  sraPrimaryMetric: { backgroundColor: '#F4F8F1', borderRadius: RADIUS.lg, borderWidth: 1, borderColor: '#DEE9D9', paddingHorizontal: 14, paddingVertical: 13 },
  sraMetricLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sraMetricLabel: { fontSize: 10.5, fontWeight: '800', color: COLORS.textMuted, textTransform: 'uppercase', letterSpacing: 0.35 },
  sraPrimaryMetricValue: { fontSize: 24, fontWeight: '900', color: COLORS.primaryDark, letterSpacing: -0.4, marginTop: 5 },
  sraPrimaryMetricHint: { fontSize: 10.5, color: COLORS.textMuted, marginTop: 2 },
  sraSupportingMetrics: { flexDirection: 'row', gap: 10 },
  sraSupportingMetric: { flex: 1, minWidth: 0, backgroundColor: '#FAFCF8', borderRadius: RADIUS.md, borderWidth: 1, borderColor: '#E7EEE3', paddingHorizontal: 12, paddingVertical: 11 },
  sraSupportingMetricValue: { fontSize: 18, fontWeight: '900', color: COLORS.text, marginTop: 5 },
  sraMetricUnit: { fontSize: 12, fontWeight: '700', color: COLORS.primary },
  sraContextWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, paddingTop: 1 },
  sraContextChip: { flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: '#F8FAF6', borderRadius: RADIUS.full, borderWidth: 1, borderColor: '#E5EDE1', paddingHorizontal: 9, paddingVertical: 6 },
  sraContextText: { fontSize: 11.5, fontWeight: '700', color: COLORS.textSecondary },
  // Search & Filter
  logSearchBox: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 4 },
  logSearchInput: { flex: 1, fontSize: 13.5, color: COLORS.text, padding: 0 },
  filterPill: { backgroundColor: '#fff', borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.full, paddingHorizontal: 13, paddingVertical: 6.5 },
  filterPillActive: { backgroundColor: '#F4FAF0', borderColor: '#D7ECD0' },
  filterPillText: { fontSize: 11.5, fontWeight: '600', color: COLORS.textSecondary },
  filterPillTextActive: { color: COLORS.primary, fontWeight: '800' },

  // Compact Log Row
  compactLogCard: { backgroundColor: '#fff', borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 8, ...SHADOW.card },
  compactLogHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  compactLogDot: { width: 8, height: 8, borderRadius: 4, flexShrink: 0 },
  compactLogTitle: { fontSize: 14, fontWeight: '800', color: COLORS.text, flexShrink: 1, minWidth: 0 },
  compactLogSub: { fontSize: 11.5, color: COLORS.textMuted, marginTop: 2 },
  compactLogCost: { fontSize: 14, fontWeight: '900', color: COLORS.primary },
  compactLogDrawer: { marginTop: 10, gap: 8 },
  compactLogDivider: { height: 1, backgroundColor: COLORS.border, marginVertical: 6 },

  // Show More Button
  showMoreBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: COLORS.primaryBg, borderWidth: 1, borderColor: COLORS.primary + '30', borderRadius: RADIUS.md, paddingVertical: 10, marginTop: 4 },
  showMoreBtnText: { fontSize: 12, fontWeight: '700', color: COLORS.primary },

  receiptHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  receiptTitle: { fontSize: 11, fontWeight: '800', color: COLORS.primary, textTransform: 'uppercase', letterSpacing: 0.5 },
  receiptId: { fontSize: 11, fontFamily: 'monospace', color: COLORS.textMuted, fontWeight: '600' },
  receiptDivider: { height: 1, borderStyle: 'dashed', borderWidth: 1, borderColor: '#DCE8CC', borderRadius: 1, marginVertical: 4 },
  receiptBody: { gap: 8 },
  receiptRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', paddingVertical: 4, gap: 8 },
  receiptLabel: { fontSize: 12.5, color: COLORS.textMuted, fontWeight: '600', width: 125, flexShrink: 0 },
  receiptValue: { fontSize: 12.5, color: COLORS.text, fontWeight: '700', flex: 1, textAlign: 'right' },
  receiptValueBold: { fontSize: 13.5, color: COLORS.text, fontWeight: '800', flex: 1, textAlign: 'right' },
  receiptCostText: { fontSize: 15, color: COLORS.primary, fontWeight: '900', flex: 1, textAlign: 'right' },
  receiptStatusBadge: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3, maxWidth: '100%' },
  receiptStatusText: { fontSize: 11, fontWeight: '700', flexShrink: 1 },
  receiptApproveBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: COLORS.success, borderRadius: RADIUS.md, paddingVertical: 10, marginTop: 6 },
  receiptApproveBtnText: { fontSize: 13, fontWeight: '700', color: '#fff' },

  // Timeline
  timelineCard: { backgroundColor: '#fff', borderRadius: RADIUS.lg, padding: SPACING.lg, ...SHADOW.card },
  timelineRow: { flexDirection: 'row', gap: 12, minHeight: 52 },
  timelineLeft: { width: 24, alignItems: 'center' },
  timelineDot: { width: 24, height: 24, borderRadius: 12, justifyContent: 'center', alignItems: 'center', flexShrink: 0 },
  activePulse: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#fff' },
  timelineLine: { flex: 1, width: 2, marginTop: 2 },
  timelineContent: { flex: 1, paddingBottom: 16, gap: 3 },
  timelineContentActive: { backgroundColor: COLORS.primaryBg, borderRadius: RADIUS.md, padding: SPACING.sm, marginBottom: SPACING.sm },
  timelineLabel: { fontSize: 13, fontWeight: '600', color: COLORS.text },
  timelineMonth: { fontSize: 10, color: COLORS.textMuted },
  activeBadge: { alignSelf: 'flex-start', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, marginTop: 2 },
  activeBadgeText: { fontSize: 9, fontWeight: '800', color: '#fff', letterSpacing: 0.5 },

  // Log Tabs
  logTabsRow: { flexDirection: 'row', gap: 12, marginBottom: 12 },
  logTabBtn: { flex: 1, paddingVertical: 8, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  logTabBtnActive: { borderBottomColor: COLORS.primary },
  logTabText: { fontSize: 13, fontWeight: '600', color: COLORS.textMuted },
  logTabTextActive: { color: COLORS.primary, fontWeight: '700' },

  // Add Log Button
  addLogBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: COLORS.primary, borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 7 },
  addLogBtnText: { fontSize: 12, fontWeight: '700', color: '#fff' },

  // QR & Scanner
  qrBtn: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, backgroundColor: COLORS.primary, borderRadius: RADIUS.lg, padding: SPACING.lg, ...SHADOW.card },
  qrBtnTitle: { fontSize: 14, fontWeight: '800', color: '#fff' },
  qrBtnSub: { fontSize: 11, color: 'rgba(255,255,255,0.75)' },

  // SRA Scanner Card
  scannerCard: { backgroundColor: '#fff', borderRadius: RADIUS.xl, padding: SPACING.xl, alignItems: 'center', gap: SPACING.md, ...SHADOW.card, borderWidth: 2, borderColor: COLORS.primary + '30' },
  scannerIcon: { width: 80, height: 80, borderRadius: 40, backgroundColor: COLORS.primaryBg, justifyContent: 'center', alignItems: 'center' },
  scannerTitle: { fontSize: 18, fontWeight: '800', color: COLORS.text },
  scannerSub: { fontSize: 13, color: COLORS.textMuted, textAlign: 'center', lineHeight: 19 },
  scannerBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: COLORS.primary, borderRadius: RADIUS.md, paddingHorizontal: 20, paddingVertical: 12 },
  scannerBtnText: { fontSize: 14, fontWeight: '700', color: '#fff' },

  // Audit Card
  monthlyAuditHeader: { gap: 4, marginBottom: 8 },
  monthlyAuditEyebrow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  monthlyAuditLabel: { flex: 1, fontSize: 14, fontWeight: '800', color: COLORS.primary, letterSpacing: 0.3, textTransform: 'uppercase' },
  monthlyAuditFarmName: { fontSize: 16, fontWeight: '900', color: COLORS.text },
  monthlyAuditPeriod: { fontSize: 14, color: COLORS.textSecondary },
  monthlyAuditStatusRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 8, rowGap: 4 },
  monthlyAuditArea: { fontSize: 14, color: COLORS.textSecondary },
  monthlyAuditStatusBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 4, borderRadius: RADIUS.full, borderWidth: 1, maxWidth: '100%', flexShrink: 1 },
  monthlyAuditStatusText: { fontSize: 14, fontWeight: '800' },
  monthlyAuditNote: { fontSize: 14, color: COLORS.textSecondary, marginTop: 2 },
  auditCard: { backgroundColor: '#fff', borderRadius: RADIUS.lg, padding: SPACING.lg, gap: SPACING.sm, ...SHADOW.card },
  auditHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  auditTitle: { fontSize: 14, fontWeight: '800', color: COLORS.text, flex: 1 },
  auditRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 8, borderTopWidth: 1, borderTopColor: COLORS.border },
  auditLabel: { fontSize: 13, color: COLORS.textSecondary },
  auditVal: { fontSize: 13, fontWeight: '700', color: COLORS.text },
  pdfBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderWidth: 1.5, borderColor: COLORS.primary, borderRadius: RADIUS.md, paddingVertical: 12, marginTop: 4 },
  pdfBtnText: { fontSize: 14, fontWeight: '700', color: COLORS.primary },

  // Empty
  emptyCard: { alignItems: 'center', gap: 8, paddingVertical: 32, backgroundColor: '#fff', borderRadius: RADIUS.lg, ...SHADOW.card },
  emptyText: { fontSize: 13, color: COLORS.textMuted, textAlign: 'center', paddingHorizontal: SPACING.lg },

  // Bottom Sheet
  overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { position: 'absolute', bottom: 0, left: 0, right: 0, backgroundColor: '#fff', borderTopLeftRadius: RADIUS.xl, borderTopRightRadius: RADIUS.xl, maxHeight: height * 0.88 },
  sheetHandle: { width: 36, height: 4, borderRadius: 2, backgroundColor: COLORS.border, alignSelf: 'center', marginTop: 12, marginBottom: 4 },
  sheetHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  sheetTitle: { fontSize: 17, fontWeight: '800', color: COLORS.text },
  sheetBody: { padding: SPACING.lg, gap: SPACING.sm, paddingBottom: 32 },
  typeToggle: { flexDirection: 'row', backgroundColor: COLORS.background, borderRadius: RADIUS.md, padding: 4, gap: 4 },
  typeBtn: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: RADIUS.sm },
  typeBtnActive: { backgroundColor: '#fff', ...SHADOW.card },
  typeBtnText: { fontSize: 13, color: COLORS.textMuted, fontWeight: '500' },
  typeBtnTextActive: { color: COLORS.primary, fontWeight: '700' },
  formLabel: { fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 4 },
  formInput: { backgroundColor: '#F8FAF5', borderRadius: RADIUS.md, borderWidth: 1.5, borderColor: COLORS.border, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, fontWeight: '600', color: COLORS.text, minHeight: 48 },
  sheetFooter: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: SPACING.md },
  responsiveActionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 8, paddingBottom: 24 },
  cancelBtn: { flexGrow: 1, flexBasis: 110, minHeight: 48, borderWidth: 1.5, borderColor: COLORS.border, borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 13, alignItems: 'center', justifyContent: 'center' },
  cancelBtnText: { fontSize: 14, fontWeight: '600', color: COLORS.text, textAlign: 'center', flexShrink: 1 },
  submitBtn: { flexGrow: 2, flexBasis: 170, minHeight: 48, backgroundColor: COLORS.primary, borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 14, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 6 },
  submitBtnText: { fontSize: 15, fontWeight: '800', color: '#fff', textAlign: 'center', flexShrink: 1, minWidth: 0 },

  // QR Modal
  auditInspectionPage: { flex: 1, backgroundColor: COLORS.background },
  auditInspectionHeader: {
    minHeight: 76,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
    paddingHorizontal: SPACING.lg,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
  },
  auditInspectionContent: {
    flexGrow: 1,
    gap: 12,
    paddingHorizontal: SPACING.lg,
    paddingTop: 14,
    paddingBottom: 32,
  },
  auditInspectionLoadingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    padding: 12,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.primaryBorder,
    backgroundColor: COLORS.primaryBg,
  },
  auditInspectionLoadingText: { flex: 1, fontSize: 11.5, fontWeight: '700', color: COLORS.primary },
  auditInspectionErrorCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 12,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: '#FDE68A',
    backgroundColor: '#FEF3C7',
  },
  auditInspectionErrorText: { flex: 1, fontSize: 11, lineHeight: 16, color: '#92400E' },
  qrOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', alignItems: 'center', padding: SPACING.xl },
  qrModal: { backgroundColor: '#fff', borderRadius: RADIUS.xl, padding: SPACING.xl, alignItems: 'center', gap: SPACING.md, width: '100%' },
  auditQrModalScroll: { width: '100%', maxHeight: '100%', backgroundColor: '#FFFFFF', borderRadius: RADIUS.xl },
  auditQrModalContent: { padding: SPACING.xl, alignItems: 'center', gap: SPACING.md },
  qrModalTitle: { fontSize: 18, fontWeight: '800', color: COLORS.text },
  qrModalSub: { fontSize: 12, color: COLORS.textMuted, textAlign: 'center' },
  qrBox: { alignItems: 'center', gap: 10 },
  auditQrCard: { width: '100%', overflow: 'hidden', borderRadius: 20, borderWidth: 1, borderColor: '#BCD5C0', backgroundColor: '#F8FBF6' },
  auditQrCardHeader: { minHeight: 58, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#173D24' },
  auditQrBrandMark: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: '#9EE493' },
  auditQrBrand: { color: '#FFFFFF', fontSize: 17, fontWeight: '900', letterSpacing: 2.2 },
  auditQrCardType: { color: '#BFE5B9', fontSize: 8, fontWeight: '800', letterSpacing: 1.1, marginTop: 1 },
  auditQrDetails: { paddingHorizontal: 14, paddingTop: 11, gap: 7 },
  auditQrDetailFull: { width: '100%' },
  auditQrDetailRow: { flexDirection: 'row', gap: 10 },
  auditQrDetailHalf: { flex: 1, minWidth: 0 },
  auditQrDetailLabel: { color: '#718076', fontSize: 7.5, fontWeight: '900', letterSpacing: 0.9 },
  auditQrDetailValue: { color: '#173D24', fontSize: 12, fontWeight: '900', marginTop: 1 },
  auditQrDetailValueSmall: { color: '#173D24', fontSize: 10.5, fontWeight: '800', marginTop: 1 },
  auditQrCodeShell: { alignSelf: 'center', marginTop: 10, padding: 4, borderRadius: 14, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#DCE7DA' },
  auditQrVerifiedRow: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 8, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 999, backgroundColor: '#EAF5E7' },
  auditQrVerifiedText: { color: '#2F6B3B', fontSize: 7.5, fontWeight: '900', letterSpacing: 0.6 },
  auditQrReportId: { color: '#425247', fontSize: 8.5, fontWeight: '800', textAlign: 'center', marginTop: 6, marginBottom: 11, paddingHorizontal: 10 },
  qrSimulated: { borderWidth: 2, borderColor: '#000', padding: 8, backgroundColor: '#fff' },
  qrCell: { width: 18, height: 18 },
  qrCode: { fontSize: 16, fontWeight: '800', color: COLORS.primary, letterSpacing: 2 },
  qrNote: { fontSize: 12, color: COLORS.textMuted },
  qrCloseBtn: { backgroundColor: COLORS.primary, borderRadius: RADIUS.md, paddingHorizontal: 32, paddingVertical: 12, width: '100%', alignItems: 'center' },
  qrCloseBtnText: { fontSize: 15, fontWeight: '700', color: '#fff' },

  // Live Camera Scanner Styles
  liveScanContainer: { flex: 1, backgroundColor: '#000' },
  liveScanHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm, backgroundColor: 'rgba(0,0,0,0.85)', zIndex: 10 },
  liveScanBackBtn: { padding: 8, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.15)' },
  liveScanHeaderTitle: { fontSize: 15, fontWeight: '800', color: '#FFF' },
  liveScanHeaderSub: { fontSize: 11, color: 'rgba(255,255,255,0.7)', marginTop: 1 },
  liveScanTorchBtn: { padding: 8, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.15)' },
  liveScanTorchBtnActive: { backgroundColor: 'rgba(255,215,0,0.3)', borderWidth: 1, borderColor: '#FFD700' },
  cameraPermissionCard: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: SPACING.xl, backgroundColor: '#111' },
  cameraPermissionIconCircle: { width: 80, height: 80, borderRadius: 40, backgroundColor: '#E2EED9', justifyContent: 'center', alignItems: 'center', marginBottom: 16 },
  cameraPermissionTitle: { fontSize: 18, fontWeight: '800', color: '#FFF', marginBottom: 8, textAlign: 'center' },
  cameraPermissionText: { fontSize: 13, color: 'rgba(255,255,255,0.7)', textAlign: 'center', lineHeight: 18, marginBottom: 24, maxWidth: 300 },
  grantPermissionBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: COLORS.primary, paddingHorizontal: 24, paddingVertical: 14, borderRadius: RADIUS.lg },
  grantPermissionBtnText: { color: '#FFF', fontSize: 14, fontWeight: '800' },
  cameraWrapper: { flex: 1, justifyContent: 'center', alignItems: 'center', position: 'relative', overflow: 'hidden' },
  scannerReticle: { width: 260, height: 260, position: 'relative', justifyContent: 'center', alignItems: 'center' },
  reticleCorner: { position: 'absolute', width: 36, height: 36, borderColor: '#2D5A1E', borderWidth: 4 },
  reticleTL: { top: 0, left: 0, borderBottomWidth: 0, borderRightWidth: 0, borderTopLeftRadius: 12 },
  reticleTR: { top: 0, right: 0, borderBottomWidth: 0, borderLeftWidth: 0, borderTopRightRadius: 12 },
  reticleBL: { bottom: 0, left: 0, borderTopWidth: 0, borderRightWidth: 0, borderBottomLeftRadius: 12 },
  reticleBR: { bottom: 0, right: 0, borderTopWidth: 0, borderLeftWidth: 0, borderBottomRightRadius: 12 },
  laserLine: { width: '85%', height: 2, backgroundColor: '#2D5A1E', shadowColor: '#2D5A1E', shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.8, shadowRadius: 8, elevation: 4 },
  processingBadge: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: 'rgba(0,0,0,0.85)', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 20, borderWidth: 1, borderColor: COLORS.success },
  processingText: { color: '#FFF', fontSize: 12, fontWeight: '800' },
  viewfinderInstruction: { position: 'absolute', bottom: 32, fontSize: 12, color: '#FFF', fontWeight: '700', backgroundColor: 'rgba(0,0,0,0.6)', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 20 },
  manualScanDrawer: { padding: SPACING.md, backgroundColor: '#181818', borderTopWidth: 1, borderTopColor: '#333' },
  manualScanTitle: { fontSize: 11, fontWeight: '700', color: 'rgba(255,255,255,0.7)', textTransform: 'uppercase', marginBottom: 8, letterSpacing: 0.5 },
  manualScanInputRow: { flexDirection: 'row', gap: 8 },
  manualScanTextInput: { flex: 1, minHeight: 48, backgroundColor: '#262626', borderWidth: 1, borderColor: '#444', borderRadius: RADIUS.md, paddingHorizontal: 12, paddingVertical: 10, color: '#FFF', fontSize: 13, fontFamily: 'monospace', fontWeight: '700' },
  manualScanSubmitBtn: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, backgroundColor: COLORS.primary, paddingHorizontal: 18, paddingVertical: 11, minHeight: 48, borderRadius: RADIUS.md, justifyContent: 'center' },
  manualScanSubmitText: { color: '#FFF', fontSize: 13, fontWeight: '800' },

  // Topbar Ledger Button
  topbarLedgerBtn: {
    position: 'relative',
    minWidth: 54,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'flex-start',
    paddingLeft: 6,
    paddingRight: 30,
  },
  topbarLedgerBadgeStack: {
    position: 'absolute',
    top: 1,
    right: 0,
    gap: 2,
    alignItems: 'flex-end',
  },
  topbarLedgerCountBadge: {
    minWidth: 20,
    minHeight: 20,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  topbarSubmittedBadge: { backgroundColor: COLORS.primary },
  topbarDraftBadge: { backgroundColor: '#C97A00' },
  topbarLedgerBadgeText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '800',
    color: '#fff',
    flexShrink: 0,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },

  // Dedicated Full History Modal
  historyModalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  historyModalContainer: { backgroundColor: '#fff', borderTopLeftRadius: RADIUS.xl, borderTopRightRadius: RADIUS.xl, maxHeight: '92%', height: '92%' },
  historyModalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  historyModalTitle: { fontSize: 16, fontWeight: '800', color: COLORS.text },
  historyModalSub: { fontSize: 11, color: COLORS.textMuted, marginTop: 1 },
  historyModalCloseBtn: { padding: 4 },
  historyStatBar: { flexDirection: 'row', backgroundColor: '#F8FAF5', paddingHorizontal: SPACING.lg, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: COLORS.border, gap: 16 },
  historyStatItem: { flex: 1 },
  historyStatLbl: { fontSize: 10, color: COLORS.textMuted, fontWeight: '600', textTransform: 'uppercase' },
  historyStatVal: { fontSize: 13, fontWeight: '800', color: COLORS.primary, marginTop: 1 },
});
