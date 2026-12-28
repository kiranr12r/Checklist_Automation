import { test } from '@playwright/test';
import { readFileSync } from 'fs';
import { type ChecklistComparison } from './helpers/question-compare';
import { JSON_PATH, renderReportFiles } from './helpers/report-files';

function sectionsForHtml(results: ChecklistComparison[]): ChecklistComparison[] {
  const raw = process.env.ADAT_REPORT_SECTIONS?.trim();
  if (raw) {
    let names: string[] = [];
    try {
      const parsed = JSON.parse(raw);
      names = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      names = raw.split('|').map((s) => s.trim()).filter(Boolean);
    }
    if (names.length) {
      const want = new Set(names);
      results = results.filter((r) => want.has(r.section));
    }
  }
  const one = process.env.ADAT_REPORT_CHECKLIST?.trim();
  if (one) results = results.filter((r) => r.checklist === one);
  return results;
}

/** Rebuilds the .md and .html from the saved .json, so no browser run is needed. */
test('rebuild comparison report from saved results', async () => {
  const all = JSON.parse(readFileSync(JSON_PATH, 'utf8')) as ChecklistComparison[];
  const results = sectionsForHtml(all);
  const { dated, latest } = renderReportFiles(results);

  console.log(`Rebuilt ${results.length} checklist(s) -> ${dated}`);
  console.log(`Latest: ${latest}`);
});
