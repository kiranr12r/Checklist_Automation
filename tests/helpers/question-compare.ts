import type { Page, Response } from '@playwright/test';

export const QUESTION_API_PATTERN = /questions?[_-]?by[_-]?checklist[_-]?id/i;

export type ApiQuestion = {
  id: string;
  text: string;
  order: number;
  /** Other wordings for the same id (for example isAlternate: true). */
  texts?: string[];
};

export type PageQuestion = {
  id: string;
  text: string;
  order: number;
  serial: string;
};

export type Verdict = 'MATCH' | 'TEXT DIFF' | 'ID DIFF' | 'MISSING ON PAGE' | 'ONLY ON PAGE';

/** One question as it appears on both sides, so the report can be read in two columns. */
export type ComparisonRow = {
  apiOrder: number | null;
  apiId: string;
  apiText: string;
  pageOrder: number | null;
  pageId: string;
  pageText: string;
  verdict: Verdict;
};

export type ChecklistComparison = {
  section: string;
  checklist: string;
  apiChecklistName: string;
  pageChecklistName: string;
  checklistNameMatch: boolean;
  apiUrl: string | null;
  apiCount: number;
  pageCount: number;
  rows: ComparisonRow[];
  matched: Array<{ id: string; text: string; apiOrder: number; pageOrder: number }>;
  missingOnPage: ApiQuestion[];
  extraOnPage: PageQuestion[];
  idMismatches: Array<{ apiId: string; pageId: string; text: string }>;
  textMismatches: Array<{ id: string; apiText: string; pageText: string }>;
  orderMismatches: Array<{ id: string; apiOrder: number; pageOrder: number }>;
  status: 'PASS' | 'FAIL' | 'INCOMPLETE';
  error?: string;
  rawApiSample?: unknown;
  /** Path under reports/, e.g. shots/....png — shown in the HTML when the checklist failed. */
  screenshotRel?: string;
};

const ID_KEYS = /^(question(_)?id|questionid|qid|id)$/i;
const TEXT_KEYS = /^(question(_)?(text|name|description|title)?|questiondesc|description|title|name)$/i;

export const normalizeName = (value: string) =>
  value.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

export function normalizeText(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/^\s*(\d+(\.\d+)*|[a-z]|[ivxlc]+)\s*[.)\]]\s*/i, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s.:;,]+$/, '')
    .trim()
    .toLowerCase();
}

function questionsFromRows(rows: Record<string, unknown>[], idKey: string, textKey: string): ApiQuestion[] {
  const byId = new Map<string, ApiQuestion>();
  let order = 0;
  for (const row of rows) {
    const id = String(row[idKey] ?? '').trim();
    const text = String(row[textKey] ?? '').trim();
    if (!id && !text) continue;
    const existing = byId.get(id);
    if (!existing) {
      order += 1;
      byId.set(id, { id, text, order, texts: text ? [text] : [] });
    } else if (text && !(existing.texts ?? []).includes(text)) {
      existing.texts = [...(existing.texts ?? [existing.text]), text];
    }
  }
  return [...byId.values()];
}

/**
 * Prefer result.questionDto (what the questionnaire uses). Fall back to the
 * deepest id+text array. Same questionId can appear twice (standard vs alternate
 * when Applicability is No) — keep every wording so the page can match either.
 */
export function extractApiQuestions(payload: unknown): ApiQuestion[] {
  const dto = (payload as { result?: { questionDto?: unknown } } | null)?.result?.questionDto;
  if (Array.isArray(dto) && dto.length && typeof dto[0] === 'object' && dto[0]) {
    const row = dto[0] as Record<string, unknown>;
    if ('questionId' in row && 'questionName' in row) {
      return questionsFromRows(dto as Record<string, unknown>[], 'questionId', 'questionName');
    }
  }

  let best: ApiQuestion[] = [];

  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      const rows = node.filter((item): item is Record<string, unknown> =>
        !!item && typeof item === 'object' && !Array.isArray(item),
      );

      if (rows.length) {
        const keys = Object.keys(rows[0]);
        const idKey =
          keys.find((k) => /question/i.test(k) && /id$/i.test(k)) ?? keys.find((k) => ID_KEYS.test(k));
        const textKey =
          keys.find((k) => /question/i.test(k) && !/id$/i.test(k) && typeof rows[0][k] === 'string') ??
          keys.find((k) => TEXT_KEYS.test(k) && typeof rows[0][k] === 'string');

        if (idKey && textKey) {
          const candidate = questionsFromRows(rows, idKey, textKey);
          if (candidate.length > best.length) best = candidate;
        }
      }

      node.forEach(visit);
      return;
    }

    if (node && typeof node === 'object') {
      Object.values(node as Record<string, unknown>).forEach(visit);
    }
  };

  visit(payload);
  return best;
}

/** The payload carries the checklist title alongside the questions. */
export function extractApiChecklistName(payload: unknown): string {
  let found = '';

  const visit = (node: unknown) => {
    if (found) return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;

    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (/checklist(_)?name/i.test(key) && typeof value === 'string' && value.trim()) {
        found = value.trim();
        return;
      }
    }
    Object.values(node as Record<string, unknown>).forEach(visit);
  };

  visit(payload);
  return found;
}

/**
 * The questionnaire title is a `p.text1` above the grid — the breadcrumb stops
 * at "Checklist" and the h2 is the engagement code, so neither can be used.
 */
export async function readPageChecklistName(page: Page): Promise<string> {
  const title = page.locator('p.text1').first();
  await title.waitFor({ timeout: 15_000 }).catch(() => {});

  return (await title.innerText().catch(() => ''))
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Starts listening before `action` runs so the QuestionByChecklistId call that
 * fires on opening a checklist is not missed.
 */
export async function captureQuestionApi(
  page: Page,
  action: () => Promise<void>,
  timeout = 60_000,
): Promise<{ url: string; payload: unknown } | null> {
  const hits: Array<Promise<{ url: string; payload: unknown } | null>> = [];

  const onResponse = (response: Response) => {
    if (!QUESTION_API_PATTERN.test(response.url())) return;
    hits.push(
      response
        .json()
        .then((payload) => ({ url: response.url(), payload }))
        .catch(() => null),
    );
  };

  const settled = async () =>
    (await Promise.all(hits)).filter(Boolean) as Array<{ url: string; payload: unknown }>;

  page.on('response', onResponse);
  try {
    await action();
    // Applicability "No" often fires a second QuestionsByChecklistId with alternate wording.
    // The first payload is the standard list and must not be compared to the on-screen text.
    await page.waitForTimeout(2_000);
    const deadline = Date.now() + timeout;
    let last: { url: string; payload: unknown } | null = null;
    while (Date.now() < deadline) {
      const results = (await settled()).filter((r) => extractApiQuestions(r.payload).length > 0);
      if (results.length) last = results[results.length - 1];
      if (last) break;
      await page.waitForTimeout(500);
    }
    const named = await readPageChecklistName(page).catch(() => '');
    const results = (await settled()).filter((r) => extractApiQuestions(r.payload).length > 0);
    if (named) {
      const match = [...results]
        .reverse()
        .find((r) => normalizeName(extractApiChecklistName(r.payload)) === normalizeName(named));
      if (match) return match;
    }
    return results[results.length - 1] ?? last;
  } finally {
    page.off('response', onResponse);
  }
}

/**
 * Reads the rendered questionnaire. Each row header holds the serial number and
 * the questionId ("1      210.1"); the question text is the first paragraph of
 * the adjoining cell.
 */
export async function readPageQuestions(page: Page): Promise<PageQuestion[]> {
  await page
    .locator('tr:has(th[scope="row"]):has(td p)')
    .first()
    .waitFor({ timeout: 45_000 })
    .catch(() => {});

  return page.evaluate(() => {
    const clean = (value: string) => value.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

    const rows = Array.from(document.querySelectorAll('tr')).filter((row) => {
      const header = row.querySelector('th[scope="row"]');
      return !!header && !!clean(header.textContent ?? '') && !!row.querySelector('td p');
    });

    const scraped = rows.map((row, index) => {
      const headerParts = clean(row.querySelector('th[scope="row"]')!.textContent ?? '').split(' ');
      const paragraphs = Array.from(row.querySelectorAll('td p')) as HTMLElement[];
      const paragraph = paragraphs.reduce<HTMLElement | null>((best, el) => {
        const len = clean(el.innerText || el.textContent || '').length;
        const bestLen = best ? clean(best.innerText || best.textContent || '').length : -1;
        return len > bestLen ? el : best;
      }, null);

      return {
        serial: headerParts[0] ?? '',
        id: headerParts.slice(1).join(' '),
        text: clean(paragraph?.innerText || paragraph?.textContent || ''),
        order: index + 1,
      };
    });

    const bestById = new Map();
    for (const q of scraped) {
      const id = (q.id || '').trim();
      if (!id) continue;
      const prev = bestById.get(id);
      if (!prev || q.text.length > prev.text.length) bestById.set(id, q);
    }
    const seen = new Set();
    const unique = [];
    for (const q of scraped) {
      const id = (q.id || '').trim();
      if (!id) {
        unique.push(q);
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(bestById.get(id));
    }
    return unique.map((q, index) => ({ ...q, order: index + 1 }));
  });
}

export function compare(
  section: string,
  checklist: string,
  apiUrl: string | null,
  apiQuestions: ApiQuestion[],
  pageQuestions: PageQuestion[],
  names: { api: string; page: string } = { api: '', page: '' },
  rawApiSample?: unknown,
): ChecklistComparison {
  const pageById = new Map(pageQuestions.filter((q) => q.id).map((q) => [q.id, q]));
  const pageByText = new Map(pageQuestions.map((q) => [normalizeText(q.text), q]));

  const rows: ComparisonRow[] = [];
  const matched: ChecklistComparison['matched'] = [];
  const missingOnPage: ApiQuestion[] = [];
  const idMismatches: ChecklistComparison['idMismatches'] = [];
  const textMismatches: ChecklistComparison['textMismatches'] = [];
  const orderMismatches: ChecklistComparison['orderMismatches'] = [];
  const consumed = new Set<PageQuestion>();

  for (const apiQuestion of apiQuestions) {
    const pageQuestion = pageById.get(apiQuestion.id) ?? pageByText.get(normalizeText(apiQuestion.text));

    if (!pageQuestion) {
      missingOnPage.push(apiQuestion);
      rows.push({
        apiOrder: apiQuestion.order,
        apiId: apiQuestion.id,
        apiText: apiQuestion.text,
        pageOrder: null,
        pageId: '',
        pageText: '',
        verdict: 'MISSING ON PAGE',
      });
      continue;
    }
    consumed.add(pageQuestion);

    matched.push({
      id: apiQuestion.id,
      text: apiQuestion.text,
      apiOrder: apiQuestion.order,
      pageOrder: pageQuestion.order,
    });

    const sameId = normalizeName(pageQuestion.id) === normalizeName(apiQuestion.id);
    const apiTexts = [apiQuestion.text, ...(apiQuestion.texts ?? [])].filter(Boolean);
    const sameText = apiTexts.some((t) => normalizeText(pageQuestion.text) === normalizeText(t));

    if (!sameId) {
      idMismatches.push({ apiId: apiQuestion.id, pageId: pageQuestion.id, text: apiQuestion.text });
    }
    if (!sameText) {
      textMismatches.push({
        id: apiQuestion.id,
        apiText: apiQuestion.text,
        pageText: pageQuestion.text,
      });
    }
    if (pageQuestion.order !== apiQuestion.order) {
      orderMismatches.push({
        id: apiQuestion.id,
        apiOrder: apiQuestion.order,
        pageOrder: pageQuestion.order,
      });
    }

    rows.push({
      apiOrder: apiQuestion.order,
      apiId: apiQuestion.id,
      apiText: apiQuestion.text,
      pageOrder: pageQuestion.order,
      pageId: pageQuestion.id,
      pageText: pageQuestion.text,
      verdict: !sameId ? 'ID DIFF' : !sameText ? 'TEXT DIFF' : 'MATCH',
    });
  }

  const extraOnPage = pageQuestions.filter((q) => !consumed.has(q));
  for (const extra of extraOnPage) {
    rows.push({
      apiOrder: null,
      apiId: '',
      apiText: '',
      pageOrder: extra.order,
      pageId: extra.id,
      pageText: extra.text,
      verdict: 'ONLY ON PAGE',
    });
  }

  // Only judge the title when both sides supplied one.
  const checklistNameMatch =
    !names.api || !names.page || normalizeName(names.api) === normalizeName(names.page);

  const status =
    apiQuestions.length > 0 &&
    checklistNameMatch &&
    missingOnPage.length === 0 &&
    extraOnPage.length === 0 &&
    idMismatches.length === 0 &&
    textMismatches.length === 0 &&
    orderMismatches.length === 0
      ? 'PASS'
      : 'FAIL';

  return {
    section,
    checklist,
    apiChecklistName: names.api,
    pageChecklistName: names.page,
    checklistNameMatch,
    apiUrl,
    apiCount: apiQuestions.length,
    pageCount: pageQuestions.length,
    rows,
    matched,
    missingOnPage,
    extraOnPage,
    idMismatches,
    textMismatches,
    orderMismatches,
    status,
    rawApiSample,
  };
}

const cell = (value: string) => value.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();

const anchor = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/\s+/g, '-');

/** Plain-English list of everything that does not match, for the per-checklist header. */
function describeDifferences(r: ChecklistComparison): string[] {
  const notes: string[] = [];

  if (r.error) notes.push(`Could not be checked: ${r.error}`);
  if (r.apiCount === 0 && !r.error) notes.push('The API returned no questions at all.');
  if (!r.checklistNameMatch) {
    notes.push(
      `Checklist name is NOT the same — API says "${r.apiChecklistName}", page shows "${r.pageChecklistName}".`,
    );
  }
  if (r.missingOnPage.length) {
    notes.push(
      `${r.missingOnPage.length} question(s) came from the API but are NOT shown on the web page: ${r.missingOnPage.map((q) => q.id || '(no id)').join(', ')}.`,
    );
  }
  if (r.extraOnPage.length) {
    notes.push(
      `${r.extraOnPage.length} question(s) are shown on the web page but did NOT come from the API: ${r.extraOnPage.map((q) => q.id || '(no id)').join(', ')}.`,
    );
  }
  if (r.idMismatches.length) {
    notes.push(
      `${r.idMismatches.length} question(s) have the same text but a different Question Id: ${r.idMismatches.map((m) => `API ${m.apiId} vs page ${m.pageId}`).join('; ')}.`,
    );
  }
  if (r.textMismatches.length) {
    notes.push(
      `${r.textMismatches.length} question(s) have the same id but the wording is NOT exactly the same: ${r.textMismatches.map((m) => m.id).join(', ')}.`,
    );
  }
  if (r.orderMismatches.length) {
    notes.push(
      `${r.orderMismatches.length} question(s) appear in a different position than the API sent them.`,
    );
  }

  return notes;
}

/** Short reason shown in the "What is different" column of the question table. */
function rowDifference(r: ChecklistComparison, row: ComparisonRow): string {
  switch (row.verdict) {
    case 'MISSING ON PAGE':
      return 'This question came from the API but is not shown on the web page';
    case 'ONLY ON PAGE':
      return 'This question is shown on the web page but did not come from the API';
    case 'ID DIFF':
      return `Question Id is different — API "${row.apiId}" vs page "${row.pageId}"`;
    case 'TEXT DIFF':
      return 'Wording is not exactly the same — compare the two question columns';
    default: {
      const moved = r.orderMismatches.find((m) => m.id === row.apiId);
      return moved
        ? `Same question, but it is in a different position (API #${moved.apiOrder}, page #${moved.pageOrder})`
        : '-';
    }
  }
}

const esc = (value: string) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const HTML_STYLE = `
  :root { --ok: #137333; --bad: #c5221f; --line: #d8dde3; --muted: #5f6b7a; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 28px 80px; font-family: Segoe UI, Roboto, Helvetica, Arial, sans-serif;
         color: #1f2933; background: #f4f6f8; line-height: 1.5; }
  .wrap { max-width: 1600px; margin: 0 auto; }
  h1 { font-size: 26px; margin: 0 0 6px; }
  h2 { font-size: 20px; margin: 36px 0 12px; padding-bottom: 6px; border-bottom: 2px solid var(--line); }
  h3 { font-size: 17px; margin: 0; }
  .meta { color: var(--muted); font-size: 13px; margin-bottom: 4px; }
  .banner { padding: 16px 18px; border-radius: 8px; font-size: 17px; font-weight: 600; margin: 16px 0 8px; }
  .banner.ok { background: #e3f6e8; color: var(--ok); border: 1px solid #b7e2c3; }
  .banner.bad { background: #fde8e7; color: var(--bad); border: 1px solid #f3bcba; }
  .banner.warn { background: #fff8e6; color: #8a6d00; border: 1px solid #f0dca4; }
  .card { background: #fff; border: 1px solid var(--line); border-radius: 8px; margin: 14px 0; overflow: hidden; }
  .card > summary { cursor: pointer; padding: 14px 18px; display: flex; gap: 12px; align-items: center;
                    flex-wrap: wrap; background: #fbfcfd; list-style: none; }
  .card > summary::-webkit-details-marker { display: none; }
  /* display:flex drops the native marker, so draw the open/close arrow ourselves. */
  .card > summary::before { content: '\\25B8'; color: var(--muted); font-size: 15px; }
  .card[open] > summary::before { content: '\\25BE'; }
  .card[open] > summary { border-bottom: 1px solid var(--line); }
  .card .body { padding: 4px 18px 18px; }
  table { border-collapse: collapse; width: 100%; background: #fff; font-size: 13px; }
  th, td { border: 1px solid var(--line); padding: 8px 10px; text-align: left; vertical-align: top; }
  th { background: #eef1f4; position: sticky; top: 0; z-index: 1; font-size: 12px; text-transform: uppercase;
       letter-spacing: .03em; color: #3c4858; }
  tbody tr:nth-child(even) { background: #fafbfc; }
  tr.diff { background: #fff6f5 !important; }
  td.num, th.num { text-align: right; white-space: nowrap; width: 58px; }
  td.id { white-space: nowrap; font-family: Consolas, monospace; }
  .tag { display: inline-block; padding: 2px 9px; border-radius: 11px; font-size: 12px; font-weight: 600;
         white-space: nowrap; }
  .tag.ok { background: #e3f6e8; color: var(--ok); }
  .tag.bad { background: #fde8e7; color: var(--bad); }
  .tag.warn { background: #fff8e6; color: #8a6d00; }
  .scroll { overflow: auto; max-height: 78vh; border: 1px solid var(--line); border-radius: 6px; }
  .notes { background: #fff8e6; border: 1px solid #f0dca4; border-radius: 6px; padding: 12px 16px; margin: 14px 0; }
  .notes ul { margin: 6px 0 0; padding-left: 20px; }
  .how { color: var(--muted); font-size: 13px; }
  .controls { margin: 10px 0 0; font-size: 13px; color: var(--muted); }
  a { color: #1552b5; }
`;

const HTML_SCRIPT = `
  document.getElementById('onlyDiff').addEventListener('change', (event) => {
    const on = event.target.checked;
    document.querySelectorAll('tbody tr').forEach((row) => {
      row.style.display = on && !row.classList.contains('diff') ? 'none' : '';
    });
    document.querySelectorAll('details.card').forEach((card) => { card.open = on ? card.dataset.fail === '1' : card.open; });
  });
`;

function resultTag(r: ChecklistComparison): { kind: 'ok' | 'bad' | 'warn'; text: string } {
  if (r.status === 'PASS') return { kind: 'ok', text: 'Everything matches' };
  if (r.status === 'INCOMPLETE') return { kind: 'warn', text: 'Could not be checked' };
  const problems =
    r.missingOnPage.length +
    r.extraOnPage.length +
    r.idMismatches.length +
    r.textMismatches.length +
    r.orderMismatches.length;
  return { kind: 'bad', text: `NOT SAME — ${problems || '?'} difference(s)` };
}

/** Same content as the markdown report, laid out for reading in a browser. */
export function renderHtmlReport(results: ChecklistComparison[]): string {
  const pass = results.filter((r) => r.status === 'PASS').length;
  const incomplete = results.filter((r) => r.status === 'INCOMPLETE').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const apiUrl = results.find((r) => r.apiUrl)?.apiUrl;
  const h: string[] = [];

  h.push('<!doctype html><html lang="en"><head><meta charset="utf-8">');
  h.push('<title>Checklist questions — API vs Web page</title>');
  h.push(`<style>${HTML_STYLE}</style></head><body><div class="wrap">`);

  h.push('<h1>Checklist questions — API vs Web page comparison</h1>');
  h.push(`<div class="meta">Generated on ${esc(new Date().toLocaleString())}</div>`);
  const stampUrl = process.env.ADAT_APP_URL?.trim();
  const stampEng = process.env.ADAT_ENGAGEMENT?.trim();
  const stampUser = process.env.ADAT_EMAIL?.trim();
  const stampSecs = process.env.ADAT_REPORT_SECTIONS?.trim();
  if (stampUser) h.push(`<div class="meta">Run by: <code>${esc(stampUser)}</code></div>`);
  if (stampUrl) h.push(`<div class="meta">My Engagements URL: <code>${esc(stampUrl)}</code></div>`);
  if (stampEng) h.push(`<div class="meta">Engagement: <code>${esc(stampEng)}</code></div>`);
  if (stampSecs) {
    let names = stampSecs;
    try {
      const parsed = JSON.parse(stampSecs);
      if (Array.isArray(parsed)) names = parsed.join(', ');
    } catch {
      /* keep raw */
    }
    h.push(`<div class="meta">Sections in this HTML: <code>${esc(names)}</code></div>`);
  } else {
    h.push('<div class="meta">Sections in this HTML: all checklists in the run</div>');
  }
  if (process.env.DRY_RUN === '1') h.push('<div class="meta">Dry run — one checklist only</div>');
  if (apiUrl) h.push(`<div class="meta">API checked: <code>${esc(apiUrl)}</code></div>`);

  if (!results.length) {
    h.push('<div class="banner bad">No checklists were checked.</div>');
  } else if (fail === 0 && incomplete === 0) {
    h.push(
      `<div class="banner ok">EVERYTHING IS CORRECT — all ${results.length} checklist(s) on the web page match the API exactly.</div>`,
    );
  } else if (fail === 0) {
    h.push(
      `<div class="banner warn">${incomplete} of ${results.length} checklist(s) could not be checked (timeout or the page did not finish loading). ${pass} matched. This is not a wording mismatch.</div>`,
    );
  } else {
    h.push(
      `<div class="banner bad">${fail} of ${results.length} checklist(s) are NOT the same. ${pass} matched perfectly.${incomplete ? ` ${incomplete} could not be checked.` : ''}</div>`,
    );
  }

  h.push('<div class="controls"><label><input type="checkbox" id="onlyDiff"> Show only the rows that do not match</label></div>');

  h.push('<h2>Summary of all checklists</h2>');
  h.push('<div class="scroll"><table><thead><tr>');
  h.push('<th class="num">#</th><th>Section</th><th>Checklist</th><th>Name same?</th>');
  h.push('<th class="num">API</th><th class="num">Page</th><th>Result</th>');
  h.push('</tr></thead><tbody>');

  results.forEach((r, index) => {
    const tag = resultTag(r);
    const ok = r.status === 'PASS';
    h.push(
      `<tr class="${ok ? '' : 'diff'}">` +
        `<td class="num">${index + 1}</td>` +
        `<td>${esc(r.section)}</td>` +
        `<td><a href="#c${index + 1}">${esc(r.checklist)}</a></td>` +
        `<td><span class="tag ${r.checklistNameMatch ? 'ok' : 'bad'}">${r.checklistNameMatch ? 'Yes' : 'NOT SAME'}</span></td>` +
        `<td class="num">${r.apiCount}</td><td class="num">${r.pageCount}</td>` +
        `<td><span class="tag ${tag.kind}">${esc(tag.text)}</span></td>` +
        '</tr>',
    );
  });
  h.push('</tbody></table></div>');

  h.push('<h2>How to read this report</h2>');
  h.push('<ul class="how">');
  h.push('<li><b>API</b> = the data the server sent to the page. <b>Page</b> = what is actually printed on the screen.</li>');
  h.push('<li>A row highlighted in red with a <span class="tag bad">NOT SAME</span> tag is a problem; the last column says what is wrong.</li>');
  h.push('<li>Wording is compared ignoring upper/lower case, extra spaces, and leading numbering like "1." or "a)".</li>');
  h.push('<li>Tick the box above to hide every row that matches, so only the problems stay on screen.</li>');
  h.push('</ul>');

  h.push('<h2>Checklist by checklist</h2>');

  results.forEach((r, index) => {
    const tag = resultTag(r);
    const ok = r.status === 'PASS';
    const differences = describeDifferences(r);

    h.push(`<details class="card" id="c${index + 1}" data-fail="${ok ? '0' : '1'}"${ok ? '' : ' open'}>`);
    h.push(
      `<summary><span class="tag ${tag.kind}">${esc(tag.text)}</span>` +
        `<h3>${index + 1}. ${esc(r.section)} — ${esc(r.checklist)}</h3></summary>`,
    );
    h.push('<div class="body">');

    if (differences.length) {
      h.push('<div class="notes"><b>What is different</b><ul>');
      for (const note of differences) h.push(`<li>${esc(note)}</li>`);
      h.push('</ul></div>');
    }
    if (r.screenshotRel) {
      h.push(
        `<p><b>Page at the time of the failure</b></p><p><img src="${esc(r.screenshotRel)}" alt="screenshot" style="max-width:100%;border:1px solid #ccc"></p>`,
      );
    }

    h.push('<p><b>Checklist name</b></p><table><thead><tr><th>Where</th><th>Name</th><th>Same?</th></tr></thead><tbody>');
    const nameTag = `<span class="tag ${r.checklistNameMatch ? 'ok' : 'bad'}">${r.checklistNameMatch ? 'Yes' : 'NOT SAME'}</span>`;
    h.push(`<tr class="${r.checklistNameMatch ? '' : 'diff'}"><td>API (server)</td><td>${esc(r.apiChecklistName) || '(not found)'}</td><td>${nameTag}</td></tr>`);
    h.push(`<tr class="${r.checklistNameMatch ? '' : 'diff'}"><td>Web page</td><td>${esc(r.pageChecklistName) || '(not found)'}</td><td>${nameTag}</td></tr>`);
    h.push('</tbody></table>');

    h.push(`<p><b>Questions</b> — ${r.apiCount} from the API, ${r.pageCount} on the page</p>`);
    h.push('<div class="scroll"><table><thead><tr>');
    h.push('<th class="num">API #</th><th>API Question Id</th><th>API question</th>');
    h.push('<th class="num">Page #</th><th>Page Question Id</th><th>Page question</th>');
    h.push('<th>Same?</th><th>What is different</th></tr></thead><tbody>');

    for (const row of r.rows) {
      const same = row.verdict === 'MATCH';
      const difference = rowDifference(r, row);
      h.push(
        `<tr class="${same ? '' : 'diff'}">` +
          `<td class="num">${row.apiOrder ?? '-'}</td><td class="id">${esc(row.apiId) || '-'}</td><td>${esc(row.apiText) || '-'}</td>` +
          `<td class="num">${row.pageOrder ?? '-'}</td><td class="id">${esc(row.pageId) || '-'}</td><td>${esc(row.pageText) || '-'}</td>` +
          `<td><span class="tag ${same ? 'ok' : 'bad'}">${same ? 'Yes' : 'NOT SAME'}</span></td>` +
          `<td>${esc(difference)}</td></tr>`,
      );
    }

    if (!r.rows.length) {
      h.push('<tr class="diff"><td colspan="8">No questions were found to compare.</td></tr>');
    }

    h.push('</tbody></table></div></div></details>');
  });

  h.push(`</div><script>${HTML_SCRIPT}</script></body></html>`);
  return h.join('\n');
}

export function renderReport(results: ChecklistComparison[]): string {
  const pass = results.filter((r) => r.status === 'PASS').length;
  const incomplete = results.filter((r) => r.status === 'INCOMPLETE').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const apiUrl = results.find((r) => r.apiUrl)?.apiUrl;
  const lines: string[] = [];

  lines.push('# Checklist questions — API vs Web page comparison');
  lines.push('');
  lines.push(`Generated on **${new Date().toLocaleString()}**`);
  if (apiUrl) lines.push(`API checked: \`${apiUrl}\``);
  lines.push('');
  lines.push('---');
  lines.push('');

  lines.push('## 1. Final result');
  lines.push('');
  if (results.length === 0) {
    lines.push('No checklists were checked.');
  } else if (fail === 0 && incomplete === 0) {
    lines.push(
      `**EVERYTHING IS CORRECT.** All **${results.length}** checklist(s) were checked and the questions on the web page are exactly the same as the questions sent by the API.`,
    );
  } else if (fail === 0) {
    lines.push(
      `**${incomplete} of ${results.length} checklist(s) could not be checked** (timeout or the page did not finish loading). ${pass} matched. This is not a wording mismatch.`,
    );
  } else {
    lines.push(
      `**${fail} of ${results.length} checklist(s) are NOT the same.** ${pass} checklist(s) matched perfectly.${incomplete ? ` ${incomplete} could not be checked.` : ''} The ones that do not match are listed below with the exact difference.`,
    );
  }
  lines.push('');

  lines.push('## 2. Summary of all checklists');
  lines.push('');
  lines.push('| # | Section | Checklist | Checklist name same? | Questions in API | Questions on page | Result |');
  lines.push('| ---: | --- | --- | --- | ---: | ---: | --- |');

  results.forEach((r, index) => {
    const tag = resultTag(r);
    const result = tag.kind === 'ok' ? tag.text : `**${tag.text}**`;
    const link = `[${cell(r.checklist)}](#${anchor(`${index + 1} ${r.section} ${r.checklist}`)})`;

    lines.push(
      `| ${index + 1} | ${cell(r.section)} | ${link} | ${r.checklistNameMatch ? 'Yes' : '**NOT SAME**'} | ${r.apiCount} | ${r.pageCount} | ${result} |`,
    );
  });
  lines.push('');

  lines.push('## 3. How to read this report');
  lines.push('');
  lines.push('- **API** = the data the server sent to the page.');
  lines.push('- **Page** = what is actually printed on the screen.');
  lines.push('- The **Same?** column says `Yes` when both sides are identical, or **NOT SAME** when they are not.');
  lines.push('- The **What is different** column explains the problem in plain words.');
  lines.push('- Wording is compared ignoring upper/lower case, extra spaces, and leading numbering like "1." or "a)".');
  lines.push('');

  lines.push('## 4. Checklist by checklist');

  results.forEach((r, index) => {
    const heading = `${index + 1}. ${r.section} — ${r.checklist}`;
    const differences = describeDifferences(r);

    lines.push('');
    lines.push(`### ${heading}`);
    lines.push('');
    lines.push(
      r.status === 'PASS'
        ? '**Result: EVERYTHING IS CORRECT — the page matches the API exactly.**'
        : r.status === 'INCOMPLETE'
          ? '**Result: Could not be checked** — the page did not finish loading, so this is not a wording mismatch.'
          : '**Result: NOT SAME — differences were found.**',
    );
    lines.push('');

    if (differences.length) {
      lines.push('**What is different**');
      lines.push('');
      for (const note of differences) lines.push(`- ${note}`);
      lines.push('');
    }

    lines.push('**Checklist name**');
    lines.push('');
    lines.push('| Where | Name | Same? |');
    lines.push('| --- | --- | --- |');
    lines.push(`| API (server) | ${cell(r.apiChecklistName) || '(not found)'} | ${r.checklistNameMatch ? 'Yes' : '**NOT SAME**'} |`);
    lines.push(`| Web page | ${cell(r.pageChecklistName) || '(not found)'} | ${r.checklistNameMatch ? 'Yes' : '**NOT SAME**'} |`);
    lines.push('');

    lines.push(`**Questions (${r.apiCount} from API, ${r.pageCount} on page)**`);
    lines.push('');
    lines.push('| API # | API Question Id | API question | Page # | Page Question Id | Page question | Same? | What is different |');
    lines.push('| ---: | --- | --- | ---: | --- | --- | --- | --- |');

    for (const row of r.rows) {
      const same = row.verdict === 'MATCH' ? 'Yes' : '**NOT SAME**';
      lines.push(
        `| ${row.apiOrder ?? '-'} | ${cell(row.apiId) || '-'} | ${cell(row.apiText) || '-'} | ${row.pageOrder ?? '-'} | ${cell(row.pageId) || '-'} | ${cell(row.pageText) || '-'} | ${same} | ${rowDifference(r, row)} |`,
      );
    }

    if (!r.rows.length) {
      lines.push('| - | - | No questions were found to compare | - | - | - | **NOT SAME** | - |');
    }
  });

  lines.push('');
  return lines.join('\n');
}
