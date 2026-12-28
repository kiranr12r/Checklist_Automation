import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { APP_URL } from './checklist';
import { renderHtmlReport, renderReport, type ChecklistComparison } from './question-compare';

export const REPORT_DIR = path.join(__dirname, '../../reports');

/** The SharePoint site segment is the audit firm number, e.g. .../sites/AF1100115/... */
export const AUDIT_FIRM = (APP_URL.match(/\/sites\/([^/]+)/)?.[1] ?? 'report').replace(
  /[^A-Za-z0-9_-]/g,
  '',
);

/** Resume and SECTION-filtered runs read this back, so it must not vary per run. */
export const JSON_PATH = path.join(REPORT_DIR, `${AUDIT_FIRM}-question-comparison.json`);

const pad = (value: number) => String(value).padStart(2, '0');

/**
 * Fixed for the whole run: saveReports is called after every checklist, and a
 * fresh stamp each time would leave one file per checklist instead of one per run.
 */
export const RUN_STAMP = (() => {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
})();

export function saveJson(results: ChecklistComparison[]) {
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(JSON_PATH, JSON.stringify(results, null, 2), 'utf8');
}

/**
 * Writes the run's own dated report plus a `-latest` copy, so the client always
 * has one predictable filename to open while older runs are kept.
 */
export function renderReportFiles(results: ChecklistComparison[], stamp = RUN_STAMP) {
  mkdirSync(REPORT_DIR, { recursive: true });

  const html = renderHtmlReport(results);
  const markdown = renderReport(results);
  const dated = path.join(REPORT_DIR, `${AUDIT_FIRM}-${stamp}.html`);
  const latest = path.join(REPORT_DIR, `${AUDIT_FIRM}-latest.html`);

  writeFileSync(dated, html, 'utf8');
  writeFileSync(path.join(REPORT_DIR, `${AUDIT_FIRM}-${stamp}.md`), markdown, 'utf8');
  writeFileSync(latest, html, 'utf8');
  writeFileSync(path.join(REPORT_DIR, `${AUDIT_FIRM}-latest.md`), markdown, 'utf8');

  return { dated, latest };
}
