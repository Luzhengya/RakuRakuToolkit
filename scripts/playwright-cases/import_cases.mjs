/**
 * Playwright 自動化のケース一覧（確認一覧表 xlsx）を Notion に取り込む。
 *
 * 品質管理 > Playwright自動化 のプロジェクト DB で、指定プロジェクトの行（ページ）の下に
 * 子ページ「自動化ケース一覧」を作り、ケースを JSON（コードブロック）で保存する。
 * 画面（/api/quality/playwright/cases/:projectId）はこの JSON を読んで表示する。
 * Excel を更新したら再実行する（既存の子ページはアーカイブして作り直す）。
 *
 * 使い方:
 *   node scripts/playwright-cases/import_cases.mjs --project UnivWeb --file <xlsx> --dry-run
 *   node scripts/playwright-cases/import_cases.mjs --project UnivWeb --file <xlsx>
 *
 * Excel の前提（全シート共通）: 2行目が見出し（NO/大機能/画面/ボタン・リンク・メニュー/実際結果/URL/自動化実装/備考）、
 * 5行目以降で NO のある行がケース。自動化実装は ○=自動化済み / -=対象外 / 空欄=未自動化。
 * 結合セルは各行に親セルの値を入れる（exceljs は結合内のセルで親の値を返す）。
 */
import "dotenv/config";
import path from "path";
import ExcelJS from "exceljs";
import { Client } from "@notionhq/client";

export const CASES_PAGE_TITLE = "自動化ケース一覧";
const HEADER_ROW = 2;
const FIRST_DATA_ROW = 5;
// 出力する列（この順で JSON の行配列に入れる）と Excel の見出し
const COLUMNS = [
  ["no", "NO"], ["major", "大機能"], ["screen", "画面"], ["target", "ボタン・リンク・メニュー"],
  ["expected", "実際結果"], ["url", "URL"], ["auto", "自動化実装"], ["note", "備考"],
];
// Notion の制限: rich_text 1要素 2000 文字・1ブロック 100 要素・1リクエスト 500KB。余裕を持たせる
const CHUNK_CHARS = 1900;
const CHUNKS_PER_BLOCK = 50;

const argv = process.argv.slice(2);
const argOf = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const project = argOf("--project");
const file = argOf("--file");
const dryRun = argv.includes("--dry-run");
if (!project || !file) {
  console.error("使い方: --project <プロジェクト名> --file <xlsx> [--dry-run]");
  process.exit(1);
}

function cellText(v) {
  if (v == null) return "";
  if (typeof v === "object") {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
    if (v.text != null) return typeof v.text === "string" ? v.text : cellText(v.text);
    if (v.result != null) return String(v.result);
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return "";
  }
  return String(v);
}

function normalizeAuto(raw) {
  const s = raw.trim();
  if (s === "○" || s === "〇") return "done";
  if (["-", "－", "―", "ー"].includes(s)) return "na";
  if (s === "") return "todo";
  return null; // 想定外の値
}

async function readWorkbook() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const sheets = [];
  const unknown = [];
  for (const ws of wb.worksheets) {
    if (ws.state !== "visible") continue;
    const header = ws.getRow(HEADER_ROW);
    const colOf = {};
    header.eachCell((c, col) => { colOf[cellText(c.value).trim()] = col; });
    const missing = COLUMNS.filter(([, h]) => !colOf[h]).map(([, h]) => h);
    if (missing.length) throw new Error(`シート「${ws.name}」に見出しがありません: ${missing.join("、")}`);
    const rows = [];
    for (let r = FIRST_DATA_ROW; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const val = (h) => cellText(row.getCell(colOf[h]).value).trim();
      if (!val("NO")) continue;
      const rawAuto = val("自動化実装");
      const auto = normalizeAuto(rawAuto);
      if (!auto) unknown.push(`${ws.name}!${r}: ${rawAuto}`);
      rows.push(COLUMNS.map(([key, h]) => (key === "auto" ? auto ?? "todo" : val(h))));
    }
    sheets.push({ name: ws.name, rows });
  }
  return { sheets, unknown };
}

function chunk(text, size) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

async function listChildren(notion, blockId) {
  const out = [];
  let cursor;
  do {
    const r = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor, page_size: 100 });
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return out;
}

async function findProjectPage(notion) {
  const dbId = process.env.NOTION_PLAYWRIGHT_PROJECTS_DATABASE_ID;
  if (!dbId) throw new Error("NOTION_PLAYWRIGHT_PROJECTS_DATABASE_ID が未設定です");
  const db = await notion.databases.retrieve({ database_id: dbId });
  const dsId = db.data_sources?.[0]?.id;
  const r = dsId
    ? await notion.dataSources.query({ data_source_id: dsId, page_size: 100 })
    : await notion.databases.query({ database_id: dbId, page_size: 100 });
  const hits = r.results.filter((p) => (p.properties?.["プロジェクト"]?.title ?? []).map((t) => t.plain_text).join("") === project);
  if (hits.length !== 1) throw new Error(`プロジェクト「${project}」の行が ${hits.length} 件です（1件である必要があります）`);
  return hits[0];
}

const { sheets, unknown } = await readWorkbook();
const stat = (rows) => ({
  total: rows.length,
  done: rows.filter((r) => r[6] === "done").length,
  na: rows.filter((r) => r[6] === "na").length,
  todo: rows.filter((r) => r[6] === "todo").length,
});
for (const s of sheets) console.log(`${s.name}:`, stat(s.rows));
console.log("合計:", stat(sheets.flatMap((s) => s.rows)));
if (unknown.length) {
  console.error(`自動化実装に想定外の値があります（未自動化として扱います）:\n  ${unknown.join("\n  ")}`);
}

const payload = JSON.stringify({
  v: 1,
  source: path.basename(file),
  generatedAt: new Date().toISOString(),
  columns: COLUMNS.map(([key]) => key),
  sheets,
});
const blocks = chunk(payload, CHUNK_CHARS);
const codeBlocks = chunk(blocks, CHUNKS_PER_BLOCK).map((parts) => ({
  object: "block",
  type: "code",
  code: { language: "json", rich_text: parts.map((content) => ({ type: "text", text: { content } })) },
}));
console.log(`JSON ${payload.length.toLocaleString()} 文字 → コードブロック ${codeBlocks.length} 個`);

if (dryRun) {
  console.log("--dry-run のため Notion には書き込みません");
  process.exit(0);
}

const notion = new Client({ auth: process.env.NOTION_API_KEY });
const projectPage = await findProjectPage(notion);
// 既存の子ページはアーカイブして作り直す（途中で失敗しても古いデータが混ざらないように）
for (const b of await listChildren(notion, projectPage.id)) {
  if (b.type === "child_page" && b.child_page?.title === CASES_PAGE_TITLE) {
    await notion.pages.update({ page_id: b.id, archived: true });
    console.log(`既存の「${CASES_PAGE_TITLE}」をアーカイブしました: ${b.id}`);
  }
}
const page = await notion.pages.create({
  parent: { page_id: projectPage.id },
  properties: { title: { title: [{ type: "text", text: { content: CASES_PAGE_TITLE } }] } },
});
// 1リクエスト 1ブロック（500KB 制限を超えないように）
for (const [i, block] of codeBlocks.entries()) {
  await notion.blocks.children.append({ block_id: page.id, children: [block] });
  console.log(`  ブロック ${i + 1}/${codeBlocks.length} を追加`);
}
console.log(`作成しました: ${page.url}`);
