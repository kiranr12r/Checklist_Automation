import { expect, type Page } from '@playwright/test';

export const APP_URL =
  process.env.ADAT_APP_URL?.trim() ||
  'https://adatglobalqa.sharepoint.com/sites/AF1100115/SitePages/MyEngagements.aspx';

export const ENGAGEMENT_CODE =
  process.env.ADAT_ENGAGEMENT?.trim() || 'APEX12-FSA-31-01-2027';

export const CHECKLIST_SECTIONS = [
  'Client Acceptance or continuance',
  'Understanding the Entity, its business and the environment',
  'Service Organization',
  'Internal Audit Process',
  'Assessing Risk of Fraud',
  'Audit Strategy',
  'Audit Planning Memorandum',
  'Inventories',
  'Contingent Liabilities/Assets including litigations',
  'Segment Reporting',
  'Subsequent events',
  'Compliance with Disclosure Requirements in Ind AS',
  'Compliance with Standards on Auditing',
];

/** One payload lists every section and its checklists for the engagement. */
export const ENGAGEMENT_API_PATTERN = /ChecklistbyEngcode/i;

export type EngagementSection = {
  sectionName: string;
  checklists: Array<{ checklistId: string; checklistName: string }>;
};

/** Only the list view renders the "simple table" grid; the questionnaire uses its own table. */
function checklistGrid(page: Page) {
  return page.getByRole('table', { name: 'simple table' });
}

function sectionCombobox(page: Page) {
  return page.getByRole('combobox').first();
}

function checklistCount(sections: EngagementSection[]) {
  return sections.reduce((sum, s) => sum + s.checklists.length, 0);
}

function parseEngagementSections(detail: unknown[]): EngagementSection[] {
  return detail.map((section: any) => ({
    sectionName: String(section?.sectionName ?? '').trim(),
    checklists: (section?.checklists ?? [])
      .map((checklist: any) => ({
        checklistId: String(checklist?.checklistId ?? ''),
        checklistName: String(checklist?.checklistName ?? '').replace(/\s+/g, ' ').trim(),
      }))
      .filter((c: { checklistName: string }) => c.checklistName),
  }));
}

export async function openApexChecklistWithSections(page: Page): Promise<EngagementSection[]> {
  let sections: EngagementSection[] = [];
  let best = 0;

  page.on('response', async (response) => {
    if (!ENGAGEMENT_API_PATTERN.test(response.url())) return;
    const body = await response.json().catch(() => null);
    const detail = body?.result?.sectionDetail;
    if (!Array.isArray(detail)) return;

    const next = parseEngagementSections(detail);
    const count = checklistCount(next);
    // Later ChecklistbyEngcode calls can be a subset; keep the fullest list.
    if (count >= best) {
      best = count;
      sections = next;
    }
  });

  await openApexChecklist(page);
  await expect
    .poll(() => sections.length, { timeout: 60_000, message: 'ChecklistbyEngcode never returned' })
    .toBeGreaterThan(0);

  return mergeSectionsWithPage(page, sections);
}

async function sectionDropdownNames(page: Page): Promise<string[]> {
  const combobox = sectionCombobox(page);
  await combobox.click();
  const options = page.getByRole('option');
  await options.first().waitFor({ timeout: 15_000 });
  const names = (await options.allInnerTexts())
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  await page.keyboard.press('Escape');
  return names;
}

async function goToFirstGridPage(page: Page) {
  const prev = page.getByRole('button', { name: 'Go to previous page' });
  for (let i = 0; i < 25; i++) {
    if (!(await prev.isEnabled().catch(() => false))) break;
    await prev.click();
    await waitForChecklistTable(page);
  }
}

/** Every checklist name in the current section grid, including later pages. */
export async function allChecklistNamesOnGrid(page: Page): Promise<string[]> {
  const table = page.getByRole('table', { name: 'simple table' });
  const next = page.getByRole('button', { name: 'Go to next page' });
  await goToFirstGridPage(page);

  const names: string[] = [];
  const seenPages = new Set<string>();

  for (let gridPage = 0; gridPage < 25; gridPage++) {
    const texts = (await table.locator('tbody tr td:first-child').allInnerTexts().catch(() => []))
      .map((t) => t.replace(/\s+/g, ' ').trim())
      .filter((t) => t && !/^(no data\.?)$/i.test(t));
    const fingerprint = texts.join('|');
    if (seenPages.has(fingerprint)) break;
    seenPages.add(fingerprint);
    for (const text of texts) {
      if (!names.includes(text)) names.push(text);
    }
    if (!(await next.isEnabled().catch(() => false))) break;
    await next.click();
    await waitForChecklistTable(page);
  }

  await goToFirstGridPage(page);
  return names;
}

function mergeChecklist(
  into: Array<{ checklistId: string; checklistName: string }>,
  name: string,
  id = '',
) {
  if (!name) return;
  if (into.some((c) => c.checklistName === name)) return;
  into.push({ checklistId: id, checklistName: name });
}

/**
 * API list plus what the section dropdown and grids actually show, so a
 * shorter later API payload cannot drop checklists that are on the page.
 */
async function mergeSectionsWithPage(
  page: Page,
  fromApi: EngagementSection[],
): Promise<EngagementSection[]> {
  const byName = new Map<string, EngagementSection>();
  for (const section of fromApi) {
    if (!section.sectionName) continue;
    const copy: EngagementSection = {
      sectionName: section.sectionName,
      checklists: [...section.checklists],
    };
    byName.set(section.sectionName, copy);
  }

  const dropdown = await sectionDropdownNames(page);
  for (const sectionName of dropdown) {
    await selectSection(page, sectionName);
    const gridNames = await allChecklistNamesOnGrid(page);
    const existing = byName.get(sectionName) ?? { sectionName, checklists: [] };
    for (const name of gridNames) mergeChecklist(existing.checklists, name);
    byName.set(sectionName, existing);
  }

  return [...byName.values()].filter((s) => s.checklists.length > 0);
}

/** Guards against reading the previous section's rows after switching sections. */
export async function waitForSectionGrid(page: Page, expected: string[], timeout = 60_000) {
  const firstColumn = page
    .getByRole('table', { name: 'simple table' })
    .locator('tbody tr td:first-child');
  const wanted = new Set(expected.map((name) => name.replace(/\s+/g, ' ').trim()));

  await expect
    .poll(
      async () => {
        const texts = (await firstColumn.allInnerTexts().catch(() => []))
          .map((t) => t.replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        return texts.length > 0 && texts.every((t) => wanted.has(t));
      },
      { timeout, message: `Grid never showed this section's checklists` },
    )
    .toBe(true);
}

/** The app serves a "Site Under Maintenance" page during deployments. */
export async function isUnderMaintenance(page: Page) {
  return page
    .getByText(/site under maintenance/i)
    .first()
    .isVisible()
    .catch(() => false);
}

export async function openApexChecklist(page: Page) {
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  await page.getByText('My Engagements').first().waitFor({ timeout: 60_000 });
  await page.getByText(ENGAGEMENT_CODE, { exact: true }).click();
  await page.getByRole('tab', { name: 'Checklist' }).click({ timeout: 90_000 });
  await sectionCombobox(page).waitFor({ timeout: 60_000 });
}

export async function selectSection(page: Page, sectionName: string) {
  const combobox = sectionCombobox(page);

  // On the questionnaire the first combobox is a disabled "Response" select,
  // so clicking it would hang until the test times out.
  await expect
    .poll(async () => (await combobox.getAttribute('aria-disabled').catch(() => null)) !== 'true', {
      timeout: 30_000,
      message: 'Section dropdown stayed disabled — still on the questionnaire?',
    })
    .toBe(true);

  await combobox.click();
  const option = page.getByRole('option', { name: sectionName });
  await expect(option, `Section not in dropdown: ${sectionName}`).toBeVisible({
    timeout: 15_000,
  });

  // The grid keeps showing the previous section's rows until this call lands.
  const listLoaded = page
    .waitForResponse(
      (response) =>
        /checklist/i.test(response.url()) &&
        !/questions?bychecklistid/i.test(response.url()) &&
        response.request().method() !== 'OPTIONS',
      { timeout: 25_000 },
    )
    .catch(() => null);

  await option.click();
  await expect(sectionCombobox(page)).toContainText(sectionName, {
    timeout: 30_000,
  });
  await listLoaded;
  await waitForChecklistTable(page);
}

/** The grid renders a "No Data" placeholder row while the section loads. */
export async function waitForChecklistTable(page: Page, timeout = 60_000) {
  const firstCell = page
    .getByRole('table', { name: 'simple table' })
    .locator('tbody tr td:first-child')
    .first();

  await expect
    .poll(async () => (await firstCell.innerText().catch(() => '')).trim(), {
      timeout,
      message: 'Checklist table did not load',
    })
    .not.toMatch(/^(no data\.*|)$/i);
}

const normalizeName = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();

/** Checklist names are rendered as clickable spans; the surrounding td is inert. */
export function checklistLink(page: Page, name: string) {
  return page.getByRole('table', { name: 'simple table' }).getByText(name, { exact: true }).first();
}

/**
 * Walks the grid pages looking for the checklist row, then clicks the element
 * that actually carries the name. Reports the rows it saw instead of timing out
 * on an element that is not on screen.
 */
export async function clickChecklist(page: Page, name: string, sectionNames: string[]) {
  const table = page.getByRole('table', { name: 'simple table' });
  const next = page.getByRole('button', { name: 'Go to next page' });
  const wanted = normalizeName(name);
  const seen: string[] = [];

  for (let gridPage = 0; gridPage < 25; gridPage++) {
    const cells = table.locator('tbody tr td:first-child');
    const texts = (await cells.allInnerTexts().catch(() => [])).map(normalizeName);
    const index = texts.findIndex((text) => text === wanted);

    if (index >= 0) {
      const cell = cells.nth(index);
      const inner = cell.locator('span, p, a');
      let target = cell;

      for (let i = 0; i < (await inner.count()); i++) {
        if (normalizeName(await inner.nth(i).innerText()) === wanted) {
          target = inner.nth(i);
          break;
        }
      }

      await target.scrollIntoViewIfNeeded();
      await target.click({ timeout: 20_000 });
      return;
    }

    seen.push(...texts.filter(Boolean));
    if (!(await next.isEnabled().catch(() => false))) break;
    await next.click();
    await waitForSectionGrid(page, sectionNames);
  }

  throw new Error(
    `Checklist row not found in grid: "${name}". Rows seen: ${seen.join(' | ') || '(none)'}`,
  );
}

export async function checklistNamesOnPage(page: Page) {
  const table = page.getByRole('table', { name: 'simple table' });
  const cells = table.locator('tbody tr td:first-child');
  const count = await cells.count();
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const text = (await cells.nth(i).innerText()).trim();
    if (text) names.push(text);
  }
  return names;
}

export async function fillQuestionnaireAndSave(page: Page) {
  const yesRadio = page.getByRole('radio', { name: 'Yes' });
  if (!(await yesRadio.isVisible({ timeout: 15_000 }).catch(() => false))) {
    return false;
  }

  await yesRadio.check();

  const questionRows = page.locator('tbody tr').filter({ has: page.getByPlaceholder('Type Here') });
  const questionCount = await questionRows.count();

  for (let i = 0; i < questionCount; i++) {
    const row = questionRows.nth(i);
    await row.scrollIntoViewIfNeeded();
    await row.getByRole('combobox').click();
    await page.getByRole('option', { name: 'Yes', exact: true }).click();
    await row.getByPlaceholder('Type Here').fill('no remarks');
  }

  const summaryRemarks = page.getByPlaceholder('Remarks');
  if (await summaryRemarks.isVisible().catch(() => false)) {
    if (await summaryRemarks.isDisabled()) {
      await page.getByRole('radio', { name: 'No' }).check();
    }
    if (await summaryRemarks.isEnabled()) {
      await summaryRemarks.fill('no remarks');
    }
  }

  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Entered responses & remarks are saved')).toBeVisible({
    timeout: 30_000,
  });
  return true;
}

export async function backToChecklistList(page: Page) {
  const crumb = page
    .locator('nav[aria-label="breadcrumb"]')
    .getByText('Checklist', { exact: true });
  const grid = checklistGrid(page);

  // The breadcrumb is not always wired up, so fall back to the questionnaire's
  // own exits before reopening the tab from scratch.
  const exits = [
    crumb,
    page.getByRole('button', { name: 'Cancel', exact: true }),
    page.locator('nav[aria-label="breadcrumb"]').locator('xpath=../..').getByRole('button').first(),
    page.getByRole('tab', { name: 'Checklist' }),
  ];

  for (const exit of exits) {
    if (await grid.isVisible().catch(() => false)) break;
    if (!(await exit.isVisible().catch(() => false))) continue;

    await exit.click({ timeout: 20_000 }).catch(() => {});
    await grid.waitFor({ timeout: 20_000 }).catch(() => {});
  }

  if (!(await grid.isVisible().catch(() => false))) {
    // Last resort: reload the engagement and reopen the Checklist tab.
    await openApexChecklist(page);
  }

  await grid.waitFor({ timeout: 60_000 });
  await sectionCombobox(page).waitFor({ timeout: 60_000 });
}
