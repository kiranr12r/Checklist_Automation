import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import {
  backToChecklistList,
  clickChecklist,
  isUnderMaintenance,
  openApexChecklist,
  openApexChecklistWithSections,
  selectSection,
  waitForSectionGrid,
} from './helpers/checklist';
import {
  captureQuestionApi,
  compare,
  extractApiChecklistName,
  extractApiQuestions,
  readPageChecklistName,
  readPageQuestions,
  type ChecklistComparison,
} from './helpers/question-compare';
import { JSON_PATH, REPORT_DIR, renderReportFiles, saveJson } from './helpers/report-files';

// $env:SECTION="Audit Strategy"; npm run compare  -> limit the run to one section
const sectionFilter = process.env.SECTION?.toLowerCase();

// $env:RESUME="1"; npm run compare  -> keep checklists that already passed and only redo the rest
const resume = process.env.RESUME === '1';
const dryRun = process.env.DRY_RUN === '1';

const key = (section: string, checklist: string) => `${section}>>${checklist}`;

/**
 * Written after every checklist: a run that dies halfway (the app shows a
 * "Site Under Maintenance" page during deployments) still leaves a usable report.
 */
function saveReports(results: ChecklistComparison[]) {
  // A SECTION-filtered run must not throw away the checklists it did not visit.
  const merged = sectionFilter ? mergeWithSaved(results) : results;

  saveJson(merged);
  return renderReportFiles(merged);
}

function mergeWithSaved(results: ChecklistComparison[]) {
  const fresh = new Map(results.map((r) => [key(r.section, r.checklist), r]));
  const merged = savedResults().map((old) => fresh.get(key(old.section, old.checklist)) ?? old);
  const known = new Set(merged.map((r) => key(r.section, r.checklist)));

  return [...merged, ...results.filter((r) => !known.has(key(r.section, r.checklist)))];
}

function savedResults(): ChecklistComparison[] {
  if (!existsSync(JSON_PATH)) return [];
  try {
    const saved = JSON.parse(readFileSync(JSON_PATH, 'utf8'));
    return Array.isArray(saved) ? (saved as ChecklistComparison[]) : [];
  } catch {
    return [];
  }
}

const previousResults = () => (resume ? savedResults() : []);

function writeProgress(info: {
  done: number;
  total: number;
  section: string;
  checklist: string;
  status: string;
}) {
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(
    path.join(REPORT_DIR, 'progress.json'),
    JSON.stringify({ ...info, at: new Date().toISOString(), dryRun }, null, 2),
    'utf8',
  );
}

function shotName(section: string, checklist: string) {
  const slug = `${section}-${checklist}`
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return `shots/${slug}.png`;
}

function incompleteResult(
  section: string,
  checklist: string,
  error: string,
  screenshotRel?: string,
): ChecklistComparison {
  return {
    section,
    checklist,
    apiChecklistName: '',
    pageChecklistName: '',
    checklistNameMatch: false,
    apiUrl: null,
    apiCount: 0,
    pageCount: 0,
    rows: [],
    matched: [],
    missingOnPage: [],
    extraOnPage: [],
    idMismatches: [],
    textMismatches: [],
    orderMismatches: [],
    status: 'INCOMPLETE',
    error,
    screenshotRel,
  };
}

async function openChecklist(page: Page, name: string, sectionNames: string[]) {
  await clickChecklist(page, name, sectionNames);

  // The questionnaire replaces the grid; its row headers carry the question ids.
  // Some of the larger checklists take well past a minute to paint their rows.
  await page.locator('tr:has(th[scope="row"]):has(td p)').first().waitFor({ timeout: 120_000 });
}

test('compare QuestionsByChecklistId API with questions rendered on the page', async ({ page }) => {
  // The SharePoint shell alone can take well over the default 30s to render.
  test.setTimeout(10 * 60_000);

  const results: ChecklistComparison[] = [];
  let rawSampleTaken = false;

  const alreadyPassed = new Map(
    previousResults()
      .filter((r) => r.status === 'PASS')
      .map((r) => [key(r.section, r.checklist), r]),
  );
  if (alreadyPassed.size) {
    console.log(`Resuming — keeping ${alreadyPassed.size} checklist(s) that already passed`);
  }

  const allSections = await openApexChecklistWithSections(page);
  const sections = allSections.filter(
    (section) =>
      section.checklists.length > 0 &&
      (!sectionFilter || section.sectionName.toLowerCase().includes(sectionFilter)),
  );
  console.log(
    `Found ${allSections.reduce((n, s) => n + s.checklists.length, 0)} checklist(s) from API + page grids`,
  );

  const totalChecklists = sections.reduce((sum, s) => sum + s.checklists.length, 0);
  test.setTimeout(Math.max(totalChecklists, 1) * 180_000 + 180_000);
  console.log(
    `Comparing ${totalChecklists} checklist(s) across ${sections.length} section(s)` +
      (sectionFilter ? ` — SECTION filter is "${process.env.SECTION}"` : ' — all sections') +
      (dryRun ? ' — DRY RUN (one checklist)' : ''),
  );

  let maintenance = false;
  let ranOne = false;
  writeProgress({ done: 0, total: Math.max(dryRun ? 1 : totalChecklists, 1), section: '', checklist: '', status: 'starting' });

  outer: for (const section of sections) {
    if (maintenance) break;
    const names = section.checklists.map((c) => c.checklistName);

    for (const checklist of section.checklists) {
      const done = alreadyPassed.get(key(section.sectionName, checklist.checklistName));
      if (done) {
        results.push(done);
        continue;
      }

      let compared = false;
      for (let attempt = 1; attempt <= 2 && !compared && !maintenance; attempt++) {
        try {
          if (attempt > 1) {
            console.log(
              `[${section.sectionName}] ${checklist.checklistName}: retry after timeout`,
            );
            await backToChecklistList(page).catch(() => {});
            await openApexChecklist(page);
          }

          await selectSection(page, section.sectionName);
          await waitForSectionGrid(page, names);

          const api = await captureQuestionApi(page, () =>
            openChecklist(page, checklist.checklistName, names),
          );
          const apiQuestions = api ? extractApiQuestions(api.payload) : [];
          const apiName = api ? extractApiChecklistName(api.payload) : '';
          const pageQuestions = await readPageQuestions(page);
          const pageName = await readPageChecklistName(page);

          const result = compare(
            section.sectionName,
            checklist.checklistName,
            api?.url ?? null,
            apiQuestions,
            pageQuestions,
            { api: apiName, page: pageName },
            rawSampleTaken ? undefined : api?.payload,
          );
          if (api) rawSampleTaken = true;
          if (!api) {
            result.error = 'No QuestionsByChecklistId response captured';
            result.status = 'INCOMPLETE';
          }

          if (result.status !== 'PASS') {
            const rel = shotName(section.sectionName, checklist.checklistName);
            mkdirSync(path.join(REPORT_DIR, 'shots'), { recursive: true });
            await page.screenshot({ path: path.join(REPORT_DIR, rel), fullPage: true }).catch(() => {});
            if (existsSync(path.join(REPORT_DIR, rel))) result.screenshotRel = rel;
          }

          results.push(result);
          compared = true;
          ranOne = true;
          console.log(
            `[${section.sectionName}] ${checklist.checklistName}: api=${result.apiCount} page=${result.pageCount} -> ${result.status}`,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
          maintenance = await isUnderMaintenance(page);
          if (maintenance || attempt === 2) {
            console.log(
              `[${section.sectionName}] ${checklist.checklistName}: ERROR ${maintenance ? 'site is under maintenance' : message}`,
            );
            const rel = shotName(section.sectionName, checklist.checklistName);
            mkdirSync(path.join(REPORT_DIR, 'shots'), { recursive: true });
            await page.screenshot({ path: path.join(REPORT_DIR, rel), fullPage: true }).catch(() => {});
            ranOne = true;
            results.push(
              incompleteResult(
                section.sectionName,
                checklist.checklistName,
                maintenance ? 'Site Under Maintenance — the app was not available' : message,
                existsSync(path.join(REPORT_DIR, rel)) ? rel : undefined,
              ),
            );
          } else {
            console.log(
              `[${section.sectionName}] ${checklist.checklistName}: ${message} — will retry once`,
            );
          }
        }
      }

      const last = results[results.length - 1];
      writeProgress({
        done: results.length,
        total: dryRun ? 1 : totalChecklists,
        section: last.section,
        checklist: last.checklist,
        status: last.status,
      });
      saveReports(results);

      if (maintenance) {
        console.log('Stopping early: the app is showing the "Site Under Maintenance" page.');
        break;
      }

      // A checklist that fails to open leaves the app wedged, which makes every
      // later checklist fail too — reload the engagement instead of carrying on.
      const lastStatus = results[results.length - 1].status;
      await backToChecklistList(page).catch(() => {});
      if (lastStatus !== 'PASS') await openApexChecklist(page).catch(() => {});
      if (dryRun && ranOne) break outer;
    }
  }

  const { dated, latest } = saveReports(results);
  console.log(`Report: ${dated}`);
  console.log(`Latest: ${latest}`);

  expect(maintenance, 'The app went into maintenance mode — re-run later with RESUME=1').toBe(false);

  const incomplete = results.filter((r) => r.status === 'INCOMPLETE');
  if (incomplete.length) {
    console.log(
      `${incomplete.length} checklist(s) could not be checked — Continue with RESUME=1 to retry them.`,
    );
  }

  const failed = results.filter((r) => r.status === 'FAIL');
  expect(
    failed.map(
      (f) =>
        `${f.section} > ${f.checklist}: ${f.error ?? ''} nameMatch=${f.checklistNameMatch} missing=${f.missingOnPage.length} extra=${f.extraOnPage.length} idMismatch=${f.idMismatches.length} textMismatch=${f.textMismatches.length} order=${f.orderMismatches.length}`,
    ),
    'See reports/question-comparison.md',
  ).toEqual([]);
});
