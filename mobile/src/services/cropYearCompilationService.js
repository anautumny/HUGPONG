import { authenticatedRequest } from './authService';
import { exportPdfFile } from './pdfFileService';

const query = ({ cropYearCycle, blockFarmId = '', cursor, startMonth, endMonth, coverageMode, costBreakdown, contentHash }) =>
  new URLSearchParams(Object.entries({ cropYearCycle, blockFarmId, cursor, startMonth, endMonth, coverageMode, costBreakdown, contentHash })
    .filter(([, value]) => value != null)).toString();
export const cropYearBreakdownPath = (report, scope) => report.id
  ? `/api/crop-year-compilations/${encodeURIComponent(report.id)}/cost-breakdown`
  : `/api/crop-year-compilations/preview?${query({ ...scope, costBreakdown: '1', contentHash: report.contentHash })}`;
export const fetchCropYearOptions = () => authenticatedRequest('/api/crop-year-compilations/options');
export const previewCropYear = scope => authenticatedRequest(`/api/crop-year-compilations/preview?${query(scope)}`);
export const fetchCropYearCompilations = scope => authenticatedRequest(`/api/crop-year-compilations?${query(scope)}`);
export const compileCropYear = scope => authenticatedRequest('/api/crop-year-compilations', { method: 'POST', body: scope });
export async function exportCropYearCompilation(id) {
  const response = await authenticatedRequest(`/api/crop-year-compilations/${encodeURIComponent(id)}/print`);
  return exportPdfFile(response.data.html, `${id.replace(/[^A-Za-z0-9_-]/g, '')}.pdf`);
}
