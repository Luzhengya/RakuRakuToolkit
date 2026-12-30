/**
 * Vercel serverless entry point.
 * Contains ALL Express routes. server.ts imports this for local dev (adds Vite + listen).
 *
 * All file processing uses multer memoryStorage — no disk I/O, works across any Lambda instance.
 */
import dotenv from "dotenv";
import express from "express";
import multer from "multer";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { Client } from "@notionhq/client";
import { PDFDocument } from "pdf-lib";
import {
  ServicePrincipalCredentials,
  PDFServices,
  MimeType,
  ExportPDFJob,
  ExportPDFParams,
  ExportPDFTargetFormat,
  ExportPDFResult,
  ExtractPDFJob,
  ExtractPDFParams,
  ExtractPDFResult,
  ExtractElementType,
} from "@adobe/pdfservices-node-sdk";
import { PassThrough } from "stream";
import { randomBytes, timingSafeEqual } from "crypto";

// Loads .env in local dev; Vercel injects env vars at runtime, dotenv.config() is a no-op there
dotenv.config();

const app = express();
const notion = process.env.NOTION_API_KEY ? new Client({ auth: process.env.NOTION_API_KEY }) : null;
// 結果報告(BUG付き)は画像をbase64で埋め込むためHTMLが数MBになる。
// 履歴保存(POST /history)が既定の100kb上限を超えて413になるのを防ぐ。
app.use(express.json({ limit: "25mb" }));

// All file processing uses in-memory storage — avoids any cross-invocation /tmp dependency
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB per file
});

// ── Helpers ───────────────────────────────────────────────────────────

interface UploadedFileResult {
  filename: string;
  originalName: string;
  type: "excel" | "pdf" | "unknown";
  sheetNames?: string[];
  error?: string;
}

// ExcelJS は .xlsx (OOXML) しか読めない。旧形式の .xls (BIFF) を
// workbook.xlsx.load() に渡すと必ず例外になるので、手前で弾いて理由を返す。
// アップロードされたPDFが壊れている/そもそもPDFでないのは利用者側の入力起因。
// サーバー障害(500)と同じ扱いにすると、利用者は「システムが落ちている」と受け取り、
// ファイルを直せば済むことに気付けない。400 で理由を返す。
const PDF_MAGIC = Buffer.from("%PDF-");

// 先頭1KB以内に %PDF- が無ければPDFとして扱わない。
// 壊れたアップロードの大半はここで弾ける (先頭に余分なバイトが付く実物もあるため全一致では見ない)。
function looksLikePdf(buf: Buffer): boolean {
  return buf.subarray(0, 1024).includes(PDF_MAGIC);
}

// Adobe 側が「PDFではない」と判断した場合のコード。
function isBadPdfInputError(error: unknown): boolean {
  return (error as any)?._errorCode === "BAD_PDF_FILE_TYPE";
}

// PDFとして読めないファイルの名前を返す (空配列なら全て正常)。
//
// ヘッダー検査だけでは中身の破損を判定できない。pdf-lib は構造が壊れたPDFに対して
// 「Cannot read properties of undefined (reading 'Pages')」のような汎用エラーを投げるため、
// メッセージでの判別は当てにならない (当てにすると本物のサーバー不具合まで入力エラーとして隠れる)。
// 実際に読み込めるかどうかで判定する。
// Adobe へ送る前に弾くことで、壊れたファイルで変換回数を消費することも防げる。
async function unreadablePdfNames(files: Express.Multer.File[]): Promise<string[]> {
  const bad: string[] = [];
  for (const f of files) {
    const name = Buffer.from(f.originalname, "latin1").toString("utf8");
    const buf = f.buffer as unknown as Buffer;
    if (!looksLikePdf(buf)) {
      bad.push(name);
      continue;
    }
    try {
      const doc = await PDFDocument.load(buf);
      // load() は寛容で、ヘッダーさえ合っていれば壊れた中身でも通る。
      // ページを数える段で初めて落ちるため、ここまでやって初めて「読める」と判定する。
      doc.getPageCount();
    } catch {
      bad.push(name);
    }
  }
  return bad;
}

function legacyXlsError(name: string): string | null {
  return /\.xls$/i.test(name)
    ? "旧形式の .xls は読み込めません。Excel で「.xlsx」として保存し直してください"
    : null;
}

function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

async function mergePDFBuffers(buffers: Buffer[]): Promise<Buffer> {
  const merged = await PDFDocument.create();
  for (const buf of buffers) {
    const doc = await PDFDocument.load(buf);
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((page) => merged.addPage(page));
  }
  return Buffer.from(await merged.save());
}

async function convertPdfToWordBuffer(pdfBuffer: Buffer): Promise<Buffer> {
  const credentials = new ServicePrincipalCredentials({
    clientId: process.env.ADOBE_CLIENT_ID!,
    clientSecret: process.env.ADOBE_CLIENT_SECRET!,
  });
  const pdfServices = new PDFServices({ credentials });

  const passThrough = new PassThrough();
  passThrough.end(pdfBuffer);
  const inputAsset = await pdfServices.upload({ readStream: passThrough, mimeType: MimeType.PDF });

  const params = new ExportPDFParams({ targetFormat: ExportPDFTargetFormat.DOCX });
  const job = new ExportPDFJob({ inputAsset, params });

  const pollingURL = await pdfServices.submit({ job });
  const jobResponse = await pdfServices.getJobResult({ pollingURL, resultType: ExportPDFResult });

  if (!jobResponse.result) throw new Error("Adobe PDF Services returned empty result");

  const streamAsset = await pdfServices.getContent({ asset: jobResponse.result.asset });
  return streamToBuffer(streamAsset.readStream);
}

// ── PDF テーブル構造抽出 (技術検証) ───────────────────────────────────
// Adobe Extract API から structuredData.json を取得し、Path から表構造を復元する。
// Path 例: //Document/Table[1]/TR[2]/TD[3]/P  → 1番目の表・2行目・3列目
// Bounds は PDF ポイント単位で [left, bottom, right, top]

type ExtractedCell = {
  row: number;      // 1-based
  col: number;      // 1-based
  text: string;
  bounds: number[] | null;
  isHeader: boolean; // TH かどうか
};
type ExtractedTable = {
  index: number;    // Table[n] の n
  page: number;     // 0-based (Adobe の Page に準拠)
  rows: number;
  cols: number;
  bounds: number[] | null; // 表全体の外形 (セルから算出)
  cells: ExtractedCell[];
  caption: string | null;  // 表の直前の見出し (表の行として誤検出されたもの)
  colFromBounds: boolean;  // 列を x 座標から再導出したか (デバッグ表示用)
};

// 1行分の要素を「視覚的なセル」にまとめる。
//
// 列の判定に左端座標のクラスタリングは使えない。ヘッダは中央揃え・データは左揃えという
// 表が多く、同じ列でも左端が大きくずれるため別列と誤判定されてしまう。
// 代わりに x 区間の重なりを見る:
//   - 同じセル内の複数行テキストは左右の範囲がほぼ一致する → 重なる
//   - 別の列のテキストは罫線で隔てられている → 重ならない
// まとめた後は行内の左から順に列番号を振る。
function groupRowIntoCells(
  items: { text: string; bounds: number[]; isHeader: boolean }[]
): { text: string; bounds: number[]; isHeader: boolean }[] {
  // 読み順(上の行から、左から右)に並べてテキストを連結できるようにする
  // Bounds = [left, bottom, right, top] なので top の降順が上から下
  const sorted = [...items].sort((a, b) => b.bounds[3] - a.bounds[3] || a.bounds[0] - b.bounds[0]);
  const cells: { text: string; bounds: number[]; isHeader: boolean }[] = [];

  for (const it of sorted) {
    // 既存セルとの x 区間の重なり率 (狭い方を基準) が 50% を超えれば同一セルとみなす
    const hit = cells.find((c) => {
      const ov = Math.min(c.bounds[2], it.bounds[2]) - Math.max(c.bounds[0], it.bounds[0]);
      if (ov <= 0) return false;
      const narrow = Math.min(c.bounds[2] - c.bounds[0], it.bounds[2] - it.bounds[0]);
      return narrow > 0 && ov / narrow > 0.5;
    });
    if (hit) {
      if (it.text) hit.text = hit.text ? `${hit.text} ${it.text}` : it.text;
      hit.bounds[0] = Math.min(hit.bounds[0], it.bounds[0]);
      hit.bounds[1] = Math.min(hit.bounds[1], it.bounds[1]);
      hit.bounds[2] = Math.max(hit.bounds[2], it.bounds[2]);
      hit.bounds[3] = Math.max(hit.bounds[3], it.bounds[3]);
      hit.isHeader = hit.isHeader || it.isHeader;
    } else {
      cells.push({ text: it.text, bounds: [...it.bounds], isHeader: it.isHeader });
    }
  }

  // 左から右の順に並べ替える (この順序が列番号になる)
  return cells.sort((a, b) => a.bounds[0] - b.bounds[0]);
}

function parseAdobeTables(elements: any[]): ExtractedTable[] {
  // まず Table[n] ごとに「行・TD索引・座標・テキスト」の生要素を集める
  type Raw = { row: number; td: number; text: string; bounds: number[] | null; isHeader: boolean };
  const rawMap = new Map<number, { page: number; items: Raw[] }>();

  for (const el of elements ?? []) {
    const path: string = el?.Path ?? "";
    // TR/TD(または TH) を含む要素のみ対象
    const m = path.match(/\/Table(?:\[(\d+)\])?\/TR(?:\[(\d+)\])?\/(TD|TH)(?:\[(\d+)\])?/);
    if (!m) continue;
    const tIdx = m[1] ? Number(m[1]) : 1;
    const row = m[2] ? Number(m[2]) : 1;
    const isHeader = m[3] === "TH";
    const td = m[4] ? Number(m[4]) : 1;

    let bucket = rawMap.get(tIdx);
    if (!bucket) {
      bucket = { page: el?.Page ?? 0, items: [] };
      rawMap.set(tIdx, bucket);
    }
    const text = String(el?.Text ?? "").trim();
    const bounds = Array.isArray(el?.Bounds) && el.Bounds.length === 4 ? el.Bounds : null;
    // テキストが空の要素は列推定のノイズになるため除外
    if (!text && !bounds) continue;
    bucket.items.push({ row, td, text, bounds, isHeader });
  }

  const tableMap = new Map<number, ExtractedTable>();

  for (const [tIdx, bucket] of rawMap.entries()) {
    const items = bucket.items;
    const t: ExtractedTable = {
      index: tIdx,
      page: bucket.page,
      rows: 0,
      cols: 0,
      bounds: null,
      cells: [],
      caption: null,
      colFromBounds: false,
    };

    // 行ごとに処理する。全要素に座標があれば x 区間の重なりでセルをまとめ、
    // 行内の左からの順序で列番号を振る (Adobe の列マージ・中央揃えの両方に対応)。
    const allHaveBounds = items.length > 0 && items.every((it) => it.bounds);
    const rowNos = Array.from(new Set(items.map((it) => it.row))).sort((a, b) => a - b);

    if (allHaveBounds) {
      t.colFromBounds = true;
      for (const rowNo of rowNos) {
        const rowItems = items
          .filter((it) => it.row === rowNo)
          .map((it) => ({ text: it.text, bounds: it.bounds as number[], isHeader: it.isHeader }));
        const grouped = groupRowIntoCells(rowItems);
        grouped.forEach((c, i) => {
          t.cells.push({ row: rowNo, col: i + 1, text: c.text, bounds: c.bounds, isHeader: c.isHeader });
        });
        t.rows = Math.max(t.rows, rowNo);
        t.cols = Math.max(t.cols, grouped.length);
      }
    } else {
      // 座標が無い場合は Adobe の TD 索引をそのまま使う
      for (const it of items) {
        const found = t.cells.find((c) => c.row === it.row && c.col === it.td);
        if (found) {
          if (it.text) found.text = found.text ? `${found.text} ${it.text}` : it.text;
          if (!found.bounds && it.bounds) found.bounds = it.bounds;
        } else {
          t.cells.push({ row: it.row, col: it.td, text: it.text, bounds: it.bounds, isHeader: it.isHeader });
        }
        t.rows = Math.max(t.rows, it.row);
        t.cols = Math.max(t.cols, it.td);
      }
    }

    // 1行目が単一セルのみで、2行目が複数セルある場合は「表の見出し」と判断して
    // 行から切り離す (例: 支店・支社 / その他関連企業)
    if (t.rows >= 2 && t.cols >= 2) {
      const r1 = t.cells.filter((c) => c.row === 1 && c.text);
      const r2 = t.cells.filter((c) => c.row === 2 && c.text);
      if (r1.length === 1 && r2.length >= 2) {
        t.caption = r1[0].text;
        t.cells = t.cells.filter((c) => c.row !== 1).map((c) => ({ ...c, row: c.row - 1 }));
        t.rows -= 1;
      }
    }

    tableMap.set(tIdx, t);
  }

  // 表全体の外形をセル群から算出
  for (const t of tableMap.values()) {
    const withB = t.cells.filter((c) => c.bounds && c.bounds.length === 4);
    if (withB.length > 0) {
      const l = Math.min(...withB.map((c) => c.bounds![0]));
      const b = Math.min(...withB.map((c) => c.bounds![1]));
      const r = Math.max(...withB.map((c) => c.bounds![2]));
      const tp = Math.max(...withB.map((c) => c.bounds![3]));
      t.bounds = [l, b, r, tp];
    }
    t.cells.sort((a, b2) => a.row - b2.row || a.col - b2.col);
  }

  return Array.from(tableMap.values()).sort((a, b) => a.page - b.page || a.index - b.index);
}

async function extractPdfTables(pdfBuffer: Buffer): Promise<{ tables: ExtractedTable[]; elementCount: number }> {
  const credentials = new ServicePrincipalCredentials({
    clientId: process.env.ADOBE_CLIENT_ID!,
    clientSecret: process.env.ADOBE_CLIENT_SECRET!,
  });
  const pdfServices = new PDFServices({ credentials });

  const passThrough = new PassThrough();
  passThrough.end(pdfBuffer);
  const inputAsset = await pdfServices.upload({ readStream: passThrough, mimeType: MimeType.PDF });

  const params = new ExtractPDFParams({
    elementsToExtract: [ExtractElementType.TEXT, ExtractElementType.TABLES],
  });
  const job = new ExtractPDFJob({ inputAsset, params });

  const pollingURL = await pdfServices.submit({ job });
  const jobResponse = await pdfServices.getJobResult({ pollingURL, resultType: ExtractPDFResult });
  if (!jobResponse.result) throw new Error("Adobe Extract returned empty result");

  // contentJSON があればそれを使う (無ければ content アセットから取得)
  let json: any = (jobResponse.result as any).contentJSON;
  if (!json) {
    const contentAsset = (jobResponse.result as any).content;
    if (!contentAsset) throw new Error("Adobe Extract: JSON が取得できませんでした");
    const streamAsset = await pdfServices.getContent({ asset: contentAsset });
    const buf = await streamToBuffer(streamAsset.readStream);
    json = JSON.parse(buf.toString("utf8"));
  }

  const elements: any[] = json?.elements ?? [];
  return { tables: parseAdobeTables(elements), elementCount: elements.length };
}

app.post("/api/pdf-extract-tables", upload.single("file"), async (req, res) => {
  if (!process.env.ADOBE_CLIENT_ID || !process.env.ADOBE_CLIENT_SECRET) {
    return res.status(503).json({ error: "Adobe PDF Services API credentials not configured" });
  }
  const f = req.file as Express.Multer.File | undefined;
  if (!f) return res.status(400).json({ error: "No file provided" });
  if ((await unreadablePdfNames([f])).length > 0) {
    return res.status(400).json({ error: "PDFファイルとして読み取れません。ファイルを確認してください" });
  }
  try {
    const { tables, elementCount } = await extractPdfTables(f.buffer);
    return res.json({
      fileName: Buffer.from(f.originalname, "latin1").toString("utf8"),
      tableCount: tables.length,
      elementCount,
      tables,
    });
  } catch (error) {
    console.error("PDF table extract error:", error);
    if (isBadPdfInputError(error)) {
      return res.status(400).json({ error: "PDFファイルとして読み取れません。ファイルを確認してください" });
    }
    // 外部サービスの生メッセージはそのまま返さない (利用者には意味が分からず、内部構成も晒す)
    return res.status(500).json({ error: "テーブル抽出に失敗しました" });
  }
});

type TestCenterArea = "jmotto" | "univ" | "overseas" | "credit" | "jmotto-app" | "univ-app" | "univ-contents" | "nayose" | "gyoshu" | "ros" | "meikancho" | "credit-asp" | "cmdb";

type ProgressItem = {
  id: string;
  month: string;
  projectName: string;
  status: string;
  estimateTotal: string;
  actualTotal: string;
  developmentEffort: string;
  tcStartDate: string;
  tcDesignCompleteDate: string;
  tcExecutionCompleteDate: string;
  testTotalCount: string;
  bugCount: string;
  testBlockedCount: string;
  pendingConfirmCount: string;
  unexpectedNgCount: string;
  japanCaseCount: string;
  japanBugCount: string;
  designEstimate: string;
  implementationEstimate: string;
  executionEstimate: string;
  reviewEstimate: string;
  actualStartDate: string;
  actualDesignCompleteDate: string;
  actualExecutionCompleteDate: string;
  system: string;
  assignee: string;
  manager: string;
  designActual: string;
  implActual: string;
  execActual: string;
  reviewActual: string;
  releaseDate: string;
  verificationDate: string;
  desiredCompleteDate: string;
  comment: string;
  childProjectIds: string[];
};

type ResultUpdateItem = {
  id: string;
  testTotalCount: string;
  bugCount: string;
  testBlockedCount: string;
  pendingConfirmCount: string;
  unexpectedNgCount: string;
  japanCaseCount: string;
  japanBugCount: string;
};

function richTextToPlainText(richText: any[] = []): string {
  return richText.map((item) => item?.plain_text ?? "").join("").trim();
}

function propertyToPlainText(property: any): string {
  if (!property || typeof property !== "object") return "";

  switch (property.type) {
    case "title":
      return richTextToPlainText(property.title);
    case "rich_text":
      return richTextToPlainText(property.rich_text);
    case "number":
      return property.number == null ? "" : String(property.number);
    case "select":
      return property.select?.name ?? "";
    case "multi_select":
      return Array.isArray(property.multi_select)
        ? property.multi_select.map((item: any) => item?.name).filter(Boolean).join(", ")
        : "";
    case "status":
      return property.status?.name ?? "";
    case "checkbox":
      return property.checkbox ? "✓" : "";
    case "formula":
      if (!property.formula) return "";
      if (property.formula.type === "string") return property.formula.string ?? "";
      if (property.formula.type === "number") {
        return property.formula.number == null ? "" : String(property.formula.number);
      }
      if (property.formula.type === "boolean") return String(!!property.formula.boolean);
      if (property.formula.type === "date") return property.formula.date?.start ?? "";
      return "";
    case "date":
      return property.date?.start ?? "";
    case "email":
      return property.email ?? "";
    case "people":
      return Array.isArray(property.people)
        ? property.people.map((person: any) => person?.name ?? person?.id).filter(Boolean).join(", ")
        : "";
    default:
      return "";
  }
}

function peopleToEmails(property: any): string {
  if (!property || property.type !== "people" || !Array.isArray(property.people)) return "";
  return property.people
    .map((p: any) => p?.person?.email ?? "")
    .filter(Boolean)
    .join(", ");
}

function pickProperty(properties: Record<string, any>, names: string[]): any {
  for (const name of names) {
    if (properties[name] !== undefined) return properties[name];
  }
  return undefined;
}

function stripSpaces(s: string): string {
  return s.replace(/[\s　]/g, '');
}

function findDateProperty(properties: Record<string, any>, keywords: string[]): any {
  for (const kw of keywords) {
    if (properties[kw] !== undefined) return properties[kw];
  }
  for (const [name, prop] of Object.entries(properties)) {
    const norm = stripSpaces(name);
    if (keywords.some(kw => norm === stripSpaces(kw))) return prop;
  }
  for (const [name, prop] of Object.entries(properties)) {
    if ((prop?.type === 'date' || prop?.type === 'formula') && keywords.some(kw => stripSpaces(name).includes(stripSpaces(kw).replace(/日$/, '')))) {
      return prop;
    }
  }
  return undefined;
}

// findDateProperty と同じ探索をして「プロパティ名」を返す。
// 書き戻すには名前が要るが、findDateProperty は値しか返さないため。
function findDatePropertyName(properties: Record<string, any>, keywords: string[]): string | null {
  for (const kw of keywords) {
    if (properties[kw] !== undefined) return kw;
  }
  for (const name of Object.keys(properties)) {
    const norm = stripSpaces(name);
    if (keywords.some((kw) => norm === stripSpaces(kw))) return name;
  }
  for (const [name, prop] of Object.entries(properties)) {
    if (
      (prop?.type === "date" || prop?.type === "formula") &&
      keywords.some((kw) => stripSpaces(name).includes(stripSpaces(kw).replace(/日$/, "")))
    ) {
      return name;
    }
  }
  return null;
}

// 案件詳細で編集する予定・実績日。キーは画面側と共有する識別子。
// aliases は進捗管理表で名前がぶれている項目に対応するため (parseProgressItem と同じ)。
const CASE_SCHEDULE_FIELDS: { key: string; label: string; aliases: string[] }[] = [
  { key: "tcStartDate", label: "TC開始予定日", aliases: ["TC開始予定日"] },
  { key: "tcDesignCompleteDate", label: "TC設計書完了予定日", aliases: ["TC設計書完了予定日"] },
  { key: "tcExecutionCompleteDate", label: "TC実施完了予定日", aliases: ["TC実施完了予定日"] },
  { key: "actualStartDate", label: "実際開始日", aliases: ["実際開始日", "実績開始日", "実際TC開始日", "TC実際開始日"] },
  { key: "actualDesignCompleteDate", label: "実際設計書完了日", aliases: ["実際設計書完了日", "実績設計書完了日", "実際TC設計書完了日", "TC実際設計書完了日"] },
  { key: "actualExecutionCompleteDate", label: "実際実施完了日", aliases: ["実際実施完了日", "実績実施完了日", "実際TC実施完了日", "TC実際実施完了日"] },
];

function parseProgressItem(page: any): ProgressItem {
  const properties = page?.properties ?? {};
  const childProjectIds = extractChildProjectIds(properties);
  return {
    id: page?.id ?? "",
    month: propertyToPlainText(properties["月次"]),
    projectName: propertyToPlainText(properties["案件名"]),
    status: propertyToPlainText(properties["状態"]),
    estimateTotal: propertyToPlainText(properties["見積総"]),
    actualTotal: propertyToPlainText(properties["実績総"]),
    developmentEffort: propertyToPlainText(properties["開発工数"]),
    tcStartDate: propertyToPlainText(findDateProperty(properties, ["TC開始予定日"])),
    tcDesignCompleteDate: propertyToPlainText(findDateProperty(properties, ["TC設計書完了予定日"])),
    tcExecutionCompleteDate: propertyToPlainText(findDateProperty(properties, ["TC実施完了予定日"])),
    testTotalCount: propertyToPlainText(properties["Test総件数"]),
    bugCount: propertyToPlainText(properties["NG数"]),
    testBlockedCount: propertyToPlainText(properties["Test不可"]),
    pendingConfirmCount: propertyToPlainText(properties["確認中件数"]),
    unexpectedNgCount: propertyToPlainText(properties["想定外NG数"]),
    japanCaseCount: propertyToPlainText(properties["日本側case数"]),
    japanBugCount: propertyToPlainText(properties["日本側NG数"]),
    designEstimate: propertyToPlainText(
      pickProperty(properties, ["工数見積(設計書)", "工数見積(設計書)", "工数見積(設計)", "工数見積(設計)"])
    ),
    implementationEstimate: propertyToPlainText(
      pickProperty(properties, ["工数見積(実装)", "工数見積(実装)"])
    ),
    executionEstimate: propertyToPlainText(
      pickProperty(properties, ["工数見積(実施)", "工数見積(実施)"])
    ),
    reviewEstimate: propertyToPlainText(
      pickProperty(properties, ["review見積工数", "Review見積工数", "レビュー見積工数", "review見積工数"])
    ),
    actualStartDate: propertyToPlainText(
      findDateProperty(properties, ["実際開始日", "実績開始日", "実際TC開始日", "TC実際開始日"])
    ),
    actualDesignCompleteDate: propertyToPlainText(
      findDateProperty(properties, ["実際設計書完了日", "実績設計書完了日", "実際TC設計書完了日", "TC実際設計書完了日"])
    ),
    actualExecutionCompleteDate: propertyToPlainText(
      findDateProperty(properties, ["実際実施完了日", "実績実施完了日", "実際TC実施完了日", "TC実際実施完了日"])
    ),
    system: propertyToPlainText(properties["System"]),
    assignee: peopleToEmails(pickProperty(properties, ["担当者", "担当"])) || propertyToPlainText(pickProperty(properties, ["担当者", "担当"])),
    manager: peopleToEmails(pickProperty(properties, ["管理者", "管理"])) || propertyToPlainText(pickProperty(properties, ["管理者", "管理"])),
    designActual: propertyToPlainText(pickProperty(properties, ["工数実績(設計書)", "工数実績(設計書) ", "工数実績(設計)"])),
    implActual: propertyToPlainText(pickProperty(properties, ["工数実績(実装)", "工数実績(実装) "])),
    execActual: propertyToPlainText(pickProperty(properties, ["工数実績(実施)", "工数実績(実施) "])),
    reviewActual: propertyToPlainText(pickProperty(properties, ["review実績工数", "Review実績工数", "レビュー実績工数"])),
    releaseDate: propertyToPlainText(findDateProperty(properties, ["本番日"])),
    verificationDate: propertyToPlainText(findDateProperty(properties, ["検証日"])),
    desiredCompleteDate: propertyToPlainText(findDateProperty(properties, ["完了希望日"])),
    comment: propertyToPlainText(pickProperty(properties, ["コメント", "comment"])),
    childProjectIds,
  };
}

function extractRelationIds(property: any): string[] {
  if (!property || property.type !== "relation" || !Array.isArray(property.relation)) return [];
  return property.relation
    .map((relation: any) => relation?.id)
    .filter((id: string | undefined): id is string => !!id);
}

function extractChildProjectIds(properties: Record<string, any>): string[] {
  const directProperty = properties["子案件"];
  if (directProperty) return extractRelationIds(directProperty);

  const fallbackEntry = Object.entries(properties).find(([name, value]) => {
    if (value?.type !== "relation") return false;
    const normalized = name.trim().toLowerCase();
    return normalized.includes("子案件") || normalized.includes("子级") || normalized.includes("sub");
  });
  if (!fallbackEntry) return [];
  return extractRelationIds(fallbackEntry[1]);
}

function isItemInArea(area: TestCenterArea, systemValue: string): boolean {
  const normalized = systemValue.trim().toLowerCase();
  const tokens = normalized
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  const includesToken = (value: string) => tokens.includes(value.toLowerCase());
  const matchesAny = (aliases: string[]) => aliases.some((alias) => normalized === alias || includesToken(alias));

  switch (area) {
    case "jmotto":
      return matchesAny(["jmottoポータル"]);
    case "univ":
      return matchesAny(["univ2"]);
    case "overseas":
      return matchesAny(["海外調書", "海外调书"]);
    case "credit":
      return matchesAny(["企業情報", "企業信用情報", "企业信用情报", "企业信息"]);
    case "jmotto-app":
      return matchesAny(["jmottoアプリ"]);
    case "univ-app":
      return matchesAny(["univアプリ", "univ アプリ"]);
    case "univ-contents":
      return matchesAny(["univcontents"]);
    case "nayose":
      return matchesAny(["名寄せアプリ", "名寄せ"]);
    case "gyoshu":
      return matchesAny(["業種別", "业种别"]);
    case "ros":
      return matchesAny(["与信ROS"]);
    case "meikancho":
      return matchesAny(["名館長クラウド", "名館長"]);
    case "credit-asp":
      return matchesAny(["与信ASP"]);
    case "cmdb":
      return matchesAny(["CMDB"]);
    default:
      return false;
  }
}

function toNotionNumberValue(rawValue: string, fieldName: string): number | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[^\d.-]/g, "");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${fieldName} must be a number`);
  }
  return parsed;
}

function buildUpdatableProperty(property: any, rawValue: string, fieldName: string): any {
  if (!property || typeof property !== "object") {
    throw new Error(`Notion property "${fieldName}" is missing`);
  }

  switch (property.type) {
    case "number":
      return { number: toNotionNumberValue(rawValue, fieldName) };
    case "rich_text": {
      const content = rawValue.trim();
      return { rich_text: content ? [{ type: "text", text: { content } }] : [] };
    }
    case "select": {
      const name = rawValue.trim();
      return { select: name ? { name } : null };
    }
    case "status": {
      const name = rawValue.trim();
      return { status: name ? { name } : null };
    }
    case "date": {
      const iso = toIsoDate(rawValue);
      if (rawValue.trim() && !iso) {
        throw new Error(`Notion property "${fieldName}" の日付形式が不正です: ${rawValue}`);
      }
      return { date: iso ? { start: iso } : null };
    }
    default:
      throw new Error(`Notion property "${fieldName}" type "${property.type}" is not writable by this tool`);
  }
}

async function fetchAllProgressItems(databaseId: string): Promise<ProgressItem[]> {
  const database = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) {
    throw new Error("No data source found in NOTION_PROGRESS_DATABASE_ID");
  }

  const items: ProgressItem[] = [];
  let hasMore = true;
  let nextCursor: string | undefined = undefined;

  while (hasMore) {
    const cursor = nextCursor;
    const response = await withNotionRetry("dataSources.query", () =>
      notion!.dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: cursor,
        page_size: 100,
      }),
    );

    for (const page of response.results) {
      items.push(parseProgressItem(page));
    }

    hasMore = response.has_more;
    nextCursor = response.next_cursor ?? undefined;
  }

  return items;
}

// 進捗DBの全件取得は test-center / overview / alerts / case-stats /
// bug-context / testcase-format-systems の6箇所から呼ばれ、1回あたり数秒かかる。
// 画面表示時にこれらが同時に走るため、短時間のメモリキャッシュと
// 実行中リクエストの共有でNotionへの往復を減らす。
// Vercel では warm なインスタンス単位で、インスタンス間では共有しない。
const PROGRESS_CACHE_TTL_MS = 60_000;
let progressCache: { databaseId: string; at: number; items: ProgressItem[] } | null = null;
let progressInFlight: { databaseId: string; promise: Promise<ProgressItem[]> } | null = null;

// 進捗DBへ書き込んだ直後にキャッシュを捨てる。
// これを忘れると、画面から保存した値が一覧の再取得で古い値に巻き戻り、
// 「保存できていない」ように見える。書き込み系ルートから必ず呼ぶこと。
function invalidateProgressCache(): void {
  progressCache = null;
}

let emailToUserIdCache: Map<string, string> | null = null;
let emailCacheAt = 0;

async function buildEmailToUserIdMap(): Promise<Map<string, string>> {
  const now = Date.now();
  if (emailToUserIdCache && now - emailCacheAt < PROGRESS_CACHE_TTL_MS) {
    return emailToUserIdCache;
  }

  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) return new Map();

  const database: any = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) return new Map();

  const map = new Map<string, string>();
  let hasMore = true;
  let cursor: string | undefined = undefined;

  while (hasMore) {
    const c = cursor;
    const response: any = await withNotionRetry("dataSources.query", () =>
      notion!.dataSources.query({ data_source_id: dataSourceId, start_cursor: c, page_size: 100 }),
    );
    for (const page of response?.results ?? []) {
      const props = page?.properties ?? {};
      for (const prop of Object.values(props) as any[]) {
        if (prop?.type !== "people" || !Array.isArray(prop.people)) continue;
        for (const p of prop.people) {
          const email = p?.person?.email;
          const id = p?.id;
          if (email && id) map.set(email, id);
        }
      }
    }
    hasMore = response?.has_more ?? false;
    cursor = response?.next_cursor ?? undefined;
  }

  emailToUserIdCache = map;
  emailCacheAt = now;
  return map;
}

async function resolveEmailsToNotionPeople(emails: string): Promise<{ id: string }[]> {
  const emailMap = await buildEmailToUserIdMap();
  const targets = emails.split(",").map((s) => s.trim()).filter(Boolean);
  const resolved = targets
    .map((email) => emailMap.get(email))
    .filter(Boolean)
    .map((id) => ({ id: id! }));
  if (resolved.length < targets.length) {
    const missing = targets.filter((e) => !emailMap.has(e));
    console.warn("resolveEmailsToNotionPeople: no user ID found for:", missing.join(", "));
  }
  return resolved;
}

async function queryAllProgressItems(databaseId: string, forceRefresh = false): Promise<ProgressItem[]> {
  if (!notion) return [];

  const now = Date.now();
  if (
    !forceRefresh &&
    progressCache &&
    progressCache.databaseId === databaseId &&
    now - progressCache.at < PROGRESS_CACHE_TTL_MS
  ) {
    return progressCache.items;
  }
  if (forceRefresh) {
    progressCache = null;
    progressInFlight = null;
  }
  // 同時に走った分は先行リクエストの結果を待つ (同じ問い合わせを重複させない)
  if (progressInFlight && progressInFlight.databaseId === databaseId) {
    return progressInFlight.promise;
  }

  const promise = fetchAllProgressItems(databaseId)
    .then((items) => {
      progressCache = { databaseId, at: Date.now(), items };
      return items;
    })
    .finally(() => {
      if (progressInFlight?.promise === promise) progressInFlight = null;
    });
  progressInFlight = { databaseId, promise };
  return promise;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// 一時的な失敗。時間をおけば成功しうるので再試行する。
const NOTION_RETRYABLE_CODES = new Set([
  "rate_limited",
  "notionhq_client_request_timeout",
  "service_unavailable",
  "internal_server_error",
  "conflict_error",
]);
// 恒久的な欠落。再試行しても変わらない (削除済み・権限が無い等)。
const NOTION_MISSING_CODES = new Set([
  "object_not_found",
  "validation_error",
  "unauthorized",
  "restricted_resource",
]);

function isRetryableNotionError(error: any): boolean {
  if (NOTION_RETRYABLE_CODES.has(error?.code)) return true;
  // ネットワーク断は Node 側のコードになる
  return ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"].includes(error?.code);
}

// Notion 呼び出しを指数バックオフで再試行する。
// 再試行しても駄目なものは握りつぶさず throw し、呼び出し元で失敗させる。
async function withNotionRetry<T>(label: string, fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      if (attempt >= maxRetries || !isRetryableNotionError(error)) throw error;
      const waitMs = 1000 * 2 ** attempt;
      console.warn(
        "Notion %s failed (%s). retry %d/%d in %dms",
        label, error?.code ?? "unknown", attempt + 1, maxRetries, waitMs,
      );
      await sleep(waitMs);
    }
  }
}

// Notion のレート制限(約3 req/s)を避けるため、ページ取得は少数ずつ直列化する。
// 一時的な失敗は withNotionRetry が再試行し、それでも駄目なら throw する。
async function retrievePageWithRetry(pageId: string): Promise<ProgressItem> {
  const page = await withNotionRetry("pages.retrieve", () =>
    notion!.pages.retrieve({ page_id: pageId }),
  );
  return parseProgressItem(page);
}

async function retrievePagesByIds(pageIds: string[]): Promise<ProgressItem[]> {
  if (!notion || pageIds.length === 0) return [];

  const uniquePageIds = Array.from(new Set(pageIds));
  const CONCURRENCY = 3; // 同時実行数を制限してレート制限を回避
  const results: ProgressItem[] = [];
  for (let i = 0; i < uniquePageIds.length; i += CONCURRENCY) {
    const chunk = uniquePageIds.slice(i, i + CONCURRENCY);
    const part = await Promise.all(
      chunk.map(async (id) => {
        try {
          return await retrievePageWithRetry(id);
        } catch (error: any) {
          // 削除済み・参照権限が無いページは一覧から除いてよい(恒久的な欠落)。
          // 一時的な失敗をここで握りつぶすと案件が黙って一覧から消えるため、
          // 区別できないものは上位へ投げてリクエストごと失敗させる。
          if (NOTION_MISSING_CODES.has(error?.code)) {
            console.warn("Skip unavailable Notion page %s (%s)", id, error.code);
            return null;
          }
          throw error;
        }
      }),
    );
    results.push(...part.filter((p): p is ProgressItem => !!p));
  }

  return results;
}

// ── History storage (Notion-backed) ───────────────────────────────────
// Stores TestCenter HTML history (plan / report PDFs). A child database
// named HISTORY_DB_NAME is created under NOTION_HISTORY_PARENT_PAGE_ID on
// first use. HTML body is split into <= 1900-char code blocks because
// each Notion rich_text segment is capped at 2000 chars.

const HISTORY_DB_NAME = "TestCenter History";
const HISTORY_CHUNK_SIZE = 1900;
const HISTORY_BLOCKS_PER_APPEND = 90; // Notion accepts up to 100 children per call
let cachedHistoryDatabaseId: string | null = null;

type HistoryEntry = {
  id: string;
  type: "plan" | "report";
  areaId: string;
  monthKey: string;
  title: string;
  savedAt: string; // ISO
};

type HistoryEntryWithBody = HistoryEntry & { htmlContent: string };

async function findChildDatabase(parentPageId: string, name: string): Promise<string | null> {
  if (!notion) return null;
  let cursor: string | undefined = undefined;
  do {
    const res: any = await notion.blocks.children.list({
      block_id: parentPageId,
      start_cursor: cursor,
      page_size: 100,
    });
    for (const block of res.results as any[]) {
      if (block.type === "child_database" && block.child_database?.title === name) {
        return block.id as string;
      }
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return null;
}

async function ensureHistoryDatabase(): Promise<string> {
  if (!notion) throw new Error("Notion client not configured");
  if (cachedHistoryDatabaseId) return cachedHistoryDatabaseId;

  const parentPageId = process.env.NOTION_HISTORY_PARENT_PAGE_ID;
  if (!parentPageId) {
    throw new Error("NOTION_HISTORY_PARENT_PAGE_ID is not set");
  }

  const existing = await findChildDatabase(parentPageId, HISTORY_DB_NAME);
  if (existing) {
    cachedHistoryDatabaseId = existing;
    return existing;
  }

  const created: any = await notion.databases.create({
    parent: { type: "page_id", page_id: parentPageId },
    title: [{ type: "text", text: { content: HISTORY_DB_NAME } }],
    initial_data_source: {
      properties: {
        title: { title: {} },
        type: {
          select: {
            options: [
              { name: "plan", color: "gray" },
              { name: "report", color: "blue" },
            ],
          },
        },
        areaId: { select: { options: [] } },
        monthKey: { rich_text: {} },
        entryId: { rich_text: {} },
        savedAt: { date: {} },
      },
    } as any,
  });

  cachedHistoryDatabaseId = created.id as string;
  return cachedHistoryDatabaseId!;
}

async function getHistoryDataSourceId(): Promise<string> {
  if (!notion) throw new Error("Notion client not configured");
  const dbId = await ensureHistoryDatabase();
  const database: any = await notion.databases.retrieve({ database_id: dbId });
  const dsId = database?.data_sources?.[0]?.id as string | undefined;
  if (!dsId) throw new Error("History database has no data source");
  return dsId;
}

function chunkHtml(html: string, size = HISTORY_CHUNK_SIZE): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < html.length; i += size) {
    chunks.push(html.slice(i, i + size));
  }
  return chunks.length > 0 ? chunks : [""];
}

function parseHistoryProps(page: any): HistoryEntry {
  const props = page?.properties ?? {};
  const titleArr = props.title?.title ?? [];
  const title = titleArr.map((t: any) => t.plain_text ?? "").join("");
  const typeVal = props.type?.select?.name === "report" ? "report" : "plan";
  const areaId = props.areaId?.select?.name ?? "";
  const monthArr = props.monthKey?.rich_text ?? [];
  const monthKey = monthArr.map((t: any) => t.plain_text ?? "").join("");
  const entryArr = props.entryId?.rich_text ?? [];
  const entryId = entryArr.map((t: any) => t.plain_text ?? "").join("");
  const savedAt = props.savedAt?.date?.start ?? new Date().toISOString();
  return {
    id: entryId || page.id,
    type: typeVal,
    areaId,
    monthKey,
    title,
    savedAt,
  };
}

async function readHistoryBody(pageId: string): Promise<string> {
  if (!notion) return "";
  let cursor: string | undefined = undefined;
  const parts: string[] = [];
  do {
    const res: any = await notion.blocks.children.list({
      block_id: pageId,
      start_cursor: cursor,
      page_size: 100,
    });
    for (const block of res.results as any[]) {
      if (block.type === "code") {
        const rt = block.code?.rich_text ?? [];
        for (const t of rt) parts.push(t.plain_text ?? "");
      }
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return parts.join("");
}

async function appendHtmlBlocks(pageId: string, html: string): Promise<void> {
  if (!notion) return;
  const chunks = chunkHtml(html);
  for (let i = 0; i < chunks.length; i += HISTORY_BLOCKS_PER_APPEND) {
    const batch = chunks.slice(i, i + HISTORY_BLOCKS_PER_APPEND).map((chunk) => ({
      object: "block" as const,
      type: "code" as const,
      code: {
        language: "html" as const,
        rich_text: [{ type: "text" as const, text: { content: chunk } }],
      },
    }));
    await notion.blocks.children.append({
      block_id: pageId,
      children: batch as any,
    });
  }
}

// Look up a Notion page in the history DB by our internal entry id (rich_text "entryId")
async function findHistoryPageByEntryId(entryId: string): Promise<string | null> {
  if (!notion) return null;
  const dsId = await getHistoryDataSourceId();
  const res: any = await notion.dataSources.query({
    data_source_id: dsId,
    filter: { property: "entryId", rich_text: { equals: entryId } } as any,
    page_size: 1,
  });
  const page = res.results?.[0];
  return page ? (page.id as string) : null;
}

// ── Routes ────────────────────────────────────────────────────────────

app.get("/api/pdf-status", (_req, res) => {
  const ready = !!(process.env.ADOBE_CLIENT_ID && process.env.ADOBE_CLIENT_SECRET);
  res.json({ ready, error: ready ? null : "Adobe API credentials not configured" });
});

app.get("/api/test-center", async (req, res) => {
  const area = req.query.area as TestCenterArea | undefined;
  const validAreas: TestCenterArea[] = ["jmotto", "univ", "overseas", "credit", "jmotto-app", "univ-app", "univ-contents", "nayose", "gyoshu", "ros", "meikancho", "credit-asp", "cmdb"];
  if (!area || !validAreas.includes(area)) {
    return res.status(400).json({ error: "Invalid area parameter" });
  }

  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_PROGRESS_DATABASE_ID",
    });
  }

  const forceRefresh = req.query.refresh === "true";

  try {
    const allItems = await queryAllProgressItems(databaseId, forceRefresh);
    const parentItems = allItems
      .filter((item) => isItemInArea(area, item.system))
      .filter((item) => item.childProjectIds.length > 0);

    // 子案件は同じ進捗DBの行なので、まず全件取得結果から id 引きし、
    // 見つからないものだけ個別取得する (resolveLeafCases と同じ方針)。
    // pages.retrieve の大量発行による遅延・レート制限を避ける。
    const childIds = Array.from(new Set(parentItems.flatMap((item) => item.childProjectIds)));
    const byId = new Map(allItems.map((it) => [it.id, it]));
    const childItems: ProgressItem[] = [];
    const missingChildIds: string[] = [];
    for (const id of childIds) {
      const found = byId.get(id);
      if (found) childItems.push(found);
      else missingChildIds.push(id);
    }
    if (missingChildIds.length > 0) {
      childItems.push(...(await retrievePagesByIds(missingChildIds)));
    }

    const areaItems = childItems
      .filter((item) => item.childProjectIds.length === 0)
      .map(({
        id,
        month,
        projectName,
        status,
        estimateTotal,
        actualTotal,
        developmentEffort,
        tcStartDate,
        tcDesignCompleteDate,
        tcExecutionCompleteDate,
        actualStartDate,
        actualDesignCompleteDate,
        actualExecutionCompleteDate,
        testTotalCount,
        bugCount,
        testBlockedCount,
        pendingConfirmCount,
        unexpectedNgCount,
        japanCaseCount,
        japanBugCount,
        designEstimate,
        implementationEstimate,
        executionEstimate,
        reviewEstimate,
        designActual,
        implActual,
        execActual,
        reviewActual,
        verificationDate,
      }) => ({
        id,
        month,
        projectName,
        status,
        estimateTotal,
        actualTotal,
        developmentEffort,
        tcStartDate,
        tcDesignCompleteDate,
        tcExecutionCompleteDate,
        actualStartDate,
        actualDesignCompleteDate,
        actualExecutionCompleteDate,
        testTotalCount,
        bugCount,
        testBlockedCount,
        pendingConfirmCount,
        unexpectedNgCount,
        japanCaseCount,
        japanBugCount,
        designEstimate,
        implementationEstimate,
        executionEstimate,
        reviewEstimate,
        // 詳細画面のリマインド「実績未記入」の判定用
        designActual,
        implActual,
        execActual,
        reviewActual,
        // 一覧の「検証リリース予定日」列 (進捗DBの 検証日)
        verificationDate,
      }));

    return res.json({ area, total: areaItems.length, items: areaItems });
  } catch (error) {
    console.error("Test center query error:", error);
    return res.status(500).json({ error: "Failed to query Notion progress database" });
  }
});

// 親案件のリレーションを辿り、エリア付きの「葉」案件(実データを持つ子案件)を解決する。
// overview と case-stats で共用。
async function resolveLeafCases(databaseId: string, forceRefresh = false): Promise<{ item: ProgressItem; areaId: TestCenterArea }[]> {
  const allAreas: TestCenterArea[] = ["jmotto", "univ", "overseas", "credit", "jmotto-app", "univ-app", "univ-contents", "nayose", "gyoshu", "ros", "meikancho", "credit-asp", "cmdb"];
  const allItems = await queryAllProgressItems(databaseId, forceRefresh);
  // 子案件は同じ進捗DBの行なので、全件取得結果から id 引きできる。
  // これにより pages.retrieve の大量発行(=レート制限/遅延)を回避する。
  const byId = new Map(allItems.map((it) => [it.id, it]));

  const childAreaMap = new Map<string, TestCenterArea>();
  for (const area of allAreas) {
    const parents = allItems.filter((item) => isItemInArea(area, item.system) && item.childProjectIds.length > 0);
    for (const parent of parents) {
      for (const childId of parent.childProjectIds) {
        if (!childAreaMap.has(childId)) childAreaMap.set(childId, area);
      }
    }
  }

  const childIds = Array.from(childAreaMap.keys());
  // まず全件結果から解決し、見つからない id のみ個別取得(フォールバック)
  const childItems: ProgressItem[] = [];
  const missingIds: string[] = [];
  for (const id of childIds) {
    const found = byId.get(id);
    if (found) childItems.push(found);
    else missingIds.push(id);
  }
  if (missingIds.length > 0) {
    childItems.push(...(await retrievePagesByIds(missingIds)));
  }

  return childItems
    .filter((item) => item.childProjectIds.length === 0)
    .map((item) => ({ item, areaId: childAreaMap.get(item.id) }))
    .filter((x): x is { item: ProgressItem; areaId: TestCenterArea } => !!x.areaId);
}

// ── 案件進捗アラート ──────────────────────────────────────────────────
// 進捗管理表の TC設計書完了予定日 / TC実施完了予定日 / 実際完了日 / 状態 から
// 「計画どおり進んでいるか」を判定する。
//
// 設計方針:
// - TC実施完了予定日 が無い案件は計画そのものが無い → 最優先で報せる
//   (計画書テンプレートの日程欄がこの日付から作られるため、空だと空欄の計画書が出る)
// - TC設計書完了予定日 が無いのは正常。設計書不要の案件があるため、
//   この日付の有無が「設計書フェーズを持つか」のスイッチになる
// - 完了判定は状態の「完了」グループを使う。名前のハードコードはしない
//   (STATUS_PALETTE が実データと乖離していた前例があるため)

type AlertLevel = "overdue" | "today" | "soon" | "missing" | "inconsistent";

interface CaseAlert {
  caseId: string;
  areaId: string;
  projectName: string;
  system: string;
  assignee: string;
  status: string;
  level: AlertLevel;
  /** 対象の里程標。missing/inconsistent では null */
  milestone: "design" | "execution" | null;
  plannedDate: string;
  /** overdue なら超過日数、soon/today なら残り営業日 */
  days: number | null;
  message: string;
  /** 過去の里程標が遅延して完了していた場合の補足 (例: 設計書 +3日) */
  note: string | null;
}

interface AlertsResult {
  planMissing: CaseAlert[];
  design: CaseAlert[];
  execution: CaseAlert[];
  inconsistent: CaseAlert[];
  /** 判定対象になった案件数 (完了・停止中・改善タスクを除いた数) */
  watched: number;
  /**
   * 状態の「完了」グループから読めた選択肢名。
   * 空の場合、完了した案件を除外できず矛盾チェックが誤検知の山になる。
   * 原因の切り分けができるよう画面まで返す。
   */
  completedStatuses: string[];
}

const ALERT_SOON_BUSINESS_DAYS = 3;

// "2026-09-15" / "2026/9/15" / "2026.9.15" → Date (ローカル 0時)。解析不能なら null
function parsePlanDate(raw: string): Date | null {
  const s = (raw ?? "").trim().slice(0, 10).replace(/[./]/g, "-");
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

// from から to までの営業日数 (土日を除く)。to が過去なら負。
// 祝日は考慮しない (データソースが無く、ハードコードすると必ず古くなるため)。
function businessDaysBetween(from: Date, to: Date): number {
  const a = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const b = new Date(to.getFullYear(), to.getMonth(), to.getDate());
  const sign = b >= a ? 1 : -1;
  const start = sign > 0 ? a : b;
  const end = sign > 0 ? b : a;
  let n = 0;
  const cur = new Date(start);
  while (cur < end) {
    cur.setDate(cur.getDate() + 1);
    const w = cur.getDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n * sign;
}

// 暦日の差 (超過日数の表示用。営業日ではなく実日数で見せる方が直感に合う)
function calendarDaysBetween(from: Date, to: Date): number {
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((b - a) / 86400000);
}

function toNum(raw: string): number | null {
  const n = Number((raw ?? "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) && (raw ?? "").trim() !== "" ? n : null;
}

// 残り見積工数が残り営業日を超えていれば、今のペースでは間に合わない。
// 工数が未入力の案件では判定しない (空欄を 0 と見なすと誤判定するため)。
function effortOverrun(
  estimate: string,
  actual: string,
  remainingBusinessDays: number,
): boolean {
  const est = toNum(estimate);
  if (est == null || est <= 0) return false;
  const act = toNum(actual) ?? 0;
  const remainingEffort = est - act;
  if (remainingEffort <= 0) return false;
  return remainingEffort > remainingBusinessDays;
}

/**
 * 案件1件を判定する。純関数 (today を渡すのでテスト可能)。
 * isComplete: 状態が「完了」グループかを返す関数
 */
function judgeCase(
  item: ProgressItem,
  areaId: string,
  isComplete: (status: string) => boolean,
  today: Date,
): CaseAlert[] {
  const out: CaseAlert[] = [];
  const base = {
    caseId: item.id,
    areaId,
    projectName: item.projectName,
    system: item.system,
    assignee: item.assignee,
    status: item.status,
  };

  const planDesign = parsePlanDate(item.tcDesignCompleteDate);
  const planExec = parsePlanDate(item.tcExecutionCompleteDate);
  const actualDesign = parsePlanDate(item.actualDesignCompleteDate);
  const actualExec = parsePlanDate(item.actualExecutionCompleteDate);
  const hasDesignPhase = !!planDesign;
  const statusComplete = isComplete(item.status);

  // 状態が完了グループなら案件は閉じている。実施完了日の有無は問わない。
  // 「テスト実施不要」のように、実施していないので日付が入らないまま
  // 正しく閉じる状態があるため、日付を条件にすると終了案件を延々と催促してしまう。
  if (statusComplete) {
    // 実施した形跡 (実際開始日 or Test総件数) があるのに完了日が無い場合だけ、
    // ガントチャートと統計がずれるのでデータ不備として報せる。
    // 形跡が無ければテスト実施不要などなので黙る。
    const ranTest = !!parsePlanDate(item.actualStartDate) || (toNum(item.testTotalCount) ?? 0) > 0;
    if (!actualExec && ranTest) {
      out.push({
        ...base, level: "inconsistent", milestone: null, plannedDate: "", days: null, note: null,
        message: "状態は完了ですが実際実施完了日が未入力です。完了日を入力してください",
      });
    }
    // 閉じた案件でも、設計書フェーズがあるのに完了日が抜けているとガントの
    // 実績バーが欠けるので報せる (D と同じ判定)
    if (hasDesignPhase && !actualDesign && actualExec) {
      out.push({
        ...base, level: "inconsistent", milestone: null, plannedDate: "", days: null, note: null,
        message: "実際設計書完了日が未入力のまま実施完了日が入っています。設計書完了日を確認してください",
      });
    }
    return out;
  }

  // ── データ矛盾 (要確認) ──
  // A: 実施完了日があるのに状態が完了グループでない
  if (actualExec && !statusComplete) {
    out.push({
      ...base, level: "inconsistent", milestone: null, plannedDate: "", days: null, note: null,
      message: `実施完了日が入っていますが状態が「${item.status}」です。状態を確認してください`,
    });
  }
  // C: 設計書完了日があるのに状態が未開始
  if (actualDesign && item.status.trim() === "未開始") {
    out.push({
      ...base, level: "inconsistent", milestone: null, plannedDate: "", days: null, note: null,
      message: "設計書完了日が入っていますが状態が「未開始」です。状態を確認してください",
    });
  }
  // D: 設計書フェーズがあるのに、設計書完了日を飛ばして実施完了日が入っている
  if (hasDesignPhase && !actualDesign && actualExec) {
    out.push({
      ...base, level: "inconsistent", milestone: null, plannedDate: "", days: null, note: null,
      message: "実際設計書完了日が未入力のまま実施完了日が入っています。設計書完了日を確認してください",
    });
  }
  // E: 設計書フェーズがあり実装実施中なのに設計書完了日が空 (入力漏れの可能性)
  if (hasDesignPhase && !actualDesign && item.status.trim() === "実装実施中") {
    out.push({
      ...base, level: "inconsistent", milestone: null, plannedDate: "", days: null, note: null,
      message: "実装実施中ですが実際設計書完了日が未入力です。入力漏れがないか確認してください",
    });
  }

  // ── 計画未登録 ──
  // 実施完了予定日が無いと遅延判定ができず、計画書の日程欄も空欄になる
  if (!planExec) {
    out.push({
      ...base, level: "missing", milestone: null, plannedDate: "", days: null, note: null,
      message: "実施完了予定日が記入されていませんので、計画を登録してください",
    });
    return out; // 期限判定はできない
  }

  // 過去の里程標が遅れて終わっていた場合の補足
  const designNote =
    planDesign && actualDesign && actualDesign > planDesign
      ? `設計書 +${calendarDaysBetween(planDesign, actualDesign)}日`
      : null;

  // ── 里程標ごとの期限判定 ──
  const judgeMilestone = (
    milestone: "design" | "execution",
    plan: Date,
    planRaw: string,
    estimate: string,
    actual: string,
  ): CaseAlert | null => {
    const remaining = businessDaysBetween(today, plan);
    const label = milestone === "design" ? "設計書" : "実施";
    if (remaining < 0) {
      const over = calendarDaysBetween(plan, today); // 予定日から今日までの実日数
      return {
        ...base, level: "overdue", milestone, plannedDate: planRaw, days: over, note: designNote,
        message: `${label}の予定日を ${over}日 超過しています`,
      };
    }
    if (remaining === 0) {
      return {
        ...base, level: "today", milestone, plannedDate: planRaw, days: 0, note: designNote,
        message: `${label}の予定日は今日です`,
      };
    }
    if (remaining <= ALERT_SOON_BUSINESS_DAYS) {
      return {
        ...base, level: "soon", milestone, plannedDate: planRaw, days: remaining, note: designNote,
        message: `${label}の予定日まで残り ${remaining}営業日です`,
      };
    }
    if (effortOverrun(estimate, actual, remaining)) {
      return {
        ...base, level: "soon", milestone, plannedDate: planRaw, days: remaining, note: designNote,
        message: `残り ${remaining}営業日に対して見積工数が残っています。今のペースでは間に合いません`,
      };
    }
    return null;
  };

  // 設計書: 予定日があり、まだ完了していない案件だけ
  if (hasDesignPhase && planDesign && !actualDesign) {
    const a = judgeMilestone("design", planDesign, item.tcDesignCompleteDate, item.designEstimate, item.designActual);
    if (a) out.push(a);
  }
  // 実施: まだ完了していない案件だけ。設計書の状況とは独立に判定する
  if (!actualExec) {
    const a = judgeMilestone("execution", planExec, item.tcExecutionCompleteDate, item.executionEstimate, item.execActual);
    if (a) out.push(a);
  }

  return out;
}

// 状態(status プロパティ)の「完了」グループに属する選択肢名を集める。
// Notion のグループ名は UI の表示言語に関係なく To-do / In progress / Complete。
// 名前をハードコードしないので、新しい状態を完了グループに入れれば自動で効く。
async function loadCompletedStatusNames(databaseId: string): Promise<Set<string>> {
  const done = new Set<string>();
  if (!notion) return done;
  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) return done;
  const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
  const prop = ds?.properties?.["状態"];
  if (!prop || prop.type !== "status") return done;
  const options: any[] = prop.status?.options ?? [];
  const groups: any[] = prop.status?.groups ?? [];
  const nameById = new Map<string, string>(options.map((o) => [o.id, o.name]));
  const completeGroup =
    groups.find((g) => String(g?.name ?? "").toLowerCase() === "complete") ??
    // 表示名で入ってくる場合の保険。見つからなければ最後のグループを完了とみなす
    groups.find((g) => ["完了", "已完成", "完成"].includes(String(g?.name ?? ""))) ??
    groups[groups.length - 1];
  for (const id of completeGroup?.option_ids ?? []) {
    const name = nameById.get(id);
    if (name) done.add(name);
  }
  return done;
}

// 案件進捗アラート: 全エリアの子案件を対象に「計画どおりか」を判定する。
// 月次セレクタには従わない (先月から遅れている案件こそ見せたいため)。
app.get("/api/test-center/alerts", async (_req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_PROGRESS_DATABASE_ID",
    });
  }

  try {
    const [leaves, doneStatuses] = await Promise.all([
      resolveLeafCases(databaseId),
      loadCompletedStatusNames(databaseId),
    ]);
    const isComplete = (status: string) => doneStatuses.has((status ?? "").trim());

    const result: AlertsResult = {
      planMissing: [], design: [], execution: [], inconsistent: [], watched: 0,
      completedStatuses: Array.from(doneStatuses),
    };
    const today = new Date();

    for (const { item, areaId } of leaves) {
      // 改善タスクは対象外。エリアの許可リストで親は弾かれるが、
      // 正常なエリアの下に改善の子案件がぶら下がっている場合の保険。
      if (item.system.includes("改善")) continue;
      // 停止中は対象外
      if (item.status.trim() === "停止中") continue;

      // 完了した案件は監視対象に数えない。ただし judgeCase は通す
      // (完了扱いなのに実施完了日が無いケースだけ拾うため)
      if (!isComplete(item.status)) result.watched++;
      for (const a of judgeCase(item, areaId, isComplete, today)) {
        if (a.level === "missing") result.planMissing.push(a);
        else if (a.level === "inconsistent") result.inconsistent.push(a);
        else if (a.milestone === "design") result.design.push(a);
        else result.execution.push(a);
      }
    }

    // 遅延が長いものを先頭に。次に今日が期限、そのあと残り営業日の少ない順
    const rank = (a: CaseAlert) => (a.level === "overdue" ? 0 : a.level === "today" ? 1 : 2);
    const sortAlerts = (list: CaseAlert[]) =>
      list.sort((x, y) =>
        rank(x) - rank(y) ||
        (x.level === "overdue" ? (y.days ?? 0) - (x.days ?? 0) : (x.days ?? 0) - (y.days ?? 0)));
    sortAlerts(result.design);
    sortAlerts(result.execution);

    return res.json(result);
  } catch (error) {
    console.error("Test center alerts error:", error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to build progress alerts",
    });
  }
});

app.get("/api/test-center/overview", async (req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_PROGRESS_DATABASE_ID",
    });
  }
  const forceRefresh = req.query.refresh === "true";

  try {
    const leaves = await resolveLeafCases(databaseId, forceRefresh);

    const achMap = new Map<string, AchievementItem>();
    const achievementDbId = process.env.NOTION_ACHIEVEMENT_DATABASE_ID;
    if (achievementDbId) {
      try {
        const achItems = await queryAllAchievementItems(achievementDbId);
        for (const ach of achItems) {
          for (const caseId of ach.relatedCaseIds) {
            if (!achMap.has(caseId)) achMap.set(caseId, ach);
          }
        }
      } catch (e) {
        console.error("overview achievement join failed:", e);
      }
    }

    const overviewItems = leaves.map(({ item, areaId }) => {
      const ach = achMap.get(item.id);
      return {
        id: item.id,
        areaId,
        month: item.month,
        status: item.status,
        projectName: item.projectName,
        bugCount: item.bugCount,
        testTotalCount: item.testTotalCount,
        estimateTotal: item.estimateTotal,
        actualTotal: item.actualTotal,
        unexpectedNgCount: item.unexpectedNgCount,
        japanNgCount: ach?.japanNgCount ?? "",
        tcNgCount: ach?.tcNgCount ?? "",
      };
    });
    return res.json({ items: overviewItems, total: overviewItems.length });
  } catch (error) {
    console.error("Test center overview error:", error);
    return res.status(500).json({ error: "Failed to query Notion progress overview" });
  }
});

// 案件別統計: 葉案件 + 実績表(関連案件 relation で 1:1 join)
app.get("/api/test-center/case-stats", async (req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_PROGRESS_DATABASE_ID",
    });
  }
  const forceRefresh = req.query.refresh === "true";

  try {
    const leaves = await resolveLeafCases(databaseId, forceRefresh);

    // 実績表を case id で引ける map に (関連案件 relation, 1:1 想定)
    const achMap = new Map<string, AchievementItem>();
    const achievementDbId = process.env.NOTION_ACHIEVEMENT_DATABASE_ID;
    if (achievementDbId) {
      try {
        const achItems = await queryAllAchievementItems(achievementDbId);
        for (const ach of achItems) {
          for (const caseId of ach.relatedCaseIds) {
            if (!achMap.has(caseId)) achMap.set(caseId, ach);
          }
        }
      } catch (e) {
        console.error("case-stats achievement join failed:", e);
      }
    }

    const items = leaves.map(({ item, areaId }) => {
      const ach = achMap.get(item.id);
      return {
        id: item.id,
        areaId,
        month: item.month,
        projectName: item.projectName,
        status: item.status,
        system: item.system,
        assignee: item.assignee,
        manager: item.manager,
        estimateTotal: item.estimateTotal,
        actualTotal: item.actualTotal,
        developmentEffort: item.developmentEffort,
        testTotalCount: item.testTotalCount,
        bugCount: item.bugCount,
        testBlockedCount: item.testBlockedCount,
        pendingConfirmCount: item.pendingConfirmCount,
        unexpectedNgCount: item.unexpectedNgCount,
        designActual: item.designActual,
        implActual: item.implActual,
        execActual: item.execActual,
        reviewActual: item.reviewActual,
        comment: ach?.comment ?? "", // 備考 = 実績表のコメント
        commentId: ach?.id ?? "", // コメント更新先 = 実績表ページID (無ければ編集不可)
        // 実績表 join (無ければ空文字)
        expectedCase: ach?.expectedCase ?? "",
        expectedNg: ach?.expectedNg ?? "",
        japanNgCount: ach?.japanNgCount ?? "",
        japanTestCount: ach?.japanTestCount ?? "",
        tcNgCount: ach?.tcNgCount ?? "",
      };
    });

    return res.json({ items, total: items.length });
  } catch (error) {
    console.error("Case stats error:", error);
    return res.status(500).json({ error: "Failed to query Notion case stats" });
  }
});

// 案件一覧の備考(実績表「コメント」)を更新。id = 実績表ページID
app.post("/api/test-center/achievement/:id/comment", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const comment = String((req.body ?? {}).comment ?? "");
  try {
    const page = await notion.pages.retrieve({ page_id: req.params.id });
    const properties = (page as any)?.properties ?? {};
    const next = { ["コメント"]: buildUpdatableProperty(properties["コメント"], comment, "コメント") };
    await notion.pages.update({ page_id: req.params.id, properties: next });
    return res.json({ success: true });
  } catch (error) {
    console.error("Achievement comment update error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "Failed to update comment" });
  }
});

// ── BUG流出 (NOTION_BUGLEAK_DATABASE_ID) ────────────────────────────────
// サービス=システム、責任(checkbox)=テストセンター関連、案件別(YYYYMM)=期間
type BugLeakItem = {
  id: string;
  system: string;
  responsible: boolean;
  caseMonth: string;
  cmdb: string;
  feature: string;
  defect: string;
  process: string;
  category: string;
  cause: string;
  releaseTime: string;
  tcResult: string;
  status: string;
  improvable: string;
  checklist: string;
  checklistIds: string[];
};

function parseBugLeakItem(page: any): BugLeakItem {
  const p = page?.properties ?? {};
  const resp = p["責任"];
  const clProp = p["チェックリスト"];
  const checklistIds = clProp?.type === "relation"
    ? (clProp.relation ?? []).map((r: any) => r.id as string)
    : [];
  return {
    id: page?.id ?? "",
    system: propertyToPlainText(p["サービス"]),
    responsible: resp?.type === "checkbox" ? !!resp.checkbox : false,
    caseMonth: propertyToPlainText(p["案件別"]),
    cmdb: propertyToPlainText(p["CMDB番号"]),
    feature: propertyToPlainText(p["機能(画面)名"]),
    defect: propertyToPlainText(p["障害内容"]),
    process: propertyToPlainText(p["指摘工程"]),
    category: propertyToPlainText(p["指摘分類"]),
    cause: propertyToPlainText(pickProperty(p, ["原因区分 （要件定義、設計、実装）", "原因区分（要件定義、設計、実装）", "原因区分"])),
    releaseTime: propertyToPlainText(p["リリース時期"]),
    tcResult: propertyToPlainText(p["TestCenter確認結果"]),
    status: propertyToPlainText(p["状態"]),
    improvable: propertyToPlainText(p["改善可/不可"]),
    checklist: clProp?.type === "relation" ? "" : propertyToPlainText(clProp),
    checklistIds,
  };
}

// 画面の項目名 → Notion のプロパティ名。読み取り (parseBugLeakItem) と対で管理する。
// 原因区分は表によって見出しが違うため候補を並べ、実在する方を使う
const BUGLEAK_FIELDS: { key: string; names: string[] }[] = [
  { key: "system", names: ["サービス"] },
  { key: "caseMonth", names: ["案件別"] },
  { key: "cmdb", names: ["CMDB番号"] },
  { key: "feature", names: ["機能(画面)名"] },
  { key: "defect", names: ["障害内容"] },
  { key: "process", names: ["指摘工程"] },
  { key: "category", names: ["指摘分類"] },
  { key: "cause", names: ["原因区分 （要件定義、設計、実装）", "原因区分（要件定義、設計、実装）", "原因区分"] },
  { key: "releaseTime", names: ["リリース時期"] },
  { key: "tcResult", names: ["TestCenter確認結果"] },
  { key: "status", names: ["状態"] },
  { key: "improvable", names: ["改善可/不可"] },
  { key: "checklist", names: ["チェックリスト"] },
  { key: "responsible", names: ["責任"] },
];

function pickSchemaName(schema: Record<string, any>, names: string[]): string | null {
  for (const n of names) if (schema[n]) return n;
  return null;
}

async function resolveBugLeakDataSource(databaseId: string): Promise<string> {
  const database = await notion!.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) throw new Error("No data source found in NOTION_BUGLEAK_DATABASE_ID");
  return dataSourceId;
}

// 画面に「どの項目がどんな入力欄か」を伝える。選択肢を渡さないと、
// 表に無い値を送って Notion が新しい選択肢を作ってしまう
async function getBugLeakFields(
  databaseId: string,
): Promise<Record<string, { type: string; options: string[]; writable: boolean }>> {
  const dataSourceId = await resolveBugLeakDataSource(databaseId);
  const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
  const schema: Record<string, any> = ds?.properties ?? {};
  const out: Record<string, { type: string; options: string[]; writable: boolean }> = {};
  for (const f of BUGLEAK_FIELDS) {
    const name = pickSchemaName(schema, f.names);
    if (!name) {
      out[f.key] = { type: "missing", options: [], writable: false };
      continue;
    }
    const prop = schema[name];
    const opts: string[] =
      prop.type === "select" ? (prop.select?.options ?? []).map((o: any) => o.name)
      : prop.type === "status" ? (prop.status?.options ?? []).map((o: any) => o.name)
      : prop.type === "multi_select" ? (prop.multi_select?.options ?? []).map((o: any) => o.name)
      : [];
    // 書けるかは buildBugProperty が実際に値を作れるかで判断する。
    // rollup / formula / created_by などはここで false になる
    out[f.key] = {
      type: prop.type,
      options: opts,
      writable: buildBugProperty(prop, "") !== null,
    };
  }
  return out;
}

async function queryAllBugLeakItems(databaseId: string): Promise<BugLeakItem[]> {
  if (!notion) return [];
  const dataSourceId = await resolveBugLeakDataSource(databaseId);
  const pages: any[] = [];
  let hasMore = true;
  let cursor: string | undefined = undefined;
  while (hasMore) {
    const r: any = await notion.dataSources.query({
      data_source_id: dataSourceId,
      start_cursor: cursor,
      page_size: 100,
    });
    pages.push(...r.results);
    hasMore = r.has_more;
    cursor = r.next_cursor ?? undefined;
  }
  return pages.map(parseBugLeakItem);
}

// 案件一覧の品質下部「BUG流出」集計。year 必須、month 省略時は通年。
app.get("/api/test-center/bug-leak", async (req, res) => {
  const databaseId = process.env.NOTION_BUGLEAK_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_BUGLEAK_DATABASE_ID",
    });
  }
  const year = req.query.year ? Number(req.query.year) : null;
  const month = req.query.month ? Number(req.query.month) : null;
  const showAll = req.query.all === "true";
  try {
    const items = await queryAllBugLeakItems(databaseId);
    const filtered = showAll && year === null && month === null ? items : items.filter((it) => {
      const m = (it.caseMonth || "").match(/^(\d{4})(\d{2})$/);
      if (!m) return false;
      if (year !== null && Number(m[1]) !== year) return false;
      if (month !== null && Number(m[2]) !== month) return false;
      return true;
    });
    const total = filtered.length;
    const tcRelated = filtered.filter((it) => it.responsible).length;
    const bySystemMap = new Map<string, number>();
    for (const it of filtered) {
      const s = it.system || "(未設定)";
      bySystemMap.set(s, (bySystemMap.get(s) ?? 0) + 1);
    }
    const bySystem = Array.from(bySystemMap.entries())
      .map(([system, count]) => ({ system, count }))
      .sort((a, b) => b.count - a.count);
    // 詳細ダイアログの入力欄をプロパティ型に合わせるために一緒に返す。
    // ここで落ちても一覧は出したいので、取れなければ空で返す
    const fields = await getBugLeakFields(databaseId).catch((e) => {
      console.error("Bug-leak schema error:", e);
      return {};
    });
    return res.json({ total, tcRelated, bySystem, items: filtered, fields });
  } catch (error) {
    console.error("Bug-leak query error:", error);
    return res.status(500).json({ error: "Failed to query Notion bug-leak database" });
  }
});

// インシデント1件を更新する。送られてきた項目だけ書き換える
app.post("/api/test-center/bug-leak/:id/update", async (req, res) => {
  const databaseId = process.env.NOTION_BUGLEAK_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_BUGLEAK_DATABASE_ID",
    });
  }
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  const body = (req.body ?? {}) as Record<string, unknown>;

  try {
    const dataSourceId = await resolveBugLeakDataSource(databaseId);
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const schema: Record<string, any> = ds?.properties ?? {};

    const props: Record<string, any> = {};
    const skipped: string[] = [];
    for (const f of BUGLEAK_FIELDS) {
      if (!(f.key in body)) continue;   // 触っていない項目は残す
      const name = pickSchemaName(schema, f.names);
      if (!name) {
        skipped.push(f.names[0]);
        continue;
      }
      const raw = body[f.key];
      const value = typeof raw === "boolean" ? String(raw) : String(raw ?? "");
      const built = buildBugProperty(schema[name], value);
      if (built === null) {
        // rollup / formula など書けない型
        skipped.push(name);
        continue;
      }
      props[name] = built;
    }

    if (Object.keys(props).length === 0) {
      return res.status(400).json({ error: "更新できる項目がありません", skipped });
    }
    await notion.pages.update({ page_id: pageId, properties: props } as any);
    return res.json({ ok: true, updated: Object.keys(props), skipped });
  } catch (error) {
    console.error("Bug-leak update error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "更新に失敗しました",
    });
  }
});

// ── Monthly report (実績表 data source) ─────────────────────────────────
// Queries the 実績表 Notion DB (NOTION_ACHIEVEMENT_DATABASE_ID) filtered by
// year + month + selected systems. 年度 / 月次 are formula(number) fields.

type AchievementItem = {
  id: string;
  system: string;
  year: number | null;
  month: number | null;
  cmdb: string;
  content: string;
  testType: string;
  testCount: string;
  validNg: string;
  japanNgCount: string;
  expectedCase: string;
  expectedNg: string;
  planEffort: string;
  actualEffort: string;
  idealCaseDiff: string;
  idealNgDiff: string;
  execTestCount: string;
  efficiency: string;
  tcNgCount: string;
  japanTestCount: string;
  comment: string;
  relatedCaseIds: string[];
  comments: string[];
};

function parseAchievementItem(page: any): AchievementItem {
  const p = page?.properties ?? {};
  const yearText = propertyToPlainText(p["年度"]);
  const monthText = propertyToPlainText(p["月次"]);
  return {
    id: page?.id ?? "",
    system: propertyToPlainText(p["システム"]),
    year: yearText ? Number(yearText) : null,
    month: monthText ? Number(monthText) : null,
    cmdb: propertyToPlainText(p["CMDB"]),
    content: propertyToPlainText(p["テスト内容"]),
    testType: propertyToPlainText(p["テスト種類"]),
    testCount: propertyToPlainText(p["TCテスト件数"]),
    validNg: propertyToPlainText(p["有効NG数"]),
    japanNgCount: propertyToPlainText(p["日本実施テストNG件数"]),
    expectedCase: propertyToPlainText(p["想定ケース数"]),
    expectedNg: propertyToPlainText(p["想定NG数"]),
    planEffort: propertyToPlainText(p["テスト予定工数(人日)"]),
    actualEffort: propertyToPlainText(p["テスト実績工数(人日)"]),
    idealCaseDiff: propertyToPlainText(p["理想ケース差10以上はNG"]),
    idealNgDiff: propertyToPlainText(p["理想NG差1以上はNG"]),
    execTestCount: propertyToPlainText(p["実施テスト件数0以下はNG"]),
    efficiency: propertyToPlainText(p["テストケース数/1人日"]),
    tcNgCount: propertyToPlainText(pickProperty(p, ["TCNG数", "TC NG数", "TCNG件数"])),
    japanTestCount: propertyToPlainText(pickProperty(p, ["日本実施テスト件数", "日本テスト件数"])),
    comment: propertyToPlainText(p["コメント"]),
    relatedCaseIds: extractRelationIds(pickProperty(p, ["関連案件", "関連案件（案件）", "案件"])),
    comments: [],
  };
}

async function queryAllAchievementItems(databaseId: string): Promise<AchievementItem[]> {
  if (!notion) return [];

  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) {
    throw new Error("No data source found in NOTION_ACHIEVEMENT_DATABASE_ID");
  }

  const items: AchievementItem[] = [];
  let hasMore = true;
  let nextCursor: string | undefined = undefined;

  while (hasMore) {
    const response = await notion.dataSources.query({
      data_source_id: dataSourceId,
      start_cursor: nextCursor,
      page_size: 100,
    });
    for (const page of response.results) {
      items.push(parseAchievementItem(page));
    }
    hasMore = response.has_more;
    nextCursor = response.next_cursor ?? undefined;
  }

  return items;
}

// ── Bug list (全体バグ一覧表 data source) ───────────────────────────────
// NOTION_BUG_DATABASE_ID の「全体バグ一覧表」を取得。システム/月次は rollup、
// テスト案件名は relation（リレーション先のタイトルを解決）、担当者は実施者(テキスト)。

type BugItem = {
  id: string;
  no: string;
  system: string;
  module: string;
  priority: string;
  testCaseName: string;
  bugDesc: string;
  judgment: string;
  status: string;
  execDate: string;
  assignee: string;
  month: string;
  reproSteps: string;
  expectedResult: string;
  actualResult: string;
  remarks: string;
  caseNumber: string;
  browserVersion: string;
  appVersion: string;
  // テスト案件名 relation の先頭 (編集で案件を変えるときの現在値)
  caseId: string;
};

function rollupToText(prop: any): string {
  if (!prop || prop.type !== "rollup") return "";
  const arr = prop.rollup?.array ?? [];
  const parts: string[] = [];
  for (const el of arr) {
    if (el.type === "multi_select") parts.push(...(el.multi_select ?? []).map((o: any) => o?.name).filter(Boolean));
    else if (el.type === "select") parts.push(el.select?.name ?? "");
    else if (el.type === "status") parts.push(el.status?.name ?? "");
    else if (el.type === "number") parts.push(el.number == null ? "" : String(el.number));
    else if (el.type === "rich_text") parts.push(richTextToPlainText(el.rich_text));
    else if (el.type === "title") parts.push(richTextToPlainText(el.title));
    else if (el.type === "formula") {
      const f = el.formula;
      if (f?.type === "string") parts.push(f.string ?? "");
      else if (f?.type === "number") parts.push(f.number == null ? "" : String(f.number));
    }
  }
  return parts.filter(Boolean).join(", ");
}

function createdByName(prop: any): string {
  if (!prop || prop.type !== "created_by") return "";
  return prop.created_by?.name ?? "";
}

function parseBugItem(page: any, relMap: Map<string, string>): BugItem {
  const p = page?.properties ?? {};
  const relIds: string[] = (p["テスト案件名"]?.relation ?? []).map((r: any) => r.id);
  const testCaseName = relIds.map((rid) => relMap.get(rid) ?? "").filter(Boolean).join(", ");
  return {
    id: page?.id ?? "",
    no: propertyToPlainText(p["No"]),
    system: rollupToText(p["システム"]),
    module: propertyToPlainText(p["モジュール"]),
    priority: propertyToPlainText(p["優先度"]),
    testCaseName,
    bugDesc: propertyToPlainText(p["Bug説明"]),
    judgment: propertyToPlainText(p["判定"]),
    status: propertyToPlainText(p["ステータス"]),
    execDate: propertyToPlainText(p["実施日"]),
    // 実施者 はテキスト型。以前は created_by で API integration 名しか
    // 入らなかった。型を戻した表が残っていても読めるよう両方見る
    assignee: createdByName(p["実施者"]) || propertyToPlainText(p["実施者"]),
    month: rollupToText(p["月次"]),
    reproSteps: propertyToPlainText(p["再現ステップ"]),
    expectedResult: propertyToPlainText(p["予定結果"]),
    actualResult: propertyToPlainText(p["実際結果"]),
    remarks: propertyToPlainText(p["備考"]),
    caseNumber: propertyToPlainText(p["ケース番号"]),
    browserVersion: propertyToPlainText(p["ブラウザ / バージョン"]),
    appVersion: propertyToPlainText(p["アプリバージョン"]),
    caseId: relIds[0] ?? "",
  };
}

const BUG_CACHE_TTL_MS = 60_000;
let bugCache: { databaseId: string; at: number; items: BugItem[] } | null = null;
let bugInFlight: { databaseId: string; promise: Promise<BugItem[]> } | null = null;

function invalidateBugCache(): void {
  bugCache = null;
}

async function fetchAllBugItems(databaseId: string): Promise<BugItem[]> {
  if (!notion) return [];

  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) {
    throw new Error("No data source found in NOTION_BUG_DATABASE_ID");
  }

  const pages: any[] = [];
  let hasMore = true;
  let cursor: string | undefined = undefined;
  while (hasMore) {
    const r: any = await notion.dataSources.query({
      data_source_id: dataSourceId,
      start_cursor: cursor,
      page_size: 100,
    });
    pages.push(...r.results);
    hasMore = r.has_more;
    cursor = r.next_cursor ?? undefined;
  }

  // テスト案件名(relation) のタイトルを重複排除して解決
  const relIds = new Set<string>();
  for (const pg of pages) {
    for (const r of pg.properties?.["テスト案件名"]?.relation ?? []) relIds.add(r.id);
  }
  const relMap = new Map<string, string>();
  await Promise.all(
    Array.from(relIds).map(async (rid) => {
      try {
        const rp: any = await notion!.pages.retrieve({ page_id: rid });
        const titleProp: any = Object.values(rp.properties ?? {}).find((v: any) => v.type === "title");
        relMap.set(rid, richTextToPlainText(titleProp?.title));
      } catch {
        relMap.set(rid, "");
      }
    })
  );

  return pages.map((pg) => parseBugItem(pg, relMap));
}

async function queryAllBugItems(databaseId: string, forceRefresh = false): Promise<BugItem[]> {
  if (!notion) return [];

  const now = Date.now();
  if (
    !forceRefresh &&
    bugCache &&
    bugCache.databaseId === databaseId &&
    now - bugCache.at < BUG_CACHE_TTL_MS
  ) {
    return bugCache.items;
  }
  if (forceRefresh) {
    bugCache = null;
    bugInFlight = null;
  }
  if (bugInFlight && bugInFlight.databaseId === databaseId) {
    return bugInFlight.promise;
  }

  const promise = fetchAllBugItems(databaseId)
    .then((items) => {
      bugCache = { databaseId, at: Date.now(), items };
      return items;
    })
    .finally(() => {
      if (bugInFlight?.promise === promise) bugInFlight = null;
    });
  bugInFlight = { databaseId, promise };
  return promise;
}

// 特定案件(caseId=進捗管理ページID)に紐づくバグのみを relation フィルタで取得。
// 前端では「テスト案件名」列を表示しないため relation タイトルは解決しない(軽量化)。
async function queryBugsByCaseId(databaseId: string, caseId: string): Promise<BugItem[]> {
  if (!notion) return [];
  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) {
    throw new Error("No data source found in NOTION_BUG_DATABASE_ID");
  }
  const pages: any[] = [];
  let hasMore = true;
  let cursor: string | undefined = undefined;
  while (hasMore) {
    const r: any = await notion.dataSources.query({
      data_source_id: dataSourceId,
      filter: { property: "テスト案件名", relation: { contains: caseId } } as any,
      start_cursor: cursor,
      page_size: 100,
    });
    pages.push(...r.results);
    hasMore = r.has_more;
    cursor = r.next_cursor ?? undefined;
  }
  const emptyRelMap = new Map<string, string>();
  return pages.map((pg) => parseBugItem(pg, emptyRelMap));
}

// バグDBの 判定/ステータス/優先度 の選択肢を取得 (編集用ドロップダウン)
async function getBugFieldOptions(
  databaseId: string
): Promise<{ judgment: string[]; status: string[]; priority: string[] }> {
  const empty = { judgment: [], status: [], priority: [] };
  if (!notion) return empty;
  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) return empty;
  const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
  const props = ds?.properties ?? {};
  const opts = (name: string): string[] => {
    const p = props[name];
    if (!p) return [];
    if (p.type === "select") return (p.select?.options ?? []).map((o: any) => o.name).filter(Boolean);
    if (p.type === "status") return (p.status?.options ?? []).map((o: any) => o.name).filter(Boolean);
    return [];
  };
  return { judgment: opts("判定"), status: opts("ステータス"), priority: opts("優先度") };
}

function escapeHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function richTextToHtml(rich: any[] = []): string {
  return (rich ?? [])
    .map((t: any) => {
      let s = escapeHtml(t?.plain_text ?? "");
      const a = t?.annotations ?? {};
      if (a.code) s = `<code>${s}</code>`;
      if (a.bold) s = `<strong>${s}</strong>`;
      if (a.italic) s = `<em>${s}</em>`;
      if (a.strikethrough) s = `<s>${s}</s>`;
      if (a.underline) s = `<u>${s}</u>`;
      if (t?.href) s = `<a href="${escapeHtml(t.href)}" target="_blank" rel="noopener">${s}</a>`;
      // 文字色・背景色（Notion の色名 → 固定の色コード。対照表に無い値は出力しない）
      const color = String(a.color ?? "default");
      const bg = color.endsWith("_background") ? NOTION_BG_HEX[color.replace(/_background$/, "")] : undefined;
      if (bg) s = `<span style="background-color:${bg}">${s}</span>`;
      else if (NOTION_TEXT_HEX[color]) s = `<span style="color:${NOTION_TEXT_HEX[color]}">${s}</span>`;
      return s;
    })
    .join("");
}

async function imageUrlToDataUri(url: string): Promise<string> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Failed to fetch image: ${r.status}`);
  const contentType = r.headers.get("content-type") ?? "image/png";
  const buffer = Buffer.from(await r.arrayBuffer());
  return `data:${contentType};base64,${buffer.toString("base64")}`;
}

async function renderTableBlock(tableId: string): Promise<string> {
  if (!notion) return "";
  const r: any = await notion.blocks.children.list({ block_id: tableId, page_size: 100 });
  const rows = (r.results ?? []).filter((b: any) => b.type === "table_row");
  const trs = rows
    .map(
      (row: any) =>
        `<tr>${(row.table_row?.cells ?? []).map((cell: any) => `<td>${richTextToHtml(cell)}</td>`).join("")}</tr>`
    )
    .join("");
  return `<table class="notion-table">${trs}</table>`;
}

// レポート画面用のオプション。指定時のみ data-block-id 付与・Toggle/Column/Mermaid 対応・
// ブロック一覧（批注の原文比較・孤立判定用）の収集を行う。未指定の既存呼び出しは従来どおり。
interface ReportRenderOptions {
  blocks: { id: string; type: string; text: string }[];
}

// Notion のファイル・PDF ブロックのファイル名（name が無ければ URL の末尾）
function notionFileName(c: any): string {
  if (c?.name) return String(c.name);
  try {
    const url = c?.type === "external" ? c.external?.url : c?.file?.url;
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || "") || "ファイル";
  } catch {
    return "ファイル";
  }
}

// 批注の原文スナップショット・変更比較に使うブロックのテキスト。文字でないブロックは種別名のみ
function reportBlockText(type: string, c: any): string {
  if (type === "code") {
    return c?.language === "mermaid" ? "[Mermaid 図表]" : (c?.rich_text ?? []).map((x: any) => x.plain_text ?? "").join("");
  }
  if (type === "image") return "[画像]";
  if (type === "file" || type === "pdf") return `[ファイル] ${notionFileName(c)}`;
  if (type === "table") return "[表]";
  if (type === "divider") return "[区切り線]";
  if (Array.isArray(c?.rich_text)) return c.rich_text.map((x: any) => x.plain_text ?? "").join("");
  return `[${type}]`;
}

async function renderBlocksToHtml(blockId: string, depth = 0, report?: ReportRenderOptions): Promise<string> {
  if (!notion || depth > (report ? 8 : 4)) return "";
  const attr = (b: any) => (report ? ` data-block-id="${escapeHtml(b.id)}"` : "");
  // レポート画面ではブロック自身の文字を span で囲む（子ブロックに下線が伝播しないように）
  const rt = (c: any) => (report ? `<span class="rb-text">${richTextToHtml(c.rich_text)}</span>` : richTextToHtml(c.rich_text));
  let cursor: string | undefined = undefined;
  let hasMore = true;
  let html = "";
  let listBuffer = "";
  let listTag = "";
  const flushList = () => {
    if (listBuffer) {
      html += `<${listTag}>${listBuffer}</${listTag}>`;
      listBuffer = "";
      listTag = "";
    }
  };

  while (hasMore) {
    const listChildren = () =>
      notion!.blocks.children.list({ block_id: blockId, start_cursor: cursor, page_size: 100 });
    const r: any = report ? await withNotionRetry("blocks.children.list", listChildren) : await listChildren();
    for (const b of r.results as any[]) {
      const t = b.type;
      const c = b[t];
      // 文書順に収集する（子より先に親を積む）。分割レイアウトの枠は批注対象外
      if (report && t !== "column_list" && t !== "column") {
        report.blocks.push({ id: b.id, type: t, text: reportBlockText(t, c) });
      }
      const childHtml = b.has_children && t !== "table" ? await renderBlocksToHtml(b.id, depth + 1, report) : "";
      // 既存呼び出しでは見出し・段落の子ブロックを出さない（従来どおり）
      const nested = report ? childHtml : "";

      if (t === "bulleted_list_item" || t === "numbered_list_item") {
        const tag = t === "numbered_list_item" ? "ol" : "ul";
        if (listTag && listTag !== tag) flushList();
        listTag = tag;
        listBuffer += `<li${attr(b)}>${rt(c)}${childHtml}</li>`;
        continue;
      }
      flushList();

      switch (t) {
        case "paragraph":
          html += `<p${attr(b)}>${rt(c)}</p>${nested}`;
          break;
        case "heading_1":
          html += `<h3${attr(b)}>${rt(c)}</h3>${nested}`;
          break;
        case "heading_2":
          html += `<h4${attr(b)}>${rt(c)}</h4>${nested}`;
          break;
        case "heading_3":
          html += `<h5${attr(b)}>${rt(c)}</h5>${nested}`;
          break;
        case "to_do":
          html += `<p${attr(b)}>${c.checked ? "☑" : "☐"} ${rt(c)}</p>`;
          break;
        case "quote":
          html += `<blockquote${attr(b)}>${rt(c)}</blockquote>`;
          break;
        case "callout":
          html += `<div class="callout"${attr(b)}>${rt(c)}${childHtml}</div>`;
          break;
        case "code": {
          const code = escapeHtml((c.rich_text ?? []).map((x: any) => x.plain_text).join(""));
          // Mermaid はクライアント側で図に描画する
          html += report && c.language === "mermaid"
            ? `<div class="mermaid-block"${attr(b)}><pre class="mermaid">${code}</pre></div>`
            : `<pre${attr(b)}><code>${code}</code></pre>`;
          break;
        }
        case "divider":
          html += `<hr${attr(b)}/>`;
          break;
        case "image": {
          const url = c.type === "external" ? c.external?.url : c.file?.url;
          if (url) {
            html += report
              ? `<div class="image-block"${attr(b)}><img src="${escapeHtml(url)}" alt="" /></div>`
              : `<img src="${escapeHtml(url)}" alt="" />`;
          }
          break;
        }
        // ファイル・PDF はファイル名のリンクのみ（クリックでダウンロード）。レポート画面以外では従来どおり出さない
        case "file":
        case "pdf":
          if (report) {
            html += `<div class="file-block"${attr(b)}><a href="/api/report-files/${encodeURIComponent(b.id)}" download>📎 ${escapeHtml(notionFileName(c))}</a></div>`;
          }
          break;
        case "table":
          html += report
            ? `<div class="table-block"${attr(b)}>${await renderTableBlock(b.id)}</div>`
            : await renderTableBlock(b.id);
          break;
        default:
          if (report && t === "toggle") {
            html += `<details${attr(b)}><summary>${rt(c)}</summary>${childHtml}</details>`;
          } else if (report && t === "column_list") {
            html += `<div class="notion-columns">${childHtml}</div>`;
          } else if (report && t === "column") {
            html += `<div class="notion-column">${childHtml}</div>`;
          } else if (c?.rich_text) {
            html += `<p${attr(b)}>${rt(c)}</p>${nested}`;
          } else if (report) {
            html += `<p class="unsupported-block"${attr(b)}>（未対応のブロック：${escapeHtml(t)}）</p>`;
          }
          break;
      }
    }
    hasMore = r.has_more;
    cursor = r.has_more ? r.next_cursor : undefined;
  }
  flushList();
  return html;
}

app.get("/api/test-center/bugs", async (req, res) => {
  const databaseId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_BUG_DATABASE_ID",
    });
  }
  const forceRefresh = req.query.refresh === "true";
  try {
    const items = await queryAllBugItems(databaseId, forceRefresh);
    return res.json({ items, total: items.length });
  } catch (error) {
    console.error("Bug list query error:", error);
    return res.status(500).json({ error: "Failed to query Notion bug database" });
  }
});

// 特定案件に紐づくバグ一覧 (案件詳細画面の「関連バグ一覧」用)
app.get("/api/test-center/bugs/by-case/:caseId", async (req, res) => {
  const databaseId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_BUG_DATABASE_ID",
    });
  }
  try {
    const [items, fieldOptions] = await Promise.all([
      queryBugsByCaseId(databaseId, req.params.caseId),
      getBugFieldOptions(databaseId),
    ]);
    items.sort((a, b) => a.no.localeCompare(b.no, undefined, { numeric: true }));
    return res.json({ items, total: items.length, fieldOptions });
  } catch (error) {
    console.error("Bug by-case query error:", error);
    return res.status(500).json({ error: "Failed to query bugs for case" });
  }
});

// 画面から編集できる BUG の項目 (リクエストのキー → Notion の属性名)。
// No は採番に使うため対象外。テスト案件名は caseId で別扱い
const BUG_EDITABLE_FIELDS: Record<string, string> = {
  caseNumber: "ケース番号",
  bugDesc: "Bug説明",
  actualResult: "実際結果",
  reproSteps: "再現ステップ",
  expectedResult: "予定結果",
  module: "モジュール",
  judgment: "判定",
  status: "ステータス",
  priority: "優先度",
  execDate: "実施日",
  assignee: "実施者",
  browserVersion: "ブラウザ / バージョン",
  appVersion: "アプリバージョン",
  remarks: "備考",
};

// BUG の項目 (BUG_EDITABLE_FIELDS) を更新
app.post("/api/test-center/bugs/:id/update", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const page = await notion.pages.retrieve({ page_id: req.params.id });
    const properties = (page as any)?.properties ?? {};
    const next: Record<string, any> = {};
    const rejected: string[] = [];
    for (const [key, name] of Object.entries(BUG_EDITABLE_FIELDS)) {
      if (body[key] === undefined) continue;
      const built = buildBugProperty(properties[name], String(body[key] ?? ""));
      // 表に無い項目・書けない型 (旧表の created_by 等) は黙って捨てず知らせる
      if (built === null) { rejected.push(name); continue; }
      next[name] = built;
    }
    if (rejected.length) {
      return res.status(400).json({ error: `更新できない項目です: ${rejected.join("、")}` });
    }
    // 案件の変更。システムが変わるときは No を新しいシステムで採番し直す
    let renumbered: string | null = null;
    const newCaseId = String(body.caseId ?? "").trim();
    const curCaseIds: string[] = (properties["テスト案件名"]?.relation ?? []).map((r: any) => r.id);
    if (newCaseId && curCaseIds[0] !== newCaseId) {
      next["テスト案件名"] = { relation: [{ id: newCaseId }] };
      const oldSystem = rollupToText(properties["システム"]).split(",")[0].trim();
      if ((await caseSystemOf(newCaseId)) !== oldSystem) {
        renumbered = await finalizeBugNo(newCaseId);
        const noProp = buildBugProperty(properties["No"], renumbered);
        if (noProp === null) return res.status(400).json({ error: "更新できない項目です: No" });
        next["No"] = noProp;
      }
    }
    if (Object.keys(next).length === 0) {
      return res.status(400).json({ error: "No updatable fields provided" });
    }
    await notion.pages.update({ page_id: req.params.id, properties: next });
    invalidateBugCache();
    return res.json({ success: true, renumbered });
  } catch (error) {
    console.error("Bug update error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "Failed to update bug" });
  }
});

// 子ページ（バグ詳細ページ）の本文を簡易 HTML で返す
app.get("/api/test-center/bugs/:id/children", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  try {
    const html = await renderBlocksToHtml(req.params.id);
    return res.json({ html });
  } catch (error) {
    console.error("Bug children error:", error);
    return res.status(500).json({ error: "Failed to load bug detail children" });
  }
});

// Proxy a single Notion-hosted image and return it inlined as a base64 data URI.
// Used by the HTML export so downloaded reports stay viewable after Notion's
// ~1h pre-signed S3 URLs expire. One image per request keeps each response well
// under Vercel's 4.5MB body limit.
app.get("/api/test-center/notion-image", async (req, res) => {
  const url = typeof req.query.url === "string" ? req.query.url : "";
  if (!url) return res.status(400).json({ error: "Missing url" });

  let host = "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("protocol");
    host = parsed.hostname;
  } catch {
    return res.status(400).json({ error: "Invalid url" });
  }

  // Only proxy Notion's own uploaded files (S3). External images keep their
  // original URL on the client. This also prevents SSRF against arbitrary hosts.
  if (!host.endsWith(".amazonaws.com")) {
    return res.status(400).json({ error: "Host not allowed" });
  }

  try {
    const dataUri = await imageUrlToDataUri(url);
    return res.json({ dataUri });
  } catch (error) {
    console.error("Notion image proxy error:", error);
    return res.status(502).json({ error: "Failed to fetch image" });
  }
});

// ── 案件の予定・実績日 ────────────────────────────────────────────────
// アラートから飛んできて、その場で日付を直せるようにするための読み書き。
// 進捗管理表では日付が formula になっている場合があり (findDateProperty が
// formula も探しているのはそのため)、formula は Notion 側で書き込めない。
// 保存が黙って失敗しないよう、項目ごとに editable を返して画面で理由を出す。

interface CaseScheduleField {
  key: string;
  label: string;
  /** 実際の Notion プロパティ名。見つからなければ null */
  property: string | null;
  value: string;
  editable: boolean;
  /** editable=false の理由 */
  reason: string | null;
}

function readCaseSchedule(properties: Record<string, any>): CaseScheduleField[] {
  const dateFields = CASE_SCHEDULE_FIELDS.map(({ key, label, aliases }) => {
    const property = findDatePropertyName(properties, aliases);
    if (!property) {
      return { key, label, property: null, value: "", editable: false, reason: "項目が見つかりません" };
    }
    const p = properties[property];
    const value = propertyToPlainText(p);
    if (p?.type === "formula") {
      return { key, label, property, value, editable: false, reason: "数式項目のため編集できません" };
    }
    if (p?.type !== "date") {
      return { key, label, property, value, editable: false, reason: `日付型ではありません (${p?.type})` };
    }
    return { key, label, property, value, editable: true, reason: null };
  });

  const statusProp = properties["状態"];
  if (statusProp) {
    const value = propertyToPlainText(statusProp);
    const editable = statusProp.type === "status" || statusProp.type === "select";
    dateFields.push({
      key: "status",
      label: "状態",
      property: "状態",
      value,
      editable,
      reason: editable ? null : `${statusProp.type} 型のため編集できません`,
    });
  }

  return dateFields;
}

function readStatusOptions(dbSchema: Record<string, any>): string[] {
  const prop = dbSchema["状態"];
  if (!prop) return [];
  if (prop.type === "status") return (prop.status?.options ?? []).map((o: any) => o.name);
  if (prop.type === "select") return (prop.select?.options ?? []).map((o: any) => o.name);
  return [];
}

// SDK v5 ではプロパティ定義は data source 側にある (databases.retrieve には properties が無い)
async function loadProgressStatusOptions(): Promise<string[]> {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) return [];
  try {
    const db: any = await notion.databases.retrieve({ database_id: databaseId });
    const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) return [];
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    return readStatusOptions(ds?.properties ?? {});
  } catch {
    return []; // 選択肢は補助情報なので取れなくても画面は使える
  }
}

app.get("/api/test-center/case-schedule/:id", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    const properties = (page as any)?.properties ?? {};
    const fields = readCaseSchedule(properties);
    const statusOptions = await loadProgressStatusOptions();
    return res.json({ fields, statusOptions });
  } catch (error) {
    console.error("Case schedule fetch error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "取得に失敗しました",
    });
  }
});

app.post("/api/test-center/case-schedule/:id", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const pageId = String(req.params.id ?? "").trim();
  const updates = req.body?.fields;
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  if (!updates || typeof updates !== "object") {
    return res.status(400).json({ error: "fields は必須です" });
  }

  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    const properties = (page as any)?.properties ?? {};
    const schedule = readCaseSchedule(properties);

    const nextProperties: Record<string, any> = {};
    const rejected: string[] = [];
    for (const [key, raw] of Object.entries(updates as Record<string, unknown>)) {
      const field = schedule.find((f) => f.key === key);
      if (!field) {
        rejected.push(`${key}: 未知の項目です`);
        continue;
      }
      if (!field.editable || !field.property) {
        rejected.push(`${field.label}: ${field.reason ?? "編集できません"}`);
        continue;
      }
      nextProperties[field.property] = buildUpdatableProperty(
        properties[field.property],
        String(raw ?? ""),
        field.label,
      );
    }
    if (rejected.length) {
      return res.status(400).json({ error: rejected.join("\n") });
    }
    if (Object.keys(nextProperties).length === 0) {
      return res.status(400).json({ error: "更新する項目がありません" });
    }

    await notion.pages.update({ page_id: pageId, properties: nextProperties } as any);
    invalidateProgressCache();
    const updated = await notion.pages.retrieve({ page_id: pageId });
    const statusOptions = await loadProgressStatusOptions();
    return res.json({ ok: true, fields: readCaseSchedule((updated as any)?.properties ?? {}), statusOptions });
  } catch (error) {
    console.error("Case schedule update error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "更新に失敗しました",
    });
  }
});

// ── 案件の工数見積・実績 ────────────────────────────────────────────
const EFFORT_FIELDS: { key: string; label: string; aliases: string[]; group: 'estimate' | 'actual' }[] = [
  { key: "designEstimate", label: "工数見積(設計)", aliases: ["工数見積(設計書)", "工数見積(設計)"], group: "estimate" },
  { key: "implementationEstimate", label: "工数見積(実装)", aliases: ["工数見積(実装)"], group: "estimate" },
  { key: "executionEstimate", label: "工数見積(実施)", aliases: ["工数見積(実施)"], group: "estimate" },
  { key: "reviewEstimate", label: "工数見積(レビュー)", aliases: ["review見積工数", "Review見積工数", "レビュー見積工数"], group: "estimate" },
  { key: "designActual", label: "工数実績(設計)", aliases: ["工数実績(設計書)", "工数実績(設計書) ", "工数実績(設計)"], group: "actual" },
  { key: "implActual", label: "工数実績(実装)", aliases: ["工数実績(実装)", "工数実績(実装) "], group: "actual" },
  { key: "execActual", label: "工数実績(実施)", aliases: ["工数実績(実施)", "工数実績(実施) "], group: "actual" },
  { key: "reviewActual", label: "工数実績(レビュー)", aliases: ["review実績工数", "Review実績工数", "レビュー実績工数"], group: "actual" },
];

interface EffortField { key: string; label: string; property: string | null; value: string; editable: boolean; reason: string | null; group: 'estimate' | 'actual'; }

function readEffortFields(properties: Record<string, any>): EffortField[] {
  return EFFORT_FIELDS.map(({ key, label, aliases, group }) => {
    const prop = pickProperty(properties, aliases);
    const propName = aliases.find((a) => properties[a] !== undefined) ?? null;
    if (!prop || !propName) {
      return { key, label, property: null, value: "", editable: false, reason: "項目が見つかりません", group };
    }
    const value = propertyToPlainText(prop);
    if (prop.type === "formula") {
      return { key, label, property: propName, value, editable: false, reason: "数式項目のため編集できません", group };
    }
    return { key, label, property: propName, value, editable: true, reason: null, group };
  });
}

app.get("/api/test-center/case-effort/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    return res.json({ fields: readEffortFields((page as any)?.properties ?? {}) });
  } catch (error) {
    console.error("Case effort fetch error for %s:", pageId, error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

app.post("/api/test-center/case-effort/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const pageId = String(req.params.id ?? "").trim();
  const updates = req.body?.fields;
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  if (!updates || typeof updates !== "object") return res.status(400).json({ error: "fields は必須です" });

  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    const properties = (page as any)?.properties ?? {};
    const effortFields = readEffortFields(properties);

    const nextProperties: Record<string, any> = {};
    const rejected: string[] = [];
    for (const [key, raw] of Object.entries(updates as Record<string, unknown>)) {
      const field = effortFields.find((f) => f.key === key);
      if (!field) { rejected.push(`${key}: 未知の項目です`); continue; }
      if (!field.editable || !field.property) { rejected.push(`${field.label}: ${field.reason ?? "編集できません"}`); continue; }
      nextProperties[field.property] = buildUpdatableProperty(properties[field.property], String(raw ?? ""), field.label);
    }
    if (rejected.length) return res.status(400).json({ error: rejected.join("\n") });
    if (Object.keys(nextProperties).length === 0) return res.status(400).json({ error: "更新する項目がありません" });

    await notion.pages.update({ page_id: pageId, properties: nextProperties } as any);
    invalidateProgressCache();
    const updated = await notion.pages.retrieve({ page_id: pageId });
    return res.json({ ok: true, fields: readEffortFields((updated as any)?.properties ?? {}) });
  } catch (error) {
    console.error("Case effort update error for %s:", pageId, error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "更新に失敗しました" });
  }
});

app.post("/api/test-center/results", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }

  const updates = req.body?.updates as ResultUpdateItem[] | undefined;
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: "updates is required" });
  }

  const results: Array<{ id: string; success: boolean; error?: string }> = [];

  for (const update of updates) {
    try {
      if (!update?.id) {
        throw new Error("id is required");
      }

      const page = await notion.pages.retrieve({ page_id: update.id });
      const properties = (page as any)?.properties ?? {};

      const nextProperties = {
        ["Test総件数"]: buildUpdatableProperty(properties["Test総件数"], update.testTotalCount ?? "", "Test総件数"),
        ["NG数"]: buildUpdatableProperty(properties["NG数"], update.bugCount ?? "", "NG数"),
        ["Test不可"]: buildUpdatableProperty(properties["Test不可"], update.testBlockedCount ?? "", "Test不可"),
        ["確認中件数"]: buildUpdatableProperty(
          properties["確認中件数"],
          update.pendingConfirmCount ?? "",
          "確認中件数"
        ),
        ["想定外NG数"]: buildUpdatableProperty(
          properties["想定外NG数"],
          update.unexpectedNgCount ?? "",
          "想定外NG数"
        ),
        ["日本側case数"]: buildUpdatableProperty(
          properties["日本側case数"],
          update.japanCaseCount ?? "",
          "日本側case数"
        ),
        ["日本側NG数"]: buildUpdatableProperty(
          properties["日本側NG数"],
          update.japanBugCount ?? "",
          "日本側NG数"
        ),
      };

      await notion.pages.update({
        page_id: update.id,
        properties: nextProperties,
      });

      results.push({ id: update.id, success: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      results.push({ id: update?.id ?? "", success: false, error: message });
    }
  }

  const failed = results.filter((result) => !result.success);
  const ok = failed.length === 0;
  // 1件でも書き込めたら進捗DBの内容が変わっているのでキャッシュを捨てる
  if (failed.length < results.length) invalidateProgressCache();
  const payload = { ok, updated: results.length - failed.length, failed: failed.length, results };
  return res.status(ok ? 200 : 207).json(payload);
});

// ── History endpoints (Notion-backed) ────────────────────────────────

function historyConfigGuard(res: express.Response): boolean {
  if (!notion) {
    res.status(503).json({ error: "Notion API credentials not configured" });
    return false;
  }
  if (!process.env.NOTION_HISTORY_PARENT_PAGE_ID) {
    res.status(503).json({
      error: "NOTION_HISTORY_PARENT_PAGE_ID is not set",
      detail: "Create a Notion page, share it with the integration, and set its ID in .env",
    });
    return false;
  }
  return true;
}

// List all history entries (metadata only — no HTML body)
app.get("/api/test-center/history", async (_req, res) => {
  if (!historyConfigGuard(res)) return;
  try {
    const dsId = await getHistoryDataSourceId();
    const items: HistoryEntry[] = [];
    let cursor: string | undefined = undefined;
    do {
      const r: any = await notion!.dataSources.query({
        data_source_id: dsId,
        sorts: [{ property: "savedAt", direction: "descending" }],
        start_cursor: cursor,
        page_size: 100,
      });
      for (const page of r.results as any[]) items.push(parseHistoryProps(page));
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);
    return res.json({ items });
  } catch (error) {
    console.error("History list error:", error);
    return res.status(500).json({
      error: "Failed to load history",
      detail: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

// Fetch a single entry by our internal entryId (includes HTML body)
app.get("/api/test-center/history/:id", async (req, res) => {
  if (!historyConfigGuard(res)) return;
  try {
    const entryId = req.params.id;
    const pageId = await findHistoryPageByEntryId(entryId);
    if (!pageId) return res.status(404).json({ error: "Entry not found" });

    const page: any = await notion!.pages.retrieve({ page_id: pageId });
    const meta = parseHistoryProps(page);
    const htmlContent = await readHistoryBody(pageId);
    const payload: HistoryEntryWithBody = { ...meta, htmlContent };
    return res.json(payload);
  } catch (error) {
    console.error("History fetch error:", error);
    return res.status(500).json({
      error: "Failed to load history entry",
      detail: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

// Create a new entry. Body: { id, type, areaId, monthKey, title, savedAt, htmlContent }
app.post("/api/test-center/history", async (req, res) => {
  if (!historyConfigGuard(res)) return;
  try {
    const body = req.body ?? {};
    const entryId = String(body.id ?? "").trim();
    const type = body.type === "report" ? "report" : "plan";
    const areaId = String(body.areaId ?? "").trim();
    const monthKey = String(body.monthKey ?? "").trim();
    const title = String(body.title ?? "").trim();
    const savedAt = body.savedAt ? new Date(body.savedAt).toISOString() : new Date().toISOString();
    const htmlContent = String(body.htmlContent ?? "");

    if (!entryId || !areaId || !title) {
      return res.status(400).json({ error: "id, areaId, and title are required" });
    }

    const dsId = await getHistoryDataSourceId();

    // Create the page (metadata only first; HTML appended as children below)
    const created: any = await notion!.pages.create({
      parent: { type: "data_source_id", data_source_id: dsId } as any,
      properties: {
        title: { title: [{ type: "text", text: { content: title } }] },
        type: { select: { name: type } },
        areaId: { select: { name: areaId } },
        monthKey: { rich_text: [{ type: "text", text: { content: monthKey } }] },
        entryId: { rich_text: [{ type: "text", text: { content: entryId } }] },
        savedAt: { date: { start: savedAt } },
      } as any,
    });

    if (htmlContent) {
      await appendHtmlBlocks(created.id, htmlContent);
    }

    return res.json({ ok: true, id: entryId });
  } catch (error) {
    console.error("History create error:", error);
    return res.status(500).json({
      error: "Failed to save history entry",
      detail: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

// Delete (archive) an entry by entryId
app.delete("/api/test-center/history/:id", async (req, res) => {
  if (!historyConfigGuard(res)) return;
  try {
    const entryId = req.params.id;
    const pageId = await findHistoryPageByEntryId(entryId);
    if (!pageId) return res.status(404).json({ error: "Entry not found" });
    await notion!.pages.update({ page_id: pageId, archived: true } as any);
    return res.json({ ok: true });
  } catch (error) {
    console.error("History delete error:", error);
    return res.status(500).json({
      error: "Failed to delete history entry",
      detail: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

// Upload: parse file metadata (sheet names for Excel) — file bytes are NOT stored server-side.
// Client holds the original File objects and re-sends them on the convert/merge request.
app.post("/api/upload", upload.array("files", 10), async (req, res) => {
  const files = req.files as Express.Multer.File[];
  if (!files || files.length === 0) {
    return res.status(400).json({ error: "No files uploaded" });
  }

  // ファイルごとに独立して処理する。
  // 以前は Promise.all の中で例外が出ると全体が 500 になり、
  // どのファイルがなぜ失敗したのか分からなかった。
  const results: UploadedFileResult[] = [];
  for (const file of files) {
    const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
    const base = { filename: originalName, originalName };
    try {
      const xlsError = legacyXlsError(originalName);
      if (xlsError) {
        results.push({ ...base, type: "unknown", error: xlsError });
      } else if (originalName.toLowerCase().endsWith(".xlsx")) {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
        const sheetNames = workbook.worksheets.map((ws) => ws.name);
        // Use originalName as the "filename" key since we don't save to disk
        results.push({ ...base, type: "excel", sheetNames });
      } else if (originalName.toLowerCase().endsWith(".pdf")) {
        results.push({ ...base, type: "pdf" });
      } else {
        results.push({ ...base, type: "unknown", error: "対応していないファイル形式です" });
      }
    } catch (error) {
      console.error("Upload error for %s:", originalName, error);
      results.push({
        ...base,
        type: "unknown",
        error: `ファイルを読み込めませんでした（壊れている可能性があります）: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
  }
  res.json({ files: results });
});

// PDF → Word: client re-sends actual file bytes here
app.post("/api/pdf-convert", upload.array("files", 10), async (req, res) => {
  const multerFiles = req.files as Express.Multer.File[];
  if (!multerFiles || multerFiles.length === 0) {
    return res.status(400).json({ error: "No files provided" });
  }
  if (!process.env.ADOBE_CLIENT_ID || !process.env.ADOBE_CLIENT_SECRET) {
    return res.status(503).json({ error: "Adobe PDF Services API credentials not configured" });
  }
  const unreadable = await unreadablePdfNames(multerFiles);
  if (unreadable.length > 0) {
    return res.status(400).json({ error: `PDFファイルとして読み取れません: ${unreadable.join("、")}` });
  }

  const downloadPath = (req.body.downloadPath as string) || "";

  try {
    const zip = new JSZip();
    const folder = downloadPath ? zip.folder(downloadPath) : zip;
    const failedFiles: string[] = [];

    for (const file of multerFiles) {
      const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
      try {
        const docxBuffer = await convertPdfToWordBuffer(file.buffer);
        folder?.file(originalName.replace(/\.pdf$/i, ".docx"), docxBuffer);
      } catch (e) {
        console.error("Adobe conversion error for %s:", originalName, e);
        failedFiles.push(originalName);
      }
    }

    if (failedFiles.length === multerFiles.length) {
      return res.status(500).json({ error: `转换失败：${failedFiles.join("、")}` });
    }

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    res.set("Content-Type", "application/zip");
    res.set("Content-Disposition", `attachment; filename="converted_pdfs.zip"`);
    if (failedFiles.length > 0) {
      res.set("X-Failed-Files", encodeURIComponent(failedFiles.join(",")));
    }
    res.send(zipBuffer);
  } catch (error) {
    console.error("PDF convert error:", error);
    res.status(500).json({ error: "Failed to convert PDF files" });
  }
});

// PDF merge: accepts files + a JSON `pages` array specifying {fileIndex, pageIndex} per output page.
// This allows page-level reordering and deletion from multiple source PDFs.
app.post("/api/pdf-merge", upload.array("files", 20), async (req, res) => {
  const multerFiles = req.files as Express.Multer.File[];
  if (!multerFiles || multerFiles.length === 0) {
    return res.status(400).json({ error: "No files provided" });
  }
  const unreadable = await unreadablePdfNames(multerFiles);
  if (unreadable.length > 0) {
    return res.status(400).json({ error: `PDFファイルとして読み取れません: ${unreadable.join("、")}` });
  }

  const pagesParam = req.body.pages as string | undefined;
  let pageOrder: Array<{ fileIndex: number; pageIndex: number }> | null = null;

  if (pagesParam) {
    try {
      pageOrder = JSON.parse(pagesParam);
      if (!Array.isArray(pageOrder) || pageOrder.length === 0) {
        return res.status(400).json({ error: "pages must be a non-empty array" });
      }
    } catch {
      return res.status(400).json({ error: "Invalid pages parameter" });
    }
  }

  const outputName = (req.body.outputName as string) || "merged.pdf";

  try {
    let mergedBuffer: Buffer;

    if (pageOrder) {
      // Page-level merge: load all PDFs, then copy only the specified pages in order
      const pdfDocs = await Promise.all(
        multerFiles.map((f) => PDFDocument.load(f.buffer as unknown as Parameters<typeof PDFDocument.load>[0]))
      );
      const merged = await PDFDocument.create();
      for (const { fileIndex, pageIndex } of pageOrder) {
        if (fileIndex < 0 || fileIndex >= pdfDocs.length) continue;
        const srcDoc = pdfDocs[fileIndex];
        if (pageIndex < 0 || pageIndex >= srcDoc.getPageCount()) continue;
        const [copiedPage] = await merged.copyPages(srcDoc, [pageIndex]);
        merged.addPage(copiedPage);
      }
      mergedBuffer = Buffer.from(await merged.save());
    } else {
      // Legacy: merge all files in upload order (file-level granularity)
      if (multerFiles.length < 2) {
        return res.status(400).json({ error: "At least 2 files are required for merging" });
      }
      mergedBuffer = await mergePDFBuffers(
        multerFiles.map((f) => f.buffer as unknown as Buffer)
      );
    }

    const filename = outputName.replace(/[^\w\u4e00-\u9fff\-_.]/g, "_");
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(mergedBuffer);
  } catch (error) {
    console.error("PDF merge error:", error);
    if (isBadPdfInputError(error)) {
      return res.status(400).json({ error: "PDFファイルとして読み取れません。ファイルを確認してください" });
    }
    res.status(500).json({ error: "Failed to merge PDF files" });
  }
});

// Excel → Markdown: client re-sends actual file bytes here
app.post("/api/convert", upload.array("files", 10), async (req, res) => {
  const multerFiles = req.files as Express.Multer.File[];
  if (!multerFiles || multerFiles.length === 0) {
    return res.status(400).json({ error: "No files provided" });
  }

  // sheetNames is a JSON-encoded string array. Empty array == convert all sheets.
  // Falls back to legacy `sheetName` single-value param for backwards compat.
  let sheetNames: string[] = [];
  try {
    const raw = req.body.sheetNames;
    if (typeof raw === "string" && raw.length) sheetNames = JSON.parse(raw);
  } catch { sheetNames = []; }
  if (sheetNames.length === 0) {
    const legacy = req.body.sheetName as string | undefined;
    if (legacy && legacy !== "全部") sheetNames = [legacy];
  }
  const convertAll = sheetNames.length === 0;

  try {
    // Per-file markdown payloads, keyed by display filename (.md)
    const fileMarkdowns: { name: string; markdown: string }[] = [];

    // 読み込めなかったファイル。1件でも読めれば残りは変換して返す
    const failed: string[] = [];

    for (const file of multerFiles) {
      const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
      const fileBuffer = file.buffer;

      const xlsError = legacyXlsError(originalName);
      if (xlsError) {
        failed.push(`${originalName}: ${xlsError}`);
        continue;
      }

      const workbook = new ExcelJS.Workbook();
      try {
        await workbook.xlsx.load(fileBuffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
      } catch (e) {
        console.error("Excel load error for %s:", originalName, e);
        failed.push(
          `${originalName}: ファイルを読み込めませんでした（${
            e instanceof Error ? e.message : String(e)
          }）`,
        );
        continue;
      }

      let markdown = "";
      let sheetsToConvert: ExcelJS.Worksheet[];
      if (convertAll) {
        sheetsToConvert = workbook.worksheets;
      } else {
        sheetsToConvert = [];
        const missing: string[] = [];
        for (const name of sheetNames) {
          const found = workbook.getWorksheet(name);
          if (found) sheetsToConvert.push(found);
          else missing.push(name);
        }
        if (missing.length) {
          const available = workbook.worksheets.map((ws) => ws.name).join("、");
          markdown += `> ⚠️ 文件「${originalName}」中不存在工作表：${missing.join("、")}\n> 可用工作表：${available || "（无）"}\n\n`;
        }
      }

      for (let sIdx = 0; sIdx < sheetsToConvert.length; sIdx++) {
        const worksheet = sheetsToConvert[sIdx];
        if (sIdx > 0) markdown += `\n---\n\n`;
        markdown += `## Sheet: ${worksheet.name}\n\n`;

        let allRows: string[][] = [];

        worksheet.eachRow({ includeEmpty: true }, (row) => {
          const rowData: string[] = [];
          for (let i = 1; i <= row.cellCount; i++) {
            const cell = row.getCell(i);
            let val = "";
            try {
              const v = cell.value;
              if (v === null || v === undefined) val = "";
              else if (typeof v === "object") {
                if ("richText" in v && Array.isArray(v.richText)) {
                  val = v.richText.map((rt: any) => rt.text || "").join("");
                } else if ("formula" in v) {
                  val = v.result != null ? String(v.result) : "";
                } else if (v instanceof Date) {
                  val = v.toISOString();
                } else {
                  val = JSON.stringify(v);
                }
              } else {
                val = String(v);
              }
            } catch {
              val = cell.text || "";
            }
            rowData.push(val.replace(/\|/g, "\\|").trim());
          }
          allRows.push(rowData);
        });

        // Split into blocks separated by empty rows
        const blocks: string[][][] = [];
        let cur: string[][] = [];
        for (const row of allRows) {
          if (row.every((c) => c === "")) {
            if (cur.length) { blocks.push(cur); cur = []; }
          } else {
            cur.push(row);
          }
        }
        if (cur.length) blocks.push(cur);

        for (const block of blocks) {
          const maxCols = Math.max(...block.map((r) => r.length));
          const activeCols = Array.from({ length: maxCols }, (_, j) => j).filter(
            (j) => block.some((r) => r[j] && r[j] !== "")
          );
          const rows = block.map((r) => activeCols.map((j) => r[j] || ""));
          if (!rows.length || !activeCols.length) continue;

          if (activeCols.length > 1 && rows.length > 1) {
            const fmt = (r: string[]) => `| ${r.join(" | ")} |`;
            markdown += `${fmt(rows[0])}\n`;
            markdown += `| ${Array(activeCols.length).fill("---").join(" | ")} |\n`;
            for (let i = 1; i < rows.length; i++) markdown += `${fmt(rows[i])}\n`;
            markdown += "\n";
          } else {
            for (const r of rows) {
              const line = r.filter(Boolean).join(" ");
              if (line) markdown += `${line}  \n`;
            }
            markdown += "\n";
          }
        }

        // Images: embed inline as base64 data URLs so the .md is fully self-contained
        const imgs = worksheet.getImages();
        if (imgs.length && workbook.model.media) {
          markdown += `### Images in ${worksheet.name}\n\n`;
          for (const img of imgs) {
            const media = (workbook.model.media as any)[img.imageId];
            if (media) {
              const ext = (media.extension || "png").toLowerCase();
              const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
              const b64 = Buffer.from(media.buffer).toString("base64");
              const altName = `image_${worksheet.id}_${img.imageId}.${ext}`;
              markdown += `![${altName}](data:${mime};base64,${b64})\n\n`;
            }
          }
        }
      }

      // Shape text: extracted once per file to avoid repeating across sheets
      try {
        const xlsxZip = await JSZip.loadAsync(fileBuffer);
        const drawingFiles = Object.keys(xlsxZip.files).filter((n) =>
          n.startsWith("xl/drawings/drawing")
        );
        const shapeTexts: string[] = [];
        for (const df of drawingFiles) {
          const content = await xlsxZip.file(df)?.async("string");
          content?.match(/<a:t>([^<]+)<\/a:t>/g)?.forEach((m) => {
            const t = m.replace(/<\/?a:t>/g, "");
            if (t && !shapeTexts.includes(t)) shapeTexts.push(t);
          });
        }
        if (shapeTexts.length) {
          markdown += `### Extracted Text from Shapes\n\n`;
          shapeTexts.forEach((t) => { markdown += `> ${t}\n\n`; });
        }
      } catch { /* optional */ }

      const mdName = originalName.replace(/\.(xlsx|xls)$/i, ".md");
      fileMarkdowns.push({ name: mdName, markdown });
    }

    // 1件も読めなかった場合は理由を返す (以前は汎用メッセージだった)
    if (fileMarkdowns.length === 0) {
      return res.status(400).json({
        error: failed.length ? failed.join("\n") : "変換できるファイルがありませんでした",
      });
    }

    // 一部だけ失敗した場合は、成功した分を返しつつ出力に理由を残す
    if (failed.length) {
      fileMarkdowns[0].markdown =
        `> ⚠️ 読み込めなかったファイル\n${failed.map((f) => `> - ${f}`).join("\n")}\n\n` +
        fileMarkdowns[0].markdown;
    }

    // Single file → return the .md directly (no zip wrapping).
    // Multiple files → flat zip with one .md per source workbook.
    if (fileMarkdowns.length === 1) {
      const { name, markdown } = fileMarkdowns[0];
      const safeName = encodeURIComponent(name);
      res.set("Content-Type", "text/markdown; charset=utf-8");
      res.set(
        "Content-Disposition",
        `attachment; filename="output.md"; filename*=UTF-8''${safeName}`,
      );
      res.send(markdown);
      return;
    }

    const outZip = new JSZip();
    for (const { name, markdown } of fileMarkdowns) {
      outZip.file(name, markdown);
    }
    const zipBuffer = await outZip.generateAsync({ type: "nodebuffer" });
    res.set("Content-Type", "application/zip");
    res.set("Content-Disposition", `attachment; filename="excel_conversions.zip"`);
    res.send(zipBuffer);
  } catch (error) {
    console.error("Excel convert error:", error);
    res.status(500).json({ error: "Failed to convert Excel file" });
  }
});

// ── 時事速報 (jijinews Notion DB 読み取り) ──────────────────────────────

type JijiScreenshot = { name: string; url: string };

type JijiItem = {
  id: string;
  title: string;
  body: string;
  publishedAt: string;   // 掲載日時 (ISO)
  url: string;
  aiSummary: string;     // AI概要 → 不安情報内容
  companyName: string;   // 会社名
  companyProfile: string; // 会社概要
  creditCode: string;    // 統一会社信用コード
  category: string;      // 不安情報分類 (自由テキスト)
  screenshots: JijiScreenshot[]; // スクリーンショット
};

function filesToScreenshots(prop: any): JijiScreenshot[] {
  if (!prop || prop.type !== "files") return [];
  return (prop.files ?? [])
    .map((f: any) => ({
      name: f?.name ?? "",
      url: f?.type === "external" ? (f.external?.url ?? "") : (f.file?.url ?? ""),
    }))
    .filter((s: JijiScreenshot) => !!s.url);
}

function parseJijiItem(page: any): JijiItem {
  const p = page?.properties ?? {};
  return {
    id: page?.id ?? "",
    title: propertyToPlainText(p["タイトル"]),
    body: propertyToPlainText(p["本文"]),
    publishedAt: p["掲載日時"]?.date?.start ?? "",
    url: p["URL"]?.url ?? "",
    aiSummary: propertyToPlainText(p["AI概要"]),
    companyName: propertyToPlainText(p["会社名"]),
    companyProfile: propertyToPlainText(p["会社概要"]),
    creditCode: propertyToPlainText(p["統一会社信用コード"]),
    category: propertyToPlainText(p["不安情報分類"]),
    screenshots: filesToScreenshots(p["スクリーンショット"]),
  };
}

async function queryAllJijiItems(databaseId: string): Promise<JijiItem[]> {
  if (!notion) return [];

  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) {
    throw new Error("No data source found in NOTION_JIJI_DATABASE_ID");
  }

  const pages: any[] = [];
  let hasMore = true;
  let cursor: string | undefined = undefined;
  while (hasMore) {
    const r: any = await notion.dataSources.query({
      data_source_id: dataSourceId,
      start_cursor: cursor,
      page_size: 100,
    });
    pages.push(...r.results);
    hasMore = r.has_more;
    cursor = r.next_cursor ?? undefined;
  }

  return pages.map(parseJijiItem);
}

// ── 案件管理 (Case Management) ───────────────────────────────────────
// 進捗管理 DB の親子構造をツリー形式で返し、子案件の CRUD を提供する。

app.get("/api/case-management/tree", async (_req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  try {
    const allItems = await queryAllProgressItems(databaseId);
    const byId = new Map(allItems.map((it) => [it.id, it]));

    // 子として参照されている ID を収集
    const allChildIds = new Set(allItems.flatMap((it) => it.childProjectIds));
    // 親: 子を持つ行、または他の親の子でない行 (新規作成直後の親含む)
    const parents = allItems.filter((it) => it.childProjectIds.length > 0 || !allChildIds.has(it.id));

    const tree = parents.map((parent) => {
      const children = parent.childProjectIds
        .map((id) => byId.get(id))
        .filter((c): c is ProgressItem => !!c && c.childProjectIds.length === 0)
        .map((c) => ({
          id: c.id,
          projectName: c.projectName,
          status: c.status,
          assignee: c.assignee,
          manager: c.manager,
          month: c.month,
          system: c.system,
          estimateTotal: c.estimateTotal,
          actualTotal: c.actualTotal,
          testTotalCount: c.testTotalCount,
          bugCount: c.bugCount,
          testBlockedCount: c.testBlockedCount,
          pendingConfirmCount: c.pendingConfirmCount,
          unexpectedNgCount: c.unexpectedNgCount,
          japanCaseCount: c.japanCaseCount,
          japanBugCount: c.japanBugCount,
          tcStartDate: c.tcStartDate,
          tcDesignCompleteDate: c.tcDesignCompleteDate,
          tcExecutionCompleteDate: c.tcExecutionCompleteDate,
          actualStartDate: c.actualStartDate,
          actualDesignCompleteDate: c.actualDesignCompleteDate,
          actualExecutionCompleteDate: c.actualExecutionCompleteDate,
          developmentEffort: c.developmentEffort,
          designEstimate: c.designEstimate,
          implementationEstimate: c.implementationEstimate,
          executionEstimate: c.executionEstimate,
          reviewEstimate: c.reviewEstimate,
          designActual: c.designActual,
          implActual: c.implActual,
          execActual: c.execActual,
          reviewActual: c.reviewActual,
          releaseDate: c.releaseDate,
          verificationDate: c.verificationDate,
          desiredCompleteDate: c.desiredCompleteDate,
          comment: c.comment,
        }));
      return {
        id: parent.id,
        projectName: parent.projectName,
        system: parent.system,
        month: parent.month,
        status: parent.status,
        releaseDate: parent.releaseDate,
        childCount: children.length,
        children,
      };
    });

    // system → month 降順でソート (新しい月が先)
    tree.sort((a, b) => a.system.localeCompare(b.system) || b.projectName.localeCompare(a.projectName));

    return res.json({ tree });
  } catch (error) {
    console.error("Case management tree error:", error);
    return res.status(500).json({ error: "Failed to load case tree" });
  }
});

app.post("/api/case-management/create", async (req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { parentId, projectName, system, month, releaseDate, verificationDate, developmentEffort } = req.body ?? {};
  if (!parentId || !projectName || !releaseDate) {
    return res.status(400).json({ error: "parentId, projectName and releaseDate are required" });
  }

  try {
    // データソースID取得
    const database = await withNotionRetry("databases.retrieve", () =>
      notion!.databases.retrieve({ database_id: databaseId }),
    );
    const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) {
      return res.status(500).json({ error: "No data source found" });
    }

    // 親の存在確認
    const parentPage: any = await withNotionRetry("pages.retrieve", () =>
      notion!.pages.retrieve({ page_id: parentId }),
    );
    const parentProps = parentPage?.properties ?? {};

    // 子ページ作成
    const props: Record<string, any> = {
      "案件名": { title: [{ type: "text", text: { content: projectName } }] },
    };
    if (system) props["System"] = { multi_select: [{ name: system }] };
    if (month) props["月次"] = { select: { name: month } };
    // 本番日・検証日・開発工数は親と同じ DB なので、親のプロパティ型に合わせて組み立てる
    const extraFields: [string, unknown][] = [
      ["本番日", releaseDate],
      ["検証日", verificationDate],
      ["開発工数", developmentEffort],
    ];
    try {
      for (const [name, value] of extraFields) {
        const raw = String(value ?? "").trim();
        if (raw) props[name] = buildUpdatableProperty(parentProps[name], raw, name);
      }
    } catch (e) {
      return res.status(400).json({ error: e instanceof Error ? e.message : "入力値が不正です" });
    }

    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
        properties: props,
      } as any),
    );

    // 親の relation に新しい子を追加
    const existingChildIds = extractChildProjectIds(parentProps);
    const relationPropName = Object.keys(parentProps).find((k) => {
      const n = k.toLowerCase();
      return n.includes("子案件") || n.includes("子级") || n.includes("sub");
    }) || "子案件";

    await withNotionRetry("pages.update (parent relation)", () =>
      notion!.pages.update({
        page_id: parentId,
        properties: {
          [relationPropName]: {
            relation: [...existingChildIds.map((id) => ({ id })), { id: created.id }],
          },
        } as any,
      }),
    );

    invalidateProgressCache();

    // 実績表 (NOTION_PERFORMANCE_DATABASE_ID) にも対応する実績行を追加する。
    // 失敗しても子案件の作成は戻さない。漏れた分は実績データ統計の「未関連の子案件」から追加できる。
    let achievementCreated: boolean | null = null;
    const performanceDbId = process.env.NOTION_PERFORMANCE_DATABASE_ID;
    if (performanceDbId) {
      try {
        await createPerformanceRow(performanceDbId, created.id, projectName);
        achievementCreated = true;
      } catch (e) {
        console.error("Case management create: performance row failed:", e);
        achievementCreated = false;
      }
    }
    return res.json({ id: created.id, projectName, achievementCreated });
  } catch (error) {
    console.error("Case management create error:", error);
    return res.status(500).json({ error: "Failed to create case" });
  }
});

app.post("/api/case-management/:id/update", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { fields } = req.body ?? {};
  if (!fields || typeof fields !== "object" || Object.keys(fields).length === 0) {
    return res.status(400).json({ error: "fields object is required" });
  }

  const FIELD_MAP: Record<string, string[]> = {
    projectName: ["案件名"],
    status: ["状態"],
    system: ["System"],
    month: ["月次"],
    assignee: ["担当者", "担当"],
    manager: ["管理者", "管理"],
    tcStartDate: ["TC開始予定日"],
    tcDesignCompleteDate: ["TC設計書完了予定日"],
    tcExecutionCompleteDate: ["TC実施完了予定日"],
    actualStartDate: ["実際開始日", "実績開始日", "実際TC開始日", "TC実際開始日"],
    actualDesignCompleteDate: ["実際設計書完了日", "実績設計書完了日", "実際TC設計書完了日", "TC実際設計書完了日"],
    actualExecutionCompleteDate: ["実際実施完了日", "実績実施完了日", "実際TC実施完了日", "TC実際実施完了日"],
    releaseDate: ["本番日"],
    verificationDate: ["検証日"],
    desiredCompleteDate: ["完了希望日"],
    comment: ["コメント", "comment"],
    estimateTotal: ["見積総"],
    actualTotal: ["実績総"],
    developmentEffort: ["開発工数"],
    designEstimate: ["工数見積(設計書)", "工数見積(設計書)", "工数見積(設計)", "工数見積(設計)"],
    implementationEstimate: ["工数見積(実装)", "工数見積(実装)"],
    executionEstimate: ["工数見積(実施)", "工数見積(実施)"],
    reviewEstimate: ["review見積工数", "Review見積工数", "レビュー見積工数"],
    designActual: ["工数実績(設計書)", "工数実績(設計書) ", "工数実績(設計)"],
    implActual: ["工数実績(実装)", "工数実績(実装) "],
    execActual: ["工数実績(実施)", "工数実績(実施) "],
    reviewActual: ["review実績工数", "Review実績工数", "レビュー実績工数"],
    testTotalCount: ["Test総件数"],
    bugCount: ["NG数"],
    testBlockedCount: ["Test不可"],
    pendingConfirmCount: ["確認中件数"],
    unexpectedNgCount: ["想定外NG数"],
    japanCaseCount: ["日本側case数"],
    japanBugCount: ["日本側NG数"],
  };

  try {
    const page: any = await withNotionRetry("pages.retrieve", () =>
      notion!.pages.retrieve({ page_id: req.params.id }),
    );
    const properties = page?.properties ?? {};
    const updates: Record<string, any> = {};

    for (const [key, value] of Object.entries(fields)) {
      const names = FIELD_MAP[key];
      if (!names) continue;

      if (key === "projectName") {
        updates["案件名"] = { title: [{ type: "text", text: { content: String(value) } }] };
        continue;
      }

      const propName = names.find((n) => properties[n]) ?? names[0];
      const prop = properties[propName];
      if (!prop) continue;

      if (prop.type === "people") {
        const people = await resolveEmailsToNotionPeople(String(value));
        updates[propName] = { people };
      } else {
        updates[propName] = buildUpdatableProperty(prop, String(value), propName);
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No valid fields to update" });
    }

    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, properties: updates }),
    );
    invalidateProgressCache();
    return res.json({ ok: true });
  } catch (error) {
    console.error("Case management update error:", error);
    return res.status(500).json({ error: "Failed to update case" });
  }
});

app.delete("/api/case-management/:id", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  try {
    await withNotionRetry("pages.update (archive)", () =>
      notion!.pages.update({ page_id: req.params.id, archived: true }),
    );
    invalidateProgressCache();

    // 関連付いた実績行 (NOTION_PERFORMANCE_DATABASE_ID) もアーカイブする。失敗しても案件の削除は戻さない
    let achievementArchiveFailed = false;
    const performanceDbId = process.env.NOTION_PERFORMANCE_DATABASE_ID;
    if (performanceDbId) {
      try {
        await archivePerformanceRowsByCase(performanceDbId, req.params.id);
      } catch (e) {
        console.error("Case management delete: performance archive failed:", e);
        achievementArchiveFailed = true;
      }
    }
    return res.json({ ok: true, achievementArchiveFailed });
  } catch (error) {
    console.error("Case management delete error:", error);
    return res.status(500).json({ error: "Failed to archive case" });
  }
});

// 進捗DBの状態選択肢を返す (案件作成/編集ダイアログで利用)
app.get("/api/case-management/status-options", async (_req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ options: [] });
  }
  try {
    const database = await withNotionRetry("databases.retrieve", () =>
      notion!.databases.retrieve({ database_id: databaseId }),
    );
    const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) return res.json({ options: [] });
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const prop = ds?.properties?.["状態"];
    if (!prop || prop.type !== "status") return res.json({ options: [] });
    const options: string[] = (prop.status?.options ?? []).map((o: any) => o.name).filter(Boolean);
    // グループ (To-do / In progress / Complete) → 所属する選択肢名
    const nameById = new Map<string, string>((prop.status?.options ?? []).map((o: any) => [o.id, o.name]));
    const groups: Record<string, string[]> = {};
    for (const g of prop.status?.groups ?? []) {
      if (!g?.name) continue;
      groups[g.name] = (g.option_ids ?? []).map((id: string) => nameById.get(id)).filter(Boolean) as string[];
    }
    return res.json({ options, groups });
  } catch {
    return res.json({ options: [] });
  }
});

// System 選択肢を返す (親案件作成で利用) — 実データから重複排除して取得
app.get("/api/case-management/system-options", async (_req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ options: [] });
  }
  try {
    const allItems = await queryAllProgressItems(databaseId);
    const set = new Set<string>();
    for (const item of allItems) {
      if (item.system) set.add(item.system);
    }
    const options = Array.from(set).sort();
    return res.json({ options });
  } catch {
    return res.json({ options: [] });
  }
});

// 担当者・管理者候補を進捗データの実値から重複排除して取得
app.get("/api/case-management/member-options", async (_req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ members: [] });
  }
  try {
    const allItems = await queryAllProgressItems(databaseId);
    const set = new Set<string>();
    for (const item of allItems) {
      for (const field of [item.assignee, item.manager]) {
        if (!field) continue;
        for (const v of field.split(",")) {
          const trimmed = v.trim();
          if (trimmed) set.add(trimmed);
        }
      }
    }
    return res.json({ members: Array.from(set).sort() });
  } catch (error) {
    console.error("Member options error:", error);
    return res.json({ members: [] });
  }
});

// 親案件を新規作成 (System + 本番日)
app.post("/api/case-management/create-parent", async (req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { system, releaseDate } = req.body ?? {};
  if (!system || !releaseDate) {
    return res.status(400).json({ error: "system and releaseDate are required" });
  }

  try {
    const database = await withNotionRetry("databases.retrieve", () =>
      notion!.databases.retrieve({ database_id: databaseId }),
    );
    const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) {
      return res.status(500).json({ error: "No data source found" });
    }

    const [, yy, mm] = releaseDate.match(/^\d{2}(\d{2})-(\d{2})/) ?? [];
    const caseName = yy && mm ? `[${yy}/${mm}]${system}` : `${system}`;

    const existing: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        page_size: 1,
        filter: { property: "案件名", title: { equals: caseName } },
      }),
    );
    if ((existing?.results ?? []).length > 0) {
      return res.status(409).json({ error: `「${caseName}」は既に存在します` });
    }

    const props: Record<string, any> = {
      "案件名": { title: [{ type: "text", text: { content: caseName } }] },
      "System": { multi_select: [{ name: system }] },
      "本番日": { date: { start: releaseDate } },
    };

    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
        properties: props,
      } as any),
    );

    invalidateProgressCache();
    return res.json({ id: created.id, system, releaseDate });
  } catch (error) {
    console.error("Case management create-parent error:", error);
    return res.status(500).json({ error: "Failed to create parent case" });
  }
});

// ── 案件管理 チェックリスト (ニーズ管理 DB、分野="checklist" でフィルタ) ──

app.get("/api/case-management/checklist", async (_req, res) => {
  const databaseId = process.env.NOTION_NEEDS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  try {
    const database: any = await withNotionRetry("databases.retrieve", () =>
      notion!.databases.retrieve({ database_id: databaseId }),
    );
    const dataSourceId = database?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) {
      return res.status(500).json({ error: "No data source found" });
    }

    const response: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        page_size: 200,
        filter: {
          property: "分野",
          multi_select: { contains: "週報" },
        },
      }),
    );
    const items = (response?.results ?? []).map((page: any) => {
      const props = page.properties ?? {};
      const statusProp = props["状態"];
      return {
        id: page.id,
        title: propertyToPlainText(props["ニーズ"]),
        done: statusProp?.status?.name === "対応済",
        createdTime: props["提出日"]?.created_time ?? page.created_time ?? "",
      };
    });
    return res.json({ items });
  } catch (error) {
    console.error("Checklist list error:", error);
    return res.status(500).json({ error: "Failed to load checklist" });
  }
});

app.post("/api/case-management/checklist", async (req, res) => {
  const databaseId = process.env.NOTION_NEEDS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { title } = req.body ?? {};
  if (!title || typeof title !== "string" || !title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  try {
    const database: any = await withNotionRetry("databases.retrieve", () =>
      notion!.databases.retrieve({ database_id: databaseId }),
    );
    const dataSourceId = database?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) {
      return res.status(500).json({ error: "No data source found" });
    }

    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
        properties: {
          "ニーズ": { title: [{ type: "text", text: { content: title.trim() } }] },
          "分野": { multi_select: [{ name: "週報" }] },
        },
      } as any),
    );
    return res.json({ id: created.id, title: title.trim(), done: false });
  } catch (error) {
    console.error("Checklist create error:", error);
    return res.status(500).json({ error: "Failed to create checklist item" });
  }
});

app.post("/api/case-management/checklist/:id/toggle", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { id } = req.params;
  const { done } = req.body ?? {};
  if (typeof done !== "boolean") {
    return res.status(400).json({ error: "done (boolean) is required" });
  }
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: id,
        properties: {
          "状態": { status: { name: done ? "対応済" : "進行中" } },
        },
      }),
    );
    return res.json({ id, done });
  } catch (error) {
    console.error("Checklist toggle error:", error);
    return res.status(500).json({ error: "Failed to toggle checklist item" });
  }
});

app.delete("/api/case-management/checklist/:id", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { id } = req.params;
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: id, archived: true }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Checklist delete error:", error);
    return res.status(500).json({ error: "Failed to delete checklist item" });
  }
});

// ── データ統計パネル API ──────────────────────────────────

type NeedsItem = {
  id: string;
  title: string;
  category: string;
  status: string;
  priority: string;
  assignee: string;
  requester: string;
  createdTime: string;
};

function parseNeedsItem(page: any): NeedsItem {
  const p = page?.properties ?? {};
  return {
    id: page?.id ?? "",
    title: propertyToPlainText(p["ニーズ"]),
    category: propertyToPlainText(p["分野"]),
    status: propertyToPlainText(p["状態"]),
    priority: propertyToPlainText(p["優先度"]),
    assignee: peopleToEmails(p["割当"]),
    requester: peopleToEmails(p["請求者"]),
    createdTime: p["提出日"]?.created_time ?? page?.created_time ?? "",
  };
}

const NEEDS_FIELDS: { key: string; names: string[] }[] = [
  { key: "title", names: ["ニーズ"] },
  { key: "category", names: ["分野"] },
  { key: "status", names: ["状態"] },
  { key: "priority", names: ["優先度"] },
  { key: "assignee", names: ["割当"] },
  { key: "requester", names: ["請求者"] },
];

async function queryAllNeedsItems(): Promise<NeedsItem[]> {
  const dataSourceId = await resolveNeedsDataSource();
  const pages: any[] = [];
  let hasMore = true;
  let cursor: string | undefined = undefined;
  while (hasMore) {
    const r: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: cursor,
        page_size: 100,
      }),
    );
    pages.push(...r.results);
    hasMore = r.has_more;
    cursor = r.next_cursor ?? undefined;
  }
  return pages.map(parseNeedsItem);
}

async function getNeedsFields(): Promise<Record<string, { type: string; options: string[]; writable: boolean }>> {
  const dataSourceId = await resolveNeedsDataSource();
  const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
  const schema: Record<string, any> = ds?.properties ?? {};
  const out: Record<string, { type: string; options: string[]; writable: boolean }> = {};
  for (const f of NEEDS_FIELDS) {
    const name = pickSchemaName(schema, f.names);
    if (!name) { out[f.key] = { type: "missing", options: [], writable: false }; continue; }
    const prop = schema[name];
    const opts: string[] =
      prop.type === "select" ? (prop.select?.options ?? []).map((o: any) => o.name)
      : prop.type === "status" ? (prop.status?.options ?? []).map((o: any) => o.name)
      : prop.type === "multi_select" ? (prop.multi_select?.options ?? []).map((o: any) => o.name)
      : [];
    out[f.key] = { type: prop.type, options: opts, writable: buildBugProperty(prop, "") !== null };
  }
  return out;
}

// GET /api/stats/needs — 全件取得 + 統計 + スキーマ
app.get("/api/stats/needs", async (_req, res) => {
  if (!notion || !process.env.NOTION_NEEDS_DATABASE_ID) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  try {
    const [items, fields] = await Promise.all([queryAllNeedsItems(), getNeedsFields()]);
    items.sort((a, b) => (b.createdTime > a.createdTime ? 1 : b.createdTime < a.createdTime ? -1 : 0));
    const total = items.length;
    const completed = items.filter((i) => i.status === "対応済").length;
    const unconfirmed = items.filter((i) => !i.status || i.status === "新").length;
    return res.json({ items, fields, stats: { total, completed, unconfirmed } });
  } catch (error) {
    console.error("Stats needs list error:", error);
    return res.status(500).json({ error: "Failed to load needs" });
  }
});

// POST /api/stats/needs — 新規作成
app.post("/api/stats/needs", async (req, res) => {
  if (!notion || !process.env.NOTION_NEEDS_DATABASE_ID) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { title, category, priority, assignee, requester } = req.body ?? {};
  if (!title || typeof title !== "string" || !title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  try {
    const dataSourceId = await resolveNeedsDataSource();
    const properties: Record<string, any> = {
      "ニーズ": { title: [{ type: "text", text: { content: title.trim() } }] },
    };
    if (category) {
      const cats = Array.isArray(category) ? category : [category];
      properties["分野"] = { multi_select: cats.map((c: string) => ({ name: c })) };
    }
    if (priority) properties["優先度"] = { select: { name: priority } };
    if (assignee) {
      const people = await resolveEmailsToNotionPeople(assignee);
      if (people.length > 0) properties["割当"] = { people };
    }
    if (requester) {
      const people = await resolveEmailsToNotionPeople(requester);
      if (people.length > 0) properties["請求者"] = { people };
    }
    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
        properties,
      } as any),
    );
    return res.json(parseNeedsItem(created));
  } catch (error) {
    console.error("Stats needs create error:", error);
    return res.status(500).json({ error: "Failed to create need" });
  }
});

// POST /api/stats/needs/:id/update — 部分更新
app.post("/api/stats/needs/:id/update", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const { title, category, priority, status, assignee, requester } = req.body ?? {};
  try {
    const properties: Record<string, any> = {};
    if (typeof title === "string" && title.trim()) {
      properties["ニーズ"] = { title: [{ type: "text", text: { content: title.trim() } }] };
    }
    if (category !== undefined) {
      const cats = Array.isArray(category) ? category : typeof category === "string" && category ? [category] : [];
      properties["分野"] = { multi_select: cats.map((c: string) => ({ name: c })) };
    }
    if (typeof priority === "string") {
      properties["優先度"] = priority ? { select: { name: priority } } : { select: null };
    }
    if (typeof status === "string" && status) {
      properties["状態"] = { status: { name: status } };
    }
    if (typeof assignee === "string") {
      if (assignee === "") { properties["割当"] = { people: [] }; }
      else { const people = await resolveEmailsToNotionPeople(assignee); if (people.length > 0) properties["割当"] = { people }; }
    }
    if (typeof requester === "string") {
      if (requester === "") { properties["請求者"] = { people: [] }; }
      else { const people = await resolveEmailsToNotionPeople(requester); if (people.length > 0) properties["請求者"] = { people }; }
    }
    const updated = await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, properties }),
    );
    return res.json(parseNeedsItem(updated));
  } catch (error) {
    console.error("Stats needs update error:", error);
    return res.status(500).json({ error: "Failed to update need" });
  }
});

// DELETE /api/stats/needs/:id — アーカイブ
app.delete("/api/stats/needs/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, archived: true }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Stats needs delete error:", error);
    return res.status(500).json({ error: "Failed to delete need" });
  }
});

// POST /api/stats/bugleak/create — BugLeak 新規作成
app.post("/api/stats/bugleak/create", async (req, res) => {
  const databaseId = process.env.NOTION_BUGLEAK_DATABASE_ID;
  if (!notion || !databaseId) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    const dataSourceId = await resolveBugLeakDataSource(databaseId);
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const schema: Record<string, any> = ds?.properties ?? {};
    const properties: Record<string, any> = {};
    for (const f of BUGLEAK_FIELDS) {
      const val = req.body?.[f.key];
      if (val === undefined || val === null) continue;
      const name = pickSchemaName(schema, f.names);
      if (!name) continue;
      const built = buildBugProperty(schema[name], String(val));
      if (built) properties[name] = built;
    }
    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
        properties,
      } as any),
    );
    return res.json(parseBugLeakItem(created));
  } catch (error) {
    console.error("Stats bugleak create error:", error);
    return res.status(500).json({ error: "Failed to create bugleak item" });
  }
});

// DELETE /api/stats/bugleak/:id — BugLeak アーカイブ
app.delete("/api/stats/bugleak/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, archived: true }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Stats bugleak delete error:", error);
    return res.status(500).json({ error: "Failed to delete bugleak item" });
  }
});

// POST /api/stats/bugleak/:id/complete — 確認完了: tcResult + improvable + status + optional checklist
app.post("/api/stats/bugleak/:id/complete", async (req, res) => {
  const databaseId = process.env.NOTION_BUGLEAK_DATABASE_ID;
  if (!notion || !databaseId) return res.status(503).json({ error: "Notion API credentials not configured" });
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  const { tcResult, improvable, checklist } = req.body ?? {};
  try {
    const dataSourceId = await resolveBugLeakDataSource(databaseId);
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const schema: Record<string, any> = ds?.properties ?? {};
    const props: Record<string, any> = {};

    // tcResult → rich_text
    const tcName = pickSchemaName(schema, ["TestCenter確認結果"]);
    if (tcName && tcResult !== undefined) {
      const built = buildBugProperty(schema[tcName], String(tcResult));
      if (built) props[tcName] = built;
    }
    // improvable → select
    const impName = pickSchemaName(schema, ["改善可/不可"]);
    if (impName && improvable !== undefined) {
      const built = buildBugProperty(schema[impName], String(improvable));
      if (built) props[impName] = built;
    }
    // status → 確認完了
    const stName = pickSchemaName(schema, ["状態"]);
    if (stName) {
      const built = buildBugProperty(schema[stName], "確認完了");
      if (built) props[stName] = built;
    }
    // Create checklist item if title provided. 失敗時は確認完了にせずエラーを返す (入力を失わせない)
    const checklistId = checklist?.["テスト内容"]?.trim() ? await createChecklistItem(checklist) : null;
    // Link checklist if created
    if (checklistId) {
      const clName = pickSchemaName(schema, ["チェックリスト"]);
      if (clName) {
        const built = buildBugProperty(schema[clName], checklistId);
        if (built) props[clName] = built;
      }
    }

    await notion.pages.update({ page_id: pageId, properties: props } as any);
    return res.json({ ok: true, checklistId });
  } catch (error) {
    console.error("Stats bugleak complete error:", error);
    return res.status(500).json({ error: "Failed to complete bugleak item" });
  }
});

// GET /api/stats/bugleak/:id/children — 機能(画面)名 のページ本文 (障害の画像など) を簡易 HTML で返す
app.get("/api/stats/bugleak/:id/children", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    const html = await renderBlocksToHtml(req.params.id);
    return res.json({ html });
  } catch (error) {
    console.error("Stats bugleak children error:", error);
    return res.status(500).json({ error: "Failed to load bugleak children" });
  }
});

// GET /api/stats/bugleak/:id/checklist-title — resolve checklist relation titles
app.get("/api/stats/bugleak/:id/checklist-title", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion not configured" });
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  try {
    const page: any = await withNotionRetry("pages.retrieve", () =>
      notion!.pages.retrieve({ page_id: pageId }),
    );
    const clProp = page?.properties?.["チェックリスト"];
    if (clProp?.type !== "relation" || !clProp.relation?.length) {
      return res.json({ titles: [] });
    }
    const titles: string[] = [];
    // 詳細ダイアログで中身まで見せるため、属性と本文 (callout / 表など) も返す
    const items: { id: string; title: string; testType: string; system: string; comment: string; condition: string; viewpoints: string; html: string }[] = [];
    for (const rel of clProp.relation) {
      try {
        const linked: any = await withNotionRetry("pages.retrieve", () =>
          notion!.pages.retrieve({ page_id: rel.id }),
        );
        const lp = linked?.properties ?? {};
        let title = "";
        for (const val of Object.values(lp) as any[]) {
          if (val?.type === "title") { title = propertyToPlainText(val); break; }
        }
        titles.push(title || rel.id);
        let html = "";
        try { html = await renderBlocksToHtml(rel.id); } catch { /* 本文が取れなくても属性は見せる */ }
        items.push({
          id: rel.id,
          title: title || rel.id,
          testType: propertyToPlainText(lp["テスト種類"]),
          system: propertyToPlainText(lp["システム"]),
          comment: propertyToPlainText(lp["コメント"]),
          condition: propertyToPlainText(lp["適用条件"]),
          viewpoints: propertyToPlainText(lp["確認観点"]),
          html,
        });
      } catch { titles.push(rel.id); }
    }
    return res.json({ titles, items });
  } catch (error) {
    console.error("Checklist title error:", error);
    return res.status(500).json({ error: "Failed to fetch checklist titles" });
  }
});

// ── Checklist (NOTION_CHECKLIST_DATABASE_ID) ──

async function resolveChecklistDataSource(): Promise<string> {
  const databaseId = process.env.NOTION_CHECKLIST_DATABASE_ID;
  if (!notion || !databaseId) throw new Error("Checklist DB not configured");
  const database: any = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const dataSourceId = database?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) throw new Error("No data source found in NOTION_CHECKLIST_DATABASE_ID");
  return dataSourceId;
}

// 1件作成して id を返す。checklist 画面の新規と、品質管理の確認完了で共用
async function createChecklistItem(form: Record<string, unknown>): Promise<string> {
  const dataSourceId = await resolveChecklistDataSource();
  const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
  const schema: Record<string, any> = ds?.properties ?? {};
  const properties: Record<string, any> = {};
  for (const [key, val] of Object.entries(form)) {
    if (key === "id" || val === undefined || val === null) continue;
    const prop = schema[key];
    if (!prop) continue;
    const built = buildBugProperty(prop, String(val));
    if (built) properties[key] = built;
  }
  const created: any = await withNotionRetry("pages.create", () =>
    notion!.pages.create({
      parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
      properties,
    } as any),
  );
  return created.id;
}

// GET /api/stats/checklist — 全件 + スキーマ
app.get("/api/stats/checklist", async (_req, res) => {
  if (!notion || !process.env.NOTION_CHECKLIST_DATABASE_ID) {
    return res.status(503).json({ error: "Checklist DB not configured" });
  }
  try {
    const dataSourceId = await resolveChecklistDataSource();
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const schema: Record<string, any> = ds?.properties ?? {};

    const pages: any[] = [];
    let hasMore = true;
    let cursor: string | undefined = undefined;
    while (hasMore) {
      const r: any = await withNotionRetry("dataSources.query", () =>
        (notion as any).dataSources.query({ data_source_id: dataSourceId, start_cursor: cursor, page_size: 100 }),
      );
      pages.push(...r.results);
      hasMore = r.has_more;
      cursor = r.next_cursor ?? undefined;
    }

    const fields: Record<string, { type: string; options: string[] }> = {};
    for (const [name, prop] of Object.entries<any>(schema)) {
      const opts: string[] =
        prop.type === "select" ? (prop.select?.options ?? []).map((o: any) => o.name)
        : prop.type === "status" ? (prop.status?.options ?? []).map((o: any) => o.name)
        : prop.type === "multi_select" ? (prop.multi_select?.options ?? []).map((o: any) => o.name)
        : [];
      fields[name] = { type: prop.type, options: opts };
    }

    const titleKey = Object.keys(schema).find((k) => schema[k].type === "title") ?? "";
    const items = pages.map((page: any) => {
      const p = page?.properties ?? {};
      const row: Record<string, any> = { id: page?.id ?? "" };
      for (const [name, prop] of Object.entries<any>(p)) {
        if (prop.type === "relation") {
          row[name] = (prop.relation ?? []).map((r: any) => r.id);
        } else if (prop.type === "unique_id") {
          row[name] = String(prop.unique_id?.number ?? "");
        } else {
          row[name] = propertyToPlainText(prop);
        }
      }
      row._title = propertyToPlainText(p[titleKey]);
      row._createdTime = p["提出日"]?.created_time ?? page?.created_time ?? "";
      return row;
    });
    items.sort((a, b) => (b._createdTime > a._createdTime ? 1 : b._createdTime < a._createdTime ? -1 : 0));

    return res.json({ items, fields, titleKey });
  } catch (error) {
    console.error("Stats checklist list error:", error);
    return res.status(500).json({ error: "Failed to load checklist" });
  }
});

// GET /api/stats/checklist/:id/body — 本文 (図・表など) を HTML で返す。添付はファイル名のみ (中身は Notion で開く)
app.get("/api/stats/checklist/:id/body", async (req, res) => {
  const databaseId = process.env.NOTION_CHECKLIST_DATABASE_ID;
  if (!notion || !databaseId) return res.status(503).json({ error: "Checklist DB not configured" });
  try {
    if (!(await retrievePageInDatabase(req.params.id, databaseId))) return res.status(404).json({ error: "Checklist item not found" });
    const html = await renderBlocksToHtml(req.params.id, 0, { blocks: [] });
    return res.json({ html: html.replace(/<a href="\/api\/report-files\/[^"]*" download>(.*?)<\/a>/g, "$1") });
  } catch (error) {
    console.error("Stats checklist body error:", error);
    return res.status(500).json({ error: "Failed to load checklist body" });
  }
});

// POST /api/stats/checklist — 作成
app.post("/api/stats/checklist", async (req, res) => {
  if (!notion || !process.env.NOTION_CHECKLIST_DATABASE_ID) {
    return res.status(503).json({ error: "Checklist DB not configured" });
  }
  try {
    return res.json({ id: await createChecklistItem(req.body ?? {}) });
  } catch (error) {
    console.error("Stats checklist create error:", error);
    return res.status(500).json({ error: "Failed to create checklist item" });
  }
});

// POST /api/stats/checklist/:id/update — 更新
app.post("/api/stats/checklist/:id/update", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    const dataSourceId = await resolveChecklistDataSource();
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const schema: Record<string, any> = ds?.properties ?? {};
    const properties: Record<string, any> = {};
    for (const [key, val] of Object.entries(req.body ?? {})) {
      if (key === "id" || val === undefined || val === null) continue;
      const prop = schema[key];
      if (!prop) continue;
      const built = buildBugProperty(prop, String(val));
      if (built) properties[key] = built;
    }
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, properties }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Stats checklist update error:", error);
    return res.status(500).json({ error: "Failed to update checklist item" });
  }
});

// DELETE /api/stats/checklist/:id — アーカイブ
app.delete("/api/stats/checklist/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, archived: true }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Stats checklist delete error:", error);
    return res.status(500).json({ error: "Failed to delete checklist item" });
  }
});

// GET /api/stats/ai-reviews — AI実績レビュー一覧（構造化データ）
let aiReviewsCache: { data: any; ts: number } | null = null;
const AI_REVIEWS_CACHE_TTL = 5 * 60 * 1000;

app.get("/api/stats/ai-reviews", async (_req, res) => {
  const databaseId = process.env.NOTION_AI_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "AI database not configured" });
  }
  if (aiReviewsCache && Date.now() - aiReviewsCache.ts < AI_REVIEWS_CACHE_TTL) {
    return res.json(aiReviewsCache.data);
  }
  try {
    const db: any = await withNotionRetry("databases.retrieve", () =>
      notion!.databases.retrieve({ database_id: databaseId }),
    );
    const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) return res.status(500).json({ error: "No data source found" });

    const pages: any[] = [];
    let cursor: string | undefined;
    let hasMore = true;
    while (hasMore) {
      const r: any = await (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: cursor,
        page_size: 100,
      });
      pages.push(...(r.results ?? []));
      hasMore = r.has_more;
      cursor = r.next_cursor;
    }

    const items = pages.map((page: any) => {
      const props = page.properties ?? {};
      const title = (props["名称"]?.title ?? []).map((x: any) => x.plain_text).join("");
      const effortRaw = (props["工数改善（人日）"]?.rich_text ?? []).map((x: any) => x.plain_text).join("");
      const effortSaved = effortRaw ? parseFloat(effortRaw) || null : null;
      const createdTime = page.created_time ?? props["日期"]?.created_time ?? "";
      const createdBy = props["创建者"]?.created_by?.name ?? "";

      const totalScore = props["総合得点"]?.number ?? 0;
      const grade = props["等級"]?.select?.name ?? "";
      const totalCases = props["テスト総件数"]?.number ?? null;

      const dimScores = {
        req: props["要件追溯"]?.number ?? null,
        spec: props["規格忠実度"]?.number ?? null,
        type: props["テスト類型覆盖"]?.number ?? null,
        exec: props["可執行性"]?.number ?? null,
      };
      const dimensions = [
        ...(dimScores.req != null ? [{ name: "要件追溯と範囲", weight: "30%", score: dimScores.req }] : []),
        ...(dimScores.spec != null ? [{ name: "規格忠実度", weight: "20%", score: dimScores.spec }] : []),
        ...(dimScores.type != null ? [{ name: "テスト類型覆盖", weight: "25%", score: dimScores.type }] : []),
        ...(dimScores.exec != null ? [{ name: "可執行性", weight: "15%", score: dimScores.exec }] : []),
      ];

      const score = totalScore > 0 || dimensions.length > 0
        ? { total: totalScore, grade, dimensions }
        : null;

      const cr = props["Critical"]?.number ?? 0;
      const mj = props["Major"]?.number ?? 0;
      const mn = props["Minor"]?.number ?? 0;
      const inf = props["Info"]?.number ?? 0;
      const issues = (cr + mj + mn + inf > 0)
        ? { critical: cr, major: mj, minor: mn, info: inf, total: cr + mj + mn + inf }
        : null;

      return { id: page.id, title, effortSaved, createdTime, createdBy, totalCases, score, issues };
    });

    items.sort((a, b) => (b.createdTime || "").localeCompare(a.createdTime || ""));

    let totalEffort = 0;
    let scoreSum = 0;
    let scoreCount = 0;
    const gradeDistribution: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
    for (const item of items) {
      if (item.effortSaved) totalEffort += item.effortSaved;
      if (item.score) {
        scoreSum += item.score.total;
        scoreCount++;
        if (item.score.grade) gradeDistribution[item.score.grade] = (gradeDistribution[item.score.grade] || 0) + 1;
      }
    }

    const result = {
      items,
      summary: {
        totalReports: items.length,
        avgScore: scoreCount > 0 ? Math.round((scoreSum / scoreCount) * 10) / 10 : null,
        totalEffortSaved: totalEffort,
        gradeDistribution,
      },
    };
    aiReviewsCache = { data: result, ts: Date.now() };
    return res.json(result);
  } catch (error) {
    console.error("Stats AI reviews error:", error);
    return res.status(500).json({ error: "Failed to load AI reviews" });
  }
});

// GET /api/stats/ai-reviews/:id/html — 単一レビューの子ページ HTML
app.get("/api/stats/ai-reviews/:id/html", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    const html = await renderBlocksToHtml(req.params.id);
    return res.json({ html });
  } catch (error) {
    console.error("Stats AI review HTML error:", error);
    return res.status(500).json({ error: "Failed to load review HTML" });
  }
});

// ── データ統計 > 実績データ統計（NOTION_PERFORMANCE_DATABASE_ID。関連案件で進捗DBの子案件と関連付け） ──
// 旧実績表 (NOTION_ACHIEVEMENT_DATABASE_ID) とは別の DB。旧表を使う処理には触れない。
// 公式列は進捗DBから値を引くため表示のみ。画面から書き込むのは PERFORMANCE_EDITABLE_FIELDS だけ。
const PERFORMANCE_TITLE_FIELD = "CMDB";
const PERFORMANCE_RELATION_FIELD = "関連案件";
const PERFORMANCE_MY_ASSIGNEE_KEY = "ACHIEVEMENT_MY_ASSIGNEE"; // test_attribute の key
const PERFORMANCE_EDITABLE_FIELDS: Record<string, { name: string; integer: boolean }> = {
  cmdb: { name: PERFORMANCE_TITLE_FIELD, integer: false },
  comment: { name: "コメント", integer: false },
  confirmResult: { name: "確認結果", integer: false },
  stepCount: { name: "修正ステップ数", integer: true },
  japanTestCount: { name: "日本実施テスト件数", integer: true },
  japanNgCount: { name: "日本実施テストNG件数", integer: true },
};

let performanceDataSourceId: { databaseId: string; id: string } | null = null;

async function resolvePerformanceDataSource(databaseId: string): Promise<string> {
  if (performanceDataSourceId?.databaseId === databaseId) return performanceDataSourceId.id;
  const db: any = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const id = db?.data_sources?.[0]?.id as string | undefined;
  if (!id) throw new Error("No data source found in NOTION_PERFORMANCE_DATABASE_ID");
  performanceDataSourceId = { databaseId, id };
  return id;
}

// 子案件1件に対応する実績行を作る。CMDB は暫定で子案件名を入れる。
async function createPerformanceRow(databaseId: string, caseId: string, caseName: string): Promise<string> {
  const dataSourceId = await resolvePerformanceDataSource(databaseId);
  const created: any = await withNotionRetry("pages.create (performance)", () =>
    notion!.pages.create({
      parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
      properties: {
        [PERFORMANCE_TITLE_FIELD]: { title: [{ type: "text", text: { content: caseName } }] },
        [PERFORMANCE_RELATION_FIELD]: { relation: [{ id: caseId }] },
      } as any,
    } as any),
  );
  return created.id;
}

// 子案件を削除したときに、その案件に関連付いた実績行をアーカイブする。
async function archivePerformanceRowsByCase(databaseId: string, caseId: string): Promise<number> {
  const dataSourceId = await resolvePerformanceDataSource(databaseId);
  const response: any = await withNotionRetry("dataSources.query (performance by case)", () =>
    notion!.dataSources.query({
      data_source_id: dataSourceId,
      filter: { property: PERFORMANCE_RELATION_FIELD, relation: { contains: caseId } } as any,
      page_size: 100,
    }),
  );
  const pages: any[] = response?.results ?? [];
  for (const page of pages) {
    await withNotionRetry("pages.update (archive performance)", () =>
      notion!.pages.update({ page_id: page.id, archived: true }),
    );
  }
  return pages.length;
}

// GET /api/stats/performance — 実績行・関連案件の値・実績行の無い子案件を返す。
// 整合性判定と「自分担当を除外」の絞り込みは画面側で行う (データは書き換えない)。
app.get("/api/stats/performance", async (req, res) => {
  const databaseId = process.env.NOTION_PERFORMANCE_DATABASE_ID;
  const progressDbId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId || !progressDbId) {
    return res.status(503).json({ error: "Performance database not configured" });
  }
  try {
    const forceRefresh = req.query.refresh === "true";
    const dataSourceId = await resolvePerformanceDataSource(databaseId);
    const [pages, progressItems] = await Promise.all([
      (async () => {
        const all: any[] = [];
        let cursor: string | undefined;
        do {
          const c = cursor;
          const r: any = await withNotionRetry("dataSources.query (performance)", () =>
            notion!.dataSources.query({ data_source_id: dataSourceId, start_cursor: c, page_size: 100 }),
          );
          all.push(...(r.results ?? []));
          cursor = r.has_more ? r.next_cursor ?? undefined : undefined;
        } while (cursor);
        return all;
      })(),
      queryAllProgressItems(progressDbId, forceRefresh),
    ]);

    const editableNames = new Set(Object.values(PERFORMANCE_EDITABLE_FIELDS).map((f) => f.name));
    const linkedCaseIds = new Set<string>();
    const items = pages.map((page: any) => {
      const p = page.properties ?? {};
      const editable: Record<string, string> = {};
      for (const [key, f] of Object.entries(PERFORMANCE_EDITABLE_FIELDS)) {
        editable[key] = propertyToPlainText(p[f.name]);
      }
      // 公式列など表示専用の値 (列名 → 文字列)
      const readonly: Record<string, string> = {};
      for (const [name, prop] of Object.entries<any>(p)) {
        if (editableNames.has(name) || name === PERFORMANCE_RELATION_FIELD) continue;
        if (prop?.type === "formula" || prop?.type === "number") readonly[name] = propertyToPlainText(prop);
      }
      const caseIds = extractRelationIds(p[PERFORMANCE_RELATION_FIELD]);
      caseIds.forEach((id) => linkedCaseIds.add(id));
      return { id: page.id, ...editable, readonly, caseIds };
    });

    // 関連案件の値 (整合性・担当者判定用)
    const byId = new Map(progressItems.map((it) => [it.id, it]));
    const toCase = (it: ProgressItem) => ({
      id: it.id,
      month: it.month,
      system: it.system,
      projectName: it.projectName,
      assignee: it.assignee,
      status: it.status,
      japanCaseCount: it.japanCaseCount,
      japanBugCount: it.japanBugCount,
    });
    const cases: Record<string, ReturnType<typeof toCase>> = {};
    for (const item of items) {
      for (const id of item.caseIds) {
        const c = byId.get(id);
        if (c) cases[id] = toCase(c);
      }
    }

    // 子案件 = 親案件から子案件として参照され、自身は子を持たない行 (resolveLeafCases と同じ考え方)
    const childIds = new Set(progressItems.flatMap((it) => it.childProjectIds));
    const unlinked = progressItems
      .filter((it) => childIds.has(it.id) && it.childProjectIds.length === 0 && !linkedCaseIds.has(it.id))
      .map(toCase);

    // 「自分担当の案件を除外」の担当者は test_attribute の ACHIEVEMENT_MY_ASSIGNEE 行。取れなければ除外を無効にする
    let myAssignee = "";
    const configDbId = process.env.NOTION_ENV_VERSION_DATABASE_ID;
    if (configDbId) {
      try {
        myAssignee = (await queryConfigTable(configDbId))[PERFORMANCE_MY_ASSIGNEE_KEY]?.value ?? "";
      } catch (e) {
        console.error("Stats performance: config read failed:", e);
      }
    }
    return res.json({ items, cases, unlinked, myAssignee });
  } catch (error) {
    console.error("Stats performance error:", error);
    return res.status(500).json({ error: "Failed to load performance data" });
  }
});

// POST /api/stats/performance — 実績行の無い子案件に実績行を追加 (body: { caseIds: string[] })
app.post("/api/stats/performance", async (req, res) => {
  const databaseId = process.env.NOTION_PERFORMANCE_DATABASE_ID;
  const progressDbId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId || !progressDbId) {
    return res.status(503).json({ error: "Performance database not configured" });
  }
  const caseIds: unknown = req.body?.caseIds;
  if (!Array.isArray(caseIds) || caseIds.length === 0 || !caseIds.every((id) => typeof id === "string" && id)) {
    return res.status(400).json({ error: "caseIds is required" });
  }
  try {
    const progressItems = await queryAllProgressItems(progressDbId);
    const byId = new Map(progressItems.map((it) => [it.id, it]));
    const created: string[] = [];
    const failed: string[] = [];
    // Notion のレート制限を避けるため 1件ずつ作成する
    for (const caseId of caseIds as string[]) {
      const c = byId.get(caseId);
      if (!c) { failed.push(caseId); continue; }
      try {
        created.push(await createPerformanceRow(databaseId, caseId, c.projectName));
      } catch (e) {
        console.error("Stats performance create failed:", caseId, e);
        failed.push(caseId);
      }
    }
    return res.json({ created: created.length, failed });
  } catch (error) {
    console.error("Stats performance create error:", error);
    return res.status(500).json({ error: "Failed to create performance rows" });
  }
});

// POST /api/stats/performance/:id/update — 編集可能列だけを更新 (body のキーは PERFORMANCE_EDITABLE_FIELDS)
app.post("/api/stats/performance/:id/update", async (req, res) => {
  if (!notion || !process.env.NOTION_PERFORMANCE_DATABASE_ID) {
    return res.status(503).json({ error: "Performance database not configured" });
  }
  const properties: Record<string, any> = {};
  for (const [key, f] of Object.entries(PERFORMANCE_EDITABLE_FIELDS)) {
    const raw = req.body?.[key];
    if (raw === undefined || raw === null) continue;
    const v = String(raw).trim();
    if (f.integer) {
      if (v !== "" && !/^\d+$/.test(v)) {
        return res.status(400).json({ error: `${f.name} は0以上の整数で入力してください` });
      }
      properties[f.name] = { number: v === "" ? null : Number(v) };
    } else if (f.name === PERFORMANCE_TITLE_FIELD) {
      if (!v) return res.status(400).json({ error: `${f.name} は必須です` });
      properties[f.name] = { title: [{ type: "text", text: { content: v } }] };
    } else {
      properties[f.name] = { rich_text: v ? [{ type: "text", text: { content: v } }] : [] };
    }
  }
  if (Object.keys(properties).length === 0) {
    return res.status(400).json({ error: "No editable fields" });
  }
  try {
    await withNotionRetry("pages.update (performance)", () =>
      notion!.pages.update({ page_id: req.params.id, properties }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Stats performance update error:", error);
    return res.status(500).json({ error: "Failed to update performance row" });
  }
});

// DELETE /api/stats/performance/:id — 実績行のみアーカイブ (子案件は触らない)
app.delete("/api/stats/performance/:id", async (req, res) => {
  if (!notion || !process.env.NOTION_PERFORMANCE_DATABASE_ID) {
    return res.status(503).json({ error: "Performance database not configured" });
  }
  try {
    await withNotionRetry("pages.update (archive performance)", () =>
      notion!.pages.update({ page_id: req.params.id, archived: true }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Stats performance delete error:", error);
    return res.status(500).json({ error: "Failed to delete performance row" });
  }
});

// ── 品質管理 > AI指摘分析（AI指摘明細 DB。案件は NOTION_AI_DATABASE_ID と関連付け） ──
const AI_ISSUE_JUDGEMENTS = ["有効", "無効", "その他"];
const AI_ISSUE_LEVELS = ["Critical", "Major", "Minor", "Info"];
const AI_ISSUE_DIMENSIONS = ["要件追溯と範囲", "規格忠実度", "テスト類型覆盖", "可執行性", "日本語表現"];
const AI_ISSUE_REASON_MAX = 2000; // Notion rich_text 1要素の上限
let aiIssuesCache: { data: any; ts: number } | null = null;

// 再レビュー：2回目以降のレビューで、有効な指摘が直ったかを確認した結果
const FIX_DONE = "修正済";
const FIX_NOT_DONE = "未修正";
const FIX_RESULTS = [FIX_DONE, FIX_NOT_DONE, "要確認"];
const RECHECK_MAX_ROUND = 3;
const RECHECK_BASIS_MAX = 1000;
// 工数改善の自動計算：AI が判定できた件数 × 1件の標準時間（分）。設定表の recheck_minutes があればその値を使う
const RECHECK_MINUTES_DEFAULT = 10;
const RECHECK_MINUTES_KEY = "recheck_minutes";
const MINUTES_PER_DAY = 8 * 60;

interface ShanghaiCheck { id: string; round: number | null; result: string; basis: string }

const plainId = (id: string) => id.replace(/-/g, "");

// 案件表「上海側確認結果」：1行＝1指摘「<指摘ページID> | 2次 | 修正済 | 根拠」（ニーズ管理 DB には書き込まない）
function parseShanghaiChecks(text: string): ShanghaiCheck[] {
  return text.split("\n").flatMap((line) => {
    const [id = "", round = "", result = "", ...basis] = line.split("|").map((x) => x.trim());
    if (!id || !FIX_RESULTS.includes(result)) return [];
    return [{ id, round: parseInt(round, 10) || null, result, basis: basis.join(" | ") }];
  });
}

function shanghaiChecksToRichText(checks: ShanghaiCheck[]) {
  return checks.map((c) => ({
    type: "text",
    text: { content: `${c.id} | ${c.round ? `${c.round}次` : "-"} | ${c.result} | ${c.basis.replace(/\s*\n\s*/g, " ")}\n` },
  }));
}

const toRichText = (text: string) => (text ? [{ type: "text", text: { content: text } }] : []);

async function loadRecheckMinutes(): Promise<number> {
  const databaseId = process.env.NOTION_ENV_VERSION_DATABASE_ID;
  if (!databaseId) return RECHECK_MINUTES_DEFAULT;
  try {
    const minutes = Number((await queryConfigTable(databaseId))[RECHECK_MINUTES_KEY]?.value);
    return minutes > 0 ? minutes : RECHECK_MINUTES_DEFAULT;
  } catch (error) {
    console.error("Recheck minutes query error:", error);
    return RECHECK_MINUTES_DEFAULT;
  }
}

async function queryAllPages(databaseId: string): Promise<any[]> {
  const db: any = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) throw new Error(`No data source found in ${databaseId}`);
  const pages: any[] = [];
  let cursor: string | undefined;
  let hasMore = true;
  while (hasMore) {
    const r: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({ data_source_id: dataSourceId, start_cursor: cursor, page_size: 100 }),
    );
    pages.push(...(r.results ?? []));
    hasMore = r.has_more;
    cursor = r.next_cursor ?? undefined;
  }
  return pages;
}

// 上海側指摘：案件管理で追加した指摘（ニーズ管理 DB の 分野=指摘、状態≠中止）。
// 関連案件（案件管理の案件）の「案件名」先頭の CMDB 番号で、AI レビュー案件と突き合わせる
async function loadShanghaiIssues() {
  if (!notion || !process.env.NOTION_NEEDS_DATABASE_ID) return [];
  const dataSourceId = await resolveNeedsDataSource();
  const pages: any[] = [];
  let cursor: string | undefined;
  let hasMore = true;
  while (hasMore) {
    const r: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: cursor,
        page_size: 100,
        filter: { property: "分野", multi_select: { contains: "指摘" } },
      }),
    );
    pages.push(...(r.results ?? []));
    hasMore = !!r.has_more;
    cursor = r.next_cursor ?? undefined;
  }
  const rows = pages
    .map((page: any) => {
      const p = page.properties ?? {};
      return {
        id: page.id as string,
        url: page.url ?? "",
        title: propertyToPlainText(p["ニーズ"]),
        status: p["状態"]?.status?.name ?? "",
        priority: p["優先度"]?.select?.name ?? "",
        requester: propertyToPlainText(p["請求者"]),
        createdTime: p["提出日"]?.created_time ?? page.created_time ?? "",
        entityId: extractRelationIds(p["関連案件"])[0] ?? "",
      };
    })
    .filter((n) => n.status !== "中止" && n.entityId);

  // 関連案件ごとに案件名を1回だけ取得して CMDB 番号を引く
  const cmdbByEntity = new Map<string, string>();
  for (const entityId of new Set(rows.map((n) => n.entityId))) {
    try {
      const page: any = await withNotionRetry("pages.retrieve", () => notion!.pages.retrieve({ page_id: entityId }));
      cmdbByEntity.set(entityId, extractCmdbNo(propertyToPlainText(page?.properties?.["案件名"])));
    } catch (error) {
      console.error("Quality shanghai case lookup error:", entityId, error);
    }
  }
  return rows
    .map(({ entityId, ...n }) => ({ ...n, cmdb: cmdbByEntity.get(entityId) ?? "" }))
    .filter((n) => n.cmdb)
    .sort((a, b) => (a.createdTime < b.createdTime ? -1 : a.createdTime > b.createdTime ? 1 : 0));
}

// GET /api/quality/ai-issues — 指摘一覧＋関連案件（?refresh=1 でキャッシュを無視）
app.get("/api/quality/ai-issues", async (req, res) => {
  const issueDbId = process.env.NOTION_AI_ISSUE_DATABASE_ID;
  const caseDbId = process.env.NOTION_AI_DATABASE_ID;
  if (!notion || !issueDbId || !caseDbId) {
    return res.status(503).json({ error: "AI issue database not configured" });
  }
  if (req.query.refresh !== "1" && aiIssuesCache && Date.now() - aiIssuesCache.ts < AI_REVIEWS_CACHE_TTL) {
    return res.json(aiIssuesCache.data);
  }
  try {
    const [issuePages, casePages, recheckMinutes] = await Promise.all([
      queryAllPages(issueDbId), queryAllPages(caseDbId), loadRecheckMinutes(),
    ]);
    const cases = casePages.map((page: any) => {
      const p = page.properties ?? {};
      return {
        id: page.id as string,
        title: propertyToPlainText(p["名称"]),
        month: propertyToPlainText(p["案件月次"]),
        url: page.url ?? "",
        totalScore: p["総合得点"]?.number ?? null,
        grade: p["等級"]?.select?.name ?? "",
        effortSaved: propertyToPlainText(p["工数改善（人日）"]),
        totalCases: p["テスト総件数"]?.number ?? null,
        dimScores: {
          要件追溯: p["要件追溯"]?.number ?? null,
          規格忠実度: p["規格忠実度"]?.number ?? null,
          テスト類型: p["テスト類型覆盖"]?.number ?? null,
          可執行性: p["可執行性"]?.number ?? null,
          // 新設の評価標準。既存案件は 100 が入力済み
          日本語表現: p["日本語表現"]?.number ?? null,
        },
        feedback: propertyToPlainText(p["フィードバック"]),
        // レビュー回数が空の案件は1次レビューのみ
        reviewRound: p["レビュー回数"]?.number ?? 1,
        // 再レビューで節約した工数（人日）
        recheckEffort: ((p["AI確認件数"]?.number ?? 0) * recheckMinutes) / MINUTES_PER_DAY,
        shanghaiChecks: parseShanghaiChecks(propertyToPlainText(p["上海側確認結果"])),
      };
    });
    const items = issuePages.map((page: any) => {
      const p = page.properties ?? {};
      return {
        id: page.id as string,
        url: page.url ?? "",
        caseId: (p["案件"]?.relation ?? [])[0]?.id ?? "",
        no: propertyToPlainText(p["指摘番号"]),
        level: propertyToPlainText(p["重要度"]),
        dimension: propertyToPlainText(p["評価標準"]),
        problem: propertyToPlainText(p["問題"]),
        tc: propertyToPlainText(p["該当TC"]),
        fix: propertyToPlainText(p["修正案"]),
        other: propertyToPlainText(p["その他記載"]),
        judgement: propertyToPlainText(p["人工判断"]),
        reason: propertyToPlainText(p["判断理由"]),
        // 担当者＝有効な指摘の対応者、管理者＝未判断の指摘の判断者（メールアドレス）
        assignees: peopleToEmails(p["担当者"]).split(", ").filter(Boolean),
        managers: peopleToEmails(p["管理者"]).split(", ").filter(Boolean),
        handled: propertyToPlainText(p["対応状況"]) === "対応済",
        foundRound: p["発見回"]?.number ?? 1,
        checkRound: p["確認回"]?.number ?? null,
        fixResult: propertyToPlainText(p["修正結果"]),
        fixBasis: propertyToPlainText(p["確認根拠"]),
        createdTime: page.created_time ?? "",
      };
    });
    items.sort((a, b) => (a.createdTime < b.createdTime ? -1 : a.createdTime > b.createdTime ? 1 : 0));
    // 上海側指摘は取得に失敗しても AI 指摘の表示は止めない
    const shanghaiIssues = await loadShanghaiIssues().catch((error) => {
      console.error("Quality shanghai issues error:", error);
      return [];
    });
    const data = { items, cases, shanghaiIssues };
    aiIssuesCache = { data, ts: Date.now() };
    return res.json(data);
  } catch (error) {
    console.error("Quality AI issues error:", error);
    return res.status(500).json({ error: "Failed to load AI issues" });
  }
});

// POST /api/quality/ai-issues/:id/update — 人工判断・判断理由のみ更新
app.post("/api/quality/ai-issues/:id/update", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const judgement = String(req.body?.judgement ?? "").trim();
  const reason = String(req.body?.reason ?? "").trim();
  if (judgement && !AI_ISSUE_JUDGEMENTS.includes(judgement)) {
    return res.status(400).json({ error: "invalid judgement" });
  }
  if (reason.length > AI_ISSUE_REASON_MAX) {
    return res.status(400).json({ error: `reason must be ${AI_ISSUE_REASON_MAX} characters or less` });
  }
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: {
          "人工判断": { select: judgement ? { name: judgement } : null },
          "判断理由": { rich_text: reason ? [{ type: "text", text: { content: reason } }] : [] },
        } as any,
      }),
    );
    aiIssuesCache = null;
    return res.json({ ok: true, judgement, reason });
  } catch (error) {
    console.error("Quality AI issue update error:", error);
    return res.status(500).json({ error: "Failed to update AI issue" });
  }
});

// POST /api/quality/ai-issues/:id/handled — 担当者の対応状況（対応済／未対応）を更新
app.post("/api/quality/ai-issues/:id/handled", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const handled = req.body?.handled === true;
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: { "対応状況": { select: { name: handled ? "対応済" : "未対応" } } } as any,
      }),
    );
    aiIssuesCache = null;
    return res.json({ ok: true, handled });
  } catch (error) {
    console.error("Quality AI issue handled error:", error);
    return res.status(500).json({ error: "Failed to update handled status" });
  }
});

// 修正結果の更新内容。未修正なら担当者の ToDo に戻す
function fixResultProperties(result: string) {
  return {
    "修正結果": { select: result ? { name: result } : null },
    ...(result === FIX_NOT_DONE ? { "対応状況": { select: { name: "未対応" } } } : {}),
  };
}

// POST /api/quality/ai-issues/:id/fix-result — 修正結果を人が直す（空文字＝未確認に戻す）
app.post("/api/quality/ai-issues/:id/fix-result", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const result = String(req.body?.result ?? "").trim();
  if (result && !FIX_RESULTS.includes(result)) return res.status(400).json({ error: "invalid result" });
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, properties: fixResultProperties(result) as any }),
    );
    aiIssuesCache = null;
    return res.json({ ok: true, result });
  } catch (error) {
    console.error("Quality AI issue fix result error:", error);
    return res.status(500).json({ error: "Failed to update fix result" });
  }
});

// POST /api/quality/ai-cases/:id/shanghai-result — 上海側指摘の修正結果を人が直す（空文字＝未確認に戻す）
app.post("/api/quality/ai-cases/:id/shanghai-result", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const issueId = String(req.body?.issueId ?? "").trim();
  const result = String(req.body?.result ?? "").trim();
  if (!/^[0-9a-f-]{32,36}$/i.test(issueId)) return res.status(400).json({ error: "invalid issueId" });
  if (result && !FIX_RESULTS.includes(result)) return res.status(400).json({ error: "invalid result" });
  try {
    const page: any = await withNotionRetry("pages.retrieve", () => notion!.pages.retrieve({ page_id: req.params.id }));
    const checks = parseShanghaiChecks(propertyToPlainText(page.properties?.["上海側確認結果"]));
    const prev = checks.find((c) => plainId(c.id) === plainId(issueId));
    const next = checks.filter((c) => c !== prev);
    if (result) next.push({ id: issueId, round: prev?.round ?? null, result, basis: prev?.basis ?? "" });
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: { "上海側確認結果": { rich_text: shanghaiChecksToRichText(next) } } as any,
      }),
    );
    aiIssuesCache = null;
    return res.json({ ok: true, shanghaiChecks: next });
  } catch (error) {
    console.error("Quality shanghai result error:", error);
    return res.status(500).json({ error: "Failed to update shanghai result" });
  }
});

// POST /api/quality/ai-cases/:id/recheck — 再レビュー（2次・3次）の結果を登録する。
// body: { round, issues: [{id,result,basis}], shanghai: [{id,result,basis}], newIssues: [{no,level,dimension,problem,tc,fix,other}] }
// 案件ページは最後に更新するため、途中で失敗しても同じ内容で再実行できる
app.post("/api/quality/ai-cases/:id/recheck", async (req, res) => {
  const issueDbId = process.env.NOTION_AI_ISSUE_DATABASE_ID;
  if (!notion || !issueDbId) return res.status(503).json({ error: "AI issue database not configured" });
  const text = (v: unknown) => String(v ?? "").trim();
  const round = Number(req.body?.round);
  const toChecks = (list: unknown) =>
    (Array.isArray(list) ? list : []).map((x: any) => ({ id: text(x?.id), result: text(x?.result), basis: text(x?.basis) }));
  const issues = toChecks(req.body?.issues);
  const shanghai = toChecks(req.body?.shanghai);
  const newIssues = (Array.isArray(req.body?.newIssues) ? req.body.newIssues : []).map((x: any) => ({
    no: text(x?.no), level: text(x?.level), dimension: text(x?.dimension), problem: text(x?.problem),
    tc: text(x?.tc), fix: text(x?.fix), other: text(x?.other),
  }));
  if (!Number.isInteger(round) || round < 2 || round > RECHECK_MAX_ROUND) {
    return res.status(400).json({ error: `round must be 2 to ${RECHECK_MAX_ROUND}` });
  }
  if ([...issues, ...shanghai].some((c) => !c.id || !FIX_RESULTS.includes(c.result) || !c.basis || c.basis.length > RECHECK_BASIS_MAX)) {
    return res.status(400).json({ error: `each check needs id, result and basis (${RECHECK_BASIS_MAX} characters or less)` });
  }
  if (new Set([...issues, ...shanghai].map((c) => plainId(c.id))).size !== issues.length + shanghai.length) {
    return res.status(400).json({ error: "duplicate id" });
  }
  if (newIssues.some((n: any) => !n.no || !n.problem || !AI_ISSUE_LEVELS.includes(n.level) || !AI_ISSUE_DIMENSIONS.includes(n.dimension)
    || Object.values(n).some((v) => (v as string).length > AI_ISSUE_REASON_MAX))) {
    return res.status(400).json({ error: "invalid newIssues" });
  }
  try {
    const casePage: any = await withNotionRetry("pages.retrieve", () => notion!.pages.retrieve({ page_id: req.params.id }));
    const caseProps = casePage.properties ?? {};
    const currentRound = caseProps["レビュー回数"]?.number ?? 1;
    if (round !== currentRound && round !== currentRound + 1) {
      return res.status(409).json({ error: `current round is ${currentRound}` });
    }
    const caseId = plainId(req.params.id);
    const [allIssuePages, allShanghai] = await Promise.all([queryAllPages(issueDbId), loadShanghaiIssues()]);
    const issuePages = allIssuePages.filter((page: any) => plainId(page.properties?.["案件"]?.relation?.[0]?.id ?? "") === caseId);
    const cmdb = extractCmdbNo(propertyToPlainText(caseProps["名称"]));
    const shanghaiIds = new Set(allShanghai.filter((n) => n.cmdb === cmdb).map((n) => plainId(n.id)));
    const checks = parseShanghaiChecks(propertyToPlainText(caseProps["上海側確認結果"]));

    const unjudged = issuePages.filter((page: any) =>
      !propertyToPlainText(page.properties["人工判断"]) && page.properties["発見回"]?.number !== round).length;
    if (unjudged > 0) return res.status(409).json({ error: `${unjudged} issues are not judged yet` });

    const validPages = new Map<string, any>(
      issuePages.filter((page: any) => propertyToPlainText(page.properties["人工判断"]) === "有効").map((page: any) => [plainId(page.id), page]),
    );
    if (issues.some((c) => !validPages.has(plainId(c.id))) || shanghai.some((c) => !shanghaiIds.has(plainId(c.id)))) {
      return res.status(400).json({ error: "some ids are not valid issues of this case" });
    }
    // 確認漏れの防止：まだ修正済でない指摘は、この回ですべて確認する（今回見つけた指摘と、この回で確認済みの指摘は除く）
    const sent = new Set([...issues, ...shanghai].map((c) => plainId(c.id)));
    const missing = [
      ...[...validPages].filter(([, page]) =>
        propertyToPlainText(page.properties["修正結果"]) !== FIX_DONE
        && page.properties["確認回"]?.number !== round && page.properties["発見回"]?.number !== round).map(([id]) => id),
      ...[...shanghaiIds].filter((id) => {
        const c = checks.find((x) => plainId(x.id) === id);
        return c?.result !== FIX_DONE && c?.round !== round;
      }),
    ].filter((id) => !sent.has(id));
    if (missing.length > 0) return res.status(400).json({ error: `${missing.length} issues are not checked`, missing });

    // 節約した工数の対象＝AI が判定できた件数（要確認は人が見るため除く）。同じ回の再実行では二重に数えない
    const redo = round === currentRound;
    const counted = [
      ...issues.filter((c) => !redo || validPages.get(plainId(c.id)).properties["確認回"]?.number !== round),
      ...shanghai.filter((c) => !redo || checks.find((x) => plainId(x.id) === plainId(c.id))?.round !== round),
    ].filter((c) => c.result === FIX_DONE || c.result === FIX_NOT_DONE).length;

    for (const c of issues) {
      await withNotionRetry("pages.update", () =>
        notion!.pages.update({
          page_id: c.id,
          properties: { ...fixResultProperties(c.result), "確認回": { number: round }, "確認根拠": { rich_text: toRichText(c.basis) } } as any,
        }),
      );
    }

    // 修正が原因の新しい指摘。担当者・管理者は同じ案件の指摘から引き継ぐ
    const existingNos = new Set(
      issuePages.filter((page: any) => page.properties["発見回"]?.number === round).map((page: any) => propertyToPlainText(page.properties["指摘番号"])),
    );
    const peopleOf = (key: string) => {
      const people = issuePages.map((page: any) => page.properties[key]?.people ?? []).find((list: any[]) => list.length > 0) ?? [];
      return { people: people.map((x: any) => ({ id: x.id })) };
    };
    const toCreate = newIssues.filter((n: any) => !existingNos.has(n.no));
    if (toCreate.length > 0) {
      const db: any = await withNotionRetry("databases.retrieve", () => notion!.databases.retrieve({ database_id: issueDbId }));
      const dataSourceId = db?.data_sources?.[0]?.id as string;
      for (const n of toCreate) {
        await notion!.pages.create({
          parent: { type: "data_source_id", data_source_id: dataSourceId },
          properties: {
            "問題": { title: toRichText(n.problem) },
            "案件": { relation: [{ id: req.params.id }] },
            "指摘番号": { rich_text: toRichText(n.no) },
            "重要度": { select: { name: n.level } },
            "評価標準": { select: { name: n.dimension } },
            "該当TC": { rich_text: toRichText(n.tc) },
            "修正案": { rich_text: toRichText(n.fix) },
            "その他記載": { rich_text: toRichText(n.other) },
            "担当者": peopleOf("担当者"),
            "管理者": peopleOf("管理者"),
            "発見回": { number: round },
          },
        } as any);
      }
    }

    const shanghaiSent = new Set(shanghai.map((c) => plainId(c.id)));
    const nextChecks = [...checks.filter((c) => !shanghaiSent.has(plainId(c.id))), ...shanghai.map((c) => ({ ...c, round }))];
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: {
          "レビュー回数": { number: round },
          "AI確認件数": { number: (caseProps["AI確認件数"]?.number ?? 0) + counted },
          "上海側確認結果": { rich_text: shanghaiChecksToRichText(nextChecks) },
        } as any,
      }),
    );
    return res.json({ ok: true, round, checked: issues.length + shanghai.length, counted, created: toCreate.length });
  } catch (error) {
    console.error("Quality AI case recheck error:", error);
    return res.status(500).json({ error: "Failed to save recheck results" });
  } finally {
    aiIssuesCache = null;
  }
});

// POST /api/quality/ai-cases/:id/feedback — 案件（AI・指摘/レビュー/課題）のフィードバックを更新
app.post("/api/quality/ai-cases/:id/feedback", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const feedback = String(req.body?.feedback ?? "").trim();
  if (feedback.length > AI_ISSUE_REASON_MAX) {
    return res.status(400).json({ error: `feedback must be ${AI_ISSUE_REASON_MAX} characters or less` });
  }
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: {
          "フィードバック": { rich_text: feedback ? [{ type: "text", text: { content: feedback } }] : [] },
        } as any,
      }),
    );
    aiIssuesCache = null;
    return res.json({ ok: true, feedback });
  } catch (error) {
    console.error("Quality AI case feedback error:", error);
    return res.status(500).json({ error: "Failed to update feedback" });
  }
});

// ── 品質管理 > AI設計書（AIテスト設計書成果物 DB。1行＝1成果物、案件進捗管理表と関連付け） ──
let aiDesignsCache: { data: any; ts: number } | null = null;

// GET /api/quality/ai-designs — 成果物一覧（?refresh=1 でキャッシュを無視）
app.get("/api/quality/ai-designs", async (req, res) => {
  const databaseId = process.env.NOTION_AI_DESIGN_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "AI design database not configured" });
  }
  if (req.query.refresh !== "1" && aiDesignsCache && Date.now() - aiDesignsCache.ts < AI_REVIEWS_CACHE_TTL) {
    return res.json(aiDesignsCache.data);
  }
  try {
    const pages = await queryAllPages(databaseId);
    const rows = pages.map((page: any) => {
      const p = page.properties ?? {};
      return {
        id: page.id as string,
        url: page.url ?? "",
        title: propertyToPlainText(p["名称"]),
        month: propertyToPlainText(p["案件月次"]),
        effortSaved: (p["工数改善（人日）"]?.number ?? null) as number | null,
        manualEffort: (p["手動作成予定工数（人日）"]?.number ?? null) as number | null,
        aiEffort: (p["AI作成実績工数（人日）"]?.number ?? null) as number | null,
        caseCount: (p["case件数"]?.number ?? null) as number | null,
        feedback: propertyToPlainText(p["フィードバック"]),
        createdTime: page.created_time ?? "",
        caseIds: extractRelationIds(p["案件進捗管理表"]),
      };
    });
    // 関連案件の案件名は1件ずつ1回だけ取得する（取得できなければ名称なしで表示を続ける）
    const nameById = new Map<string, string>();
    for (const id of new Set(rows.flatMap((r) => r.caseIds))) {
      try {
        const page: any = await withNotionRetry("pages.retrieve", () => notion!.pages.retrieve({ page_id: id }));
        nameById.set(id, propertyToPlainText(page?.properties?.["案件名"]));
      } catch (error) {
        console.error("Quality AI design case lookup error:", id, error);
      }
    }
    const items = rows
      .map(({ caseIds, ...r }) => ({ ...r, caseNames: caseIds.map((id) => nameById.get(id) ?? "").filter(Boolean) }))
      .sort((a, b) => b.month.localeCompare(a.month) || b.createdTime.localeCompare(a.createdTime));
    const data = { items };
    aiDesignsCache = { data, ts: Date.now() };
    return res.json(data);
  } catch (error) {
    console.error("Quality AI designs error:", error);
    return res.status(500).json({ error: "Failed to load AI designs" });
  }
});

// POST /api/quality/ai-designs/:id/feedback — 成果物のフィードバックを更新
app.post("/api/quality/ai-designs/:id/feedback", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  const feedback = String(req.body?.feedback ?? "").trim();
  if (feedback.length > AI_ISSUE_REASON_MAX) {
    return res.status(400).json({ error: `feedback must be ${AI_ISSUE_REASON_MAX} characters or less` });
  }
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: {
          "フィードバック": { rich_text: feedback ? [{ type: "text", text: { content: feedback } }] : [] },
        } as any,
      }),
    );
    aiDesignsCache = null;
    return res.json({ ok: true, feedback });
  } catch (error) {
    console.error("Quality AI design feedback error:", error);
    return res.status(500).json({ error: "Failed to update feedback" });
  }
});

// ── 品質管理 > AI資料（Skills／関連使用手順／関連調査。一覧のみで本文は Notion で開く） ──
let aiDocsCache: { data: any; ts: number } | null = null;

// GET /api/quality/ai-docs — 3つの DB の一覧（?refresh=1 でキャッシュを無視）
app.get("/api/quality/ai-docs", async (req, res) => {
  const skillDbId = process.env.NOTION_AI_SKILL_DATABASE_ID;
  const manualDbId = process.env.NOTION_AI_MANUAL_DATABASE_ID;
  const researchDbId = process.env.NOTION_AI_RESEARCH_DATABASE_ID;
  if (!notion || !skillDbId || !manualDbId || !researchDbId) {
    return res.status(503).json({ error: "AI docs databases not configured" });
  }
  if (req.query.refresh !== "1" && aiDocsCache && Date.now() - aiDocsCache.ts < AI_REVIEWS_CACHE_TTL) {
    return res.json(aiDocsCache.data);
  }
  try {
    const [skillPages, manualPages, researchPages] = await Promise.all(
      [skillDbId, manualDbId, researchDbId].map((id) => queryAllPages(id)),
    );
    const base = (page: any) => ({
      id: page.id as string,
      url: page.url ?? "",
      title: propertyToPlainText(page.properties?.["名称"]),
      createdTime: page.created_time ?? "",
      lastEditedTime: page.last_edited_time ?? "",
    });
    const byNewest = (a: { createdTime: string }, b: { createdTime: string }) => b.createdTime.localeCompare(a.createdTime);
    const data = {
      skills: skillPages
        .map((page: any) => ({
          ...base(page),
          description: propertyToPlainText(page.properties?.["説明"]),
          history: propertyToPlainText(page.properties?.["更新履歴"]),
        }))
        .sort((a, b) => a.title.localeCompare(b.title, "ja")),
      manuals: manualPages.map(base).sort(byNewest),
      researches: researchPages.map(base).sort(byNewest),
    };
    aiDocsCache = { data, ts: Date.now() };
    return res.json(data);
  } catch (error) {
    console.error("Quality AI docs error:", error);
    return res.status(500).json({ error: "Failed to load AI docs" });
  }
});

// ── 品質管理 > Playwright自動化（プロジェクト DB＋実績 DB。閲覧のみで入力は Notion で行う） ──
let playwrightCache: { data: any; ts: number } | null = null;

/** 対象月を YYYY-MM に揃える（2026-12 / 2026/12 / 202612）。読めなければ実行日（2026/10/20-2026/10/27 等）の開始日の年月 */
function normalizeRunMonth(raw: string, runDate: string): string {
  const m = raw.match(/^(\d{4})\D?(\d{1,2})/) ?? runDate.match(/^(\d{4})\D(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}` : "";
}

// プロジェクト行の下の子ページ「自動化ケース一覧」（scripts/playwright-cases/import_cases.mjs が作る）。無ければ null
const PLAYWRIGHT_CASES_PAGE_TITLE = "自動化ケース一覧";
async function findPlaywrightCasesPageId(projectPageId: string): Promise<string | null> {
  let cursor: string | undefined;
  do {
    const r: any = await withNotionRetry("blocks.children.list", () =>
      notion!.blocks.children.list({ block_id: projectPageId, start_cursor: cursor, page_size: 100 }),
    );
    const hit = r.results.find((b: any) => b.type === "child_page" && b.child_page?.title === PLAYWRIGHT_CASES_PAGE_TITLE);
    if (hit) return hit.id;
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return null;
}

// GET /api/quality/playwright — プロジェクト一覧＋実行実績（?refresh=1 でキャッシュを無視）
app.get("/api/quality/playwright", async (req, res) => {
  const projectDbId = process.env.NOTION_PLAYWRIGHT_PROJECTS_DATABASE_ID;
  const runDbId = process.env.NOTION_PLAYWRIGHT_RUNS_DATABASE_ID;
  if (!notion || !projectDbId || !runDbId) {
    return res.status(503).json({ error: "Playwright databases not configured" });
  }
  if (req.query.refresh !== "1" && playwrightCache && Date.now() - playwrightCache.ts < AI_REVIEWS_CACHE_TTL) {
    return res.json(playwrightCache.data);
  }
  try {
    const [projectPages, runPages] = await Promise.all([queryAllPages(projectDbId), queryAllPages(runDbId)]);
    const num = (p: any) => (typeof p?.number === "number" ? p.number : null) as number | null;
    const projectList = projectPages
      .map((page: any) => {
        const p = page.properties ?? {};
        return {
          id: page.id as string,
          url: page.url ?? "",
          name: propertyToPlainText(p["プロジェクト"]),
          stage: p["段階"]?.select?.name ?? "",
          total: num(p["対象総数"]),
          done: num(p["自動化済み数"]),
          checkItems: propertyToPlainText(p["自動化チェック項目"]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          nextStep: propertyToPlainText(p["次のステップ"]),
          codeUrl: propertyToPlainText(p["コードURL"]),
          usageUrl: propertyToPlainText(p["利用手順URL"]),
          creationUrl: propertyToPlainText(p["作成手順URL"]),
        };
      })
      .filter((pj) => pj.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    // ケース一覧（子ページ）があるプロジェクトだけカードから明細を開ける
    const projects = await Promise.all(projectList.map(async (pj) => ({
      ...pj, hasCases: (await findPlaywrightCasesPageId(pj.id)) != null,
    })));
    const runs = runPages
      .map((page: any) => {
        const p = page.properties ?? {};
        // 実行日は案件単位の作業期間（テキスト。例：2026/10/20-2026/10/27）
        const runDate = propertyToPlainText(p["実行日"]);
        return {
          id: page.id as string,
          url: page.url ?? "",
          title: propertyToPlainText(p["案件名"]),
          project: p["プロジェクト"]?.select?.name ?? "",
          cmdb: propertyToPlainText(p["CMDB番号"]),
          month: normalizeRunMonth(propertyToPlainText(p["対象月"]), runDate),
          runDate,
          count: num(p["実行件数"]),
          manualHours: num(p["手動工数(h)"]),
          singleHours: num(p["自動化時間_シングル(h)"]),
          multiHours: num(p["自動化時間_マルチ(h)"]),
          workers: num(p["workers数"]),
          runner: propertyToPlainText(p["実行者"]),
          note: propertyToPlainText(p["備考"]),
        };
      })
      // 案件名も実行件数も空の行（Notion で作りかけの行）は出さない
      .filter((r) => r.title || r.count != null)
      .sort((a, b) => b.month.localeCompare(a.month) || b.runDate.localeCompare(a.runDate));
    const data = { projects, runs };
    playwrightCache = { data, ts: Date.now() };
    return res.json(data);
  } catch (error) {
    console.error("Quality playwright error:", error);
    return res.status(500).json({ error: "Failed to load playwright data" });
  }
});

// GET /api/quality/playwright/cases/:projectId — プロジェクトのケース一覧（自動化の有無）。
// 子ページ「自動化ケース一覧」のコードブロックに分割保存した JSON をつなげて返す（?refresh=1 でキャッシュを無視）
const playwrightCasesCache = new Map<string, { data: any; ts: number }>();
app.get("/api/quality/playwright/cases/:projectId", async (req, res) => {
  const projectDbId = process.env.NOTION_PLAYWRIGHT_PROJECTS_DATABASE_ID;
  if (!notion || !projectDbId) return res.status(503).json({ error: "Playwright databases not configured" });
  const projectId = String(req.params.projectId ?? "").trim();
  const cached = playwrightCasesCache.get(projectId);
  if (req.query.refresh !== "1" && cached && Date.now() - cached.ts < AI_REVIEWS_CACHE_TTL) return res.json(cached.data);
  try {
    // プロジェクト DB の行だけを対象にする（任意のページを読ませない）
    const projectPages = await queryAllPages(projectDbId);
    const project = projectPages.find((p: any) => p.id === projectId);
    if (!project) return res.status(404).json({ error: "プロジェクトが見つかりません" });
    const casesPageId = await findPlaywrightCasesPageId(projectId);
    if (!casesPageId) return res.status(404).json({ error: "ケース一覧が登録されていません" });
    let text = "";
    let cursor: string | undefined;
    do {
      const r: any = await withNotionRetry("blocks.children.list", () =>
        notion!.blocks.children.list({ block_id: casesPageId, start_cursor: cursor, page_size: 100 }),
      );
      for (const b of r.results) {
        if (b.type === "code") text += (b.code?.rich_text ?? []).map((t: any) => t.plain_text ?? "").join("");
      }
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);
    const parsed = JSON.parse(text);
    const data = { project: propertyToPlainText(project.properties?.["プロジェクト"]), ...parsed };
    playwrightCasesCache.set(projectId, { data, ts: Date.now() });
    return res.json(data);
  } catch (error) {
    console.error("Quality playwright cases error:", error);
    return res.status(500).json({ error: "ケース一覧の読み込みに失敗しました" });
  }
});

// GET /api/stats/needs/:id/children — ニーズ子ページ HTML
app.get("/api/stats/needs/:id/children", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    const html = await renderBlocksToHtml(req.params.id);
    return res.json({ html });
  } catch (error) {
    console.error("Stats needs children error:", error);
    return res.status(500).json({ error: "Failed to load needs children" });
  }
});

// GET /api/stats/needs/:id — ニーズ単一レコード
app.get("/api/stats/needs/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion API credentials not configured" });
  try {
    const page = await withNotionRetry("pages.retrieve", () =>
      notion!.pages.retrieve({ page_id: req.params.id }),
    );
    return res.json(parseNeedsItem(page));
  } catch (error) {
    console.error("Stats needs get error:", error);
    return res.status(500).json({ error: "Failed to load need" });
  }
});

// ── データ統計パネル API ここまで ──────────────────────────

app.get("/api/jiji-list", async (_req, res) => {
  const databaseId = process.env.NOTION_JIJI_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_JIJI_DATABASE_ID",
    });
  }
  try {
    const items = await queryAllJijiItems(databaseId);
    return res.json({ items, total: items.length });
  } catch (error) {
    console.error("Jiji list query error:", error);
    return res.status(500).json({ error: "Failed to query Notion jiji database" });
  }
});

// ── 界面新聞 (jiemian Notion DB 読み取り、jijinews と同一スキーマを再利用) ──
app.get("/api/jiemian-list", async (_req, res) => {
  const databaseId = process.env.NOTION_JIEMIAN_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY and NOTION_JIEMIAN_DATABASE_ID",
    });
  }
  try {
    const items = await queryAllJijiItems(databaseId);
    return res.json({ items, total: items.length });
  } catch (error) {
    console.error("Jiemian list query error:", error);
    return res.status(500).json({ error: "Failed to query Notion jiemian database" });
  }
});

// ── Testcase Format (テストケース CSV を整形し Excel 出力 + 結果集計) ──

// 引用符・改行入りセルに対応した最小 CSV パーサ (UTF-8 前提, 先頭 BOM 除去)
// ユーザー入力による無制限ループ (DoS) を防ぐため、解析対象を定数上限で制限する。
// multerの50MB制限(バイト数)に合わせる: 文字数は必ずバイト数以下なので合法ファイルを弾かない。
const MAX_CSV_CHARS = 50 * 1024 * 1024;

function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.length > MAX_CSV_CHARS) {
    throw new Error("CSV file too large");
  }
  const len = Math.min(text.length, MAX_CSV_CHARS);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < len; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\r") { /* CRLF: \n 側で処理 */ }
      else if (c === "\n") { row.push(field); field = ""; rows.push(row); row = []; }
      else field += c;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

const TESTCASE_HEADERS = [
  "ケース番号", "システム", "機能名", "要件名", "テスト内容",
  "前提", "ステップ", "予期結果", "ポイント", "優先級",
  "対応", "適用段階", "状態", "テスト結果",
  "再テスト結果", "再実施日", "再実施者",
  "作成者", "作成日", "更新者", "更新日", "バージョン", "関連NO", "備考",
];
const TESTCASE_COL_COUNT = TESTCASE_HEADERS.length; // 24
const RESULT_COL = 13;   // テスト結果 (0-based, CSV「结果」)
const GROUP_COL = 3;     // 要件名 (0-based, CSV「相关需求」)
const CASENO_COL = 0;    // ケース番号 (0-based, CSV「用例编号」)
const KEYWORD_COL = 8;   // ポイント (0-based, CSV「关键词」)
const REMARK_COL = 23;   // 備考 (0-based)
const SHIMATEKI_MARK = "指摘対応";

// CSV「关键词」列を ポイント / 備考 に分解する。
// - スラッシュ(半角 / ・全角 ／)で分割し、前段(head)に「指摘対応」を含めば ポイント=指摘対応・備考=後段(tail)。
//   前段に含まなければ ポイント=空・備考=元の値全体。
// - スラッシュ無しで「指摘対応」を含む場合は ポイント=指摘対応・備考=「指摘対応」以降の文字。
//   含まなければ ポイント=空・備考=元の値全体。
// - 空なら両方空。
function splitKeyword(raw: string): { point: string; remark: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { point: "", remark: "" };
  const a = v.indexOf("/");
  const b = v.indexOf("／");
  const slashIdx = a === -1 ? b : b === -1 ? a : Math.min(a, b);
  if (slashIdx !== -1) {
    const head = v.slice(0, slashIdx).trim();
    const tail = v.slice(slashIdx + 1).trim();
    if (head.includes(SHIMATEKI_MARK)) return { point: SHIMATEKI_MARK, remark: tail };
    return { point: "", remark: v };
  }
  if (v.includes(SHIMATEKI_MARK)) {
    const after = v.slice(v.indexOf(SHIMATEKI_MARK) + SHIMATEKI_MARK.length).trim();
    return { point: SHIMATEKI_MARK, remark: after };
  }
  return { point: "", remark: v };
}

function mapTestResult(v: string): string {
  const s = (v ?? "").trim();
  if (s === "通过") return "OK";
  if (s === "阻塞") return "テスト不可";
  if (s === "失败") return "NG";
  if (s === "") return "未実施";
  return s;
}

type TestCaseGroupStat = {
  label: string;         // 相关需求(要件名) の値
  total: number;
  ok: number;
  block: number;
  ng: number;
  un: number;
  shimateki: number;
  blockCases: string[];
  ngCases: string[];
  unCases: string[];
  shimatekiCases: string[];
  // 画面表示用: 各結果の案件別「原因」(備考=关键词後段)
  ngReasons: { no: string; remark: string }[];
  blockReasons: { no: string; remark: string }[];
  unReasons: { no: string; remark: string }[];
};

// ── Testcase Excel の書式 ──────────────────────────────────────────────
// CSV 由来 (Testcase Format) と Notion 由来 (TestCase 画面のエクスポート) で
// 同じ見た目になるよう、書式はここに集約する。

const TESTCASE_CELL_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: "thin" }, left: { style: "thin" },
  bottom: { style: "thin" }, right: { style: "thin" },
};

const TESTCASE_FILL: Record<string, string> = {
  OK: "FFD3D3D3",
  "テスト不可": "FFFFFF00",
  NG: "FFFF0000",
};

// ヘッダ行 (深藍 + 白字 + 罫線)
function writeTestcaseHeader(ws: ExcelJS.Worksheet, headers: string[] = TESTCASE_HEADERS): void {
  ws.addRow(headers);
  ws.getRow(1).eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF003366" } };
    cell.font = { color: { argb: "FFFFFFFF" } };
    cell.border = TESTCASE_CELL_BORDER;
  });
}

// データ行を1行追加し、テスト結果に応じた塗りと罫線を付ける
function writeTestcaseRow(ws: ExcelJS.Worksheet, out: string[], resultCol: number = RESULT_COL): void {
  const added = ws.addRow(out);
  const fillColor = TESTCASE_FILL[out[resultCol]];
  added.eachCell({ includeEmpty: true }, (cell) => {
    cell.border = TESTCASE_CELL_BORDER;
    if (fillColor) {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fillColor } };
    }
  });
}

// 列幅: ケース番号(A列)は固定10。他列は自動調整 (過大化を防ぐため上限 80)
// 統計ブロックを足したあとの幅も見たいので、行を全て書いてから呼ぶこと
function autoFitTestcaseColumns(ws: ExcelJS.Worksheet): void {
  ws.columns.forEach((col, i) => {
    if (i === 0) { col.width = 10; return; }
    let maxLen = 0;
    col.eachCell?.({ includeEmpty: true }, (cell) => {
      const len = cell.value == null ? 0 : String(cell.value).length;
      if (len > maxLen) maxLen = len;
    });
    col.width = Math.min((maxLen + 2) * 1.2, 80);
  });
}

// 1つの CSV → { xlsx バッファ, グループ統計, 出力ファイル名 }
async function buildTestCaseXlsx(originalName: string, csvText: string) {
  const rows = parseCsv(csvText);
  const dataRows = rows
    .slice(1) // 先頭は中国語ヘッダ
    .filter((r) => r.some((c) => (c ?? "").trim() !== "")); // 空行除去

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet");

  writeTestcaseHeader(ws);

  // グループ統計 (相关需求ごと, 出現順)
  const groupMap = new Map<string, TestCaseGroupStat>();
  const groupOrder: string[] = [];

  for (const r of dataRows) {
    const out = new Array(TESTCASE_COL_COUNT).fill("");
    // CSV は再テスト3列 (col14-16) を含まないため、col14以降を3つずらして配置
    for (let i = 0; i < 14; i++) out[i] = r[i] ?? "";
    for (let i = 14; i < r.length; i++) out[i + 3] = r[i] ?? "";
    const mapped = mapTestResult(out[RESULT_COL]);
    out[RESULT_COL] = mapped;
    // 「关键词」列を ポイント / 備考 に分解 (備考は上書き)
    const { point, remark } = splitKeyword(r[KEYWORD_COL] ?? "");
    out[KEYWORD_COL] = point;
    out[REMARK_COL] = remark;

    writeTestcaseRow(ws, out);

    const key = (r[GROUP_COL] ?? "").trim();
    let g = groupMap.get(key);
    if (!g) {
      g = { label: key, total: 0, ok: 0, block: 0, ng: 0, un: 0, shimateki: 0,
        blockCases: [], ngCases: [], unCases: [], shimatekiCases: [],
        ngReasons: [], blockReasons: [], unReasons: [] };
      groupMap.set(key, g);
      groupOrder.push(key);
    }
    const caseNo = (r[CASENO_COL] ?? "").trim();
    g.total++;
    if (mapped === "OK") g.ok++;
    else if (mapped === "テスト不可") { g.block++; g.blockCases.push(caseNo); g.blockReasons.push({ no: caseNo, remark }); }
    else if (mapped === "NG") { g.ng++; g.ngCases.push(caseNo); g.ngReasons.push({ no: caseNo, remark }); }
    else if (mapped === "未実施") { g.un++; g.unCases.push(caseNo); g.unReasons.push({ no: caseNo, remark }); }
    if (point === SHIMATEKI_MARK) { g.shimateki++; g.shimatekiCases.push(caseNo); }
  }

  const baseName = originalName.replace(/\.[^.]+$/, "");
  const groups = groupOrder.map((k) => groupMap.get(k)!);

  // 統計ブロック (データ行の下, 相关需求ごと)
  const paren = (cases: string[]) => (cases.length ? ` （${cases.join(",")}）` : "");
  ws.addRow([]);
  ws.addRow([`文件名：${baseName}`]);
  groups.forEach((g, idx) => {
    ws.addRow([`用例${idx + 1}：${g.label}`]);
    ws.addRow([`テスト件数総計: ${g.total}`]);
    ws.addRow([`テストOK: ${g.ok}`]);
    ws.addRow([`テスト不可: ${g.block}${paren(g.blockCases)}`]);
    ws.addRow([`テストNG: ${g.ng}${paren(g.ngCases)}`]);
    ws.addRow([`未実施: ${g.un}${paren(g.unCases)}`]);
    ws.addRow([`指摘対応: ${g.shimateki}${paren(g.shimatekiCases)}`]);
  });

  autoFitTestcaseColumns(ws);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return {
    outputName: `【試験仕様書TestCenter】${baseName}.xlsx`,
    buffer,
    groups,
  };
}

// ── Testcase → Notion 登録 ────────────────────────────────────────────
// 親ページ配下に「{システム}{年度}」という子データベースを作り、CSV の各ケースを upsert する。
// ケース番号で突合し、差分があれば rich_text 項目を赤字にしてバージョンを +1、差分なしはスキップ。

// Notion 側の属性名と、CSV(=Excel 出力) の列インデックスの対応。
// col が null の列は CSV に対応が無いため常に空 (大分類/中分類/小分類)。
// 「対応」(col 10) は Notion 側に作らない。
type TcFieldKind = "title" | "select" | "rich_text" | "date" | "number";
type TcField = { name: string; kind: TcFieldKind; col: number | null };
const TESTCASE_NOTION_FIELDS: TcField[] = [
  { name: "ケース番号", kind: "title", col: 0 },
  { name: "システム", kind: "select", col: 1 },
  { name: "月次", kind: "select", col: null },      // アップロード時に選択した月 (行の値は選択値で固定)
  { name: "CMDB番号", kind: "rich_text", col: 3 },  // 要件名と同じ値 (要件名の書式変更時はここも追従)
  { name: "大分類", kind: "rich_text", col: null },
  { name: "中分類", kind: "rich_text", col: null },
  { name: "小分類", kind: "rich_text", col: null },
  { name: "機能名", kind: "rich_text", col: 2 },
  { name: "要件名", kind: "rich_text", col: 3 },
  { name: "テスト内容", kind: "rich_text", col: 4 },
  { name: "前提条件", kind: "rich_text", col: 5 },
  { name: "ステップ", kind: "rich_text", col: 6 },
  { name: "予期結果", kind: "rich_text", col: 7 },
  { name: "ポイント", kind: "rich_text", col: 8 },
  { name: "優先級", kind: "rich_text", col: 9 },
  { name: "カテゴリ", kind: "rich_text", col: 11 }, // CSV「適用段階」
  { name: "状態", kind: "rich_text", col: 12 },
  { name: "テスト結果", kind: "select", col: 13 },
  { name: "再テスト結果", kind: "select", col: 14 },
  { name: "再実施日", kind: "date", col: 15 },
  { name: "再実施者", kind: "rich_text", col: 16 },
  { name: "作成者", kind: "rich_text", col: 17 },
  { name: "作成日", kind: "date", col: 18 },
  { name: "更新者", kind: "rich_text", col: 19 },
  { name: "更新日", kind: "date", col: 20 },
  { name: "バージョン", kind: "number", col: 21 },
  { name: "関連NO", kind: "rich_text", col: 22 },
  { name: "備考", kind: "rich_text", col: 23 },
  // TestCase Library からコピーしたケースの項目 (CSV には無い)
  { name: "正常/異常", kind: "rich_text", col: null },
  { name: "源", kind: "rich_text", col: null },
];
const TC_VERSION_FIELD = "バージョン";

// ── UnivContents 専用テンプレート (コース × ブラウザ検証項目) ──────────────
// UnivContents だけは「1行 = 1コースの検証結果」の別テンプレートを使う。
// 表は他システムと同じ「{システム}{年度}」だが、属性は下の UC_NOTION_FIELDS で作る。
// ケース番号 / システム / 月次 / CMDB番号 / テスト結果 / 再テスト は共通の属性名にしておき、
// BUG 移管・移管済み判定・統計・案件との突き合わせは既存の処理をそのまま通す。
const UNIV_CONTENTS_SYSTEM = "UnivContents";
const UC_CHECK_ITEMS = [
  "①コース起動", "②動画再生", "③タイトル一致", "④コース終了",
  "⑤時間記録/進捗", "⑥試験結果の確認", "⑦ページ内にPDFリンクなど動作の確認",
];
// Excel の列 (= ブラウザ検証リスト CSV の列)。course_id を一意キー (ケース番号) にする
const UC_HEADERS = [
  "course_id", "course_no", "course_name", "版数", "CHROME",
  ...UC_CHECK_ITEMS,
  "結果", "備考", "作業者", "作業日", "確認者", "確認日",
  "ページ数", // 末尾に足す (既存の列位置を動かさない)
];
const UC_RESULT_COL = UC_HEADERS.indexOf("結果");
// CMDB番号 は Excel に出さない。CSV に列があればその値、無ければアップロード時の指定値
const UC_CMDB_COL = UC_HEADERS.length;
const UC_NOTION_FIELDS: TcField[] = [
  { name: "ケース番号", kind: "title", col: 0 },
  { name: "システム", kind: "select", col: null },
  { name: "月次", kind: "select", col: null },
  { name: "CMDB番号", kind: "rich_text", col: UC_CMDB_COL },
  { name: "course_no", kind: "rich_text", col: 1 },
  { name: "course_name", kind: "rich_text", col: 2 },
  { name: "版数", kind: "rich_text", col: 3 },
  { name: "CHROME", kind: "rich_text", col: 4 },
  ...UC_CHECK_ITEMS.map((name, i): TcField => ({ name, kind: "select", col: 5 + i })),
  { name: "テスト結果", kind: "select", col: UC_RESULT_COL }, // CSV「結果」
  { name: "再テスト結果", kind: "select", col: null },
  { name: "再実施日", kind: "date", col: null },
  { name: "再実施者", kind: "rich_text", col: null },
  { name: "備考", kind: "rich_text", col: UC_RESULT_COL + 1 },
  { name: "作業者", kind: "rich_text", col: UC_RESULT_COL + 2 },
  { name: "作業日", kind: "date", col: UC_RESULT_COL + 3 },
  { name: "確認者", kind: "rich_text", col: UC_RESULT_COL + 4 },
  { name: "確認日", kind: "date", col: UC_RESULT_COL + 5 },
  { name: "ページ数", kind: "number", col: UC_HEADERS.indexOf("ページ数") },
  { name: "バージョン", kind: "number", col: null },
];

// ブラウザ検証リスト形式の CSV か (ヘッダに course_no があるか)
function isUnivContentsCsv(csvText: string): boolean {
  const header = (parseCsv(csvText)[0] ?? []).map((c) => (c ?? "").replace(/^﻿/, "").trim());
  return header.includes("course_no");
}

// ブラウザ検証リスト CSV → UC_HEADERS 順 (+ CMDB番号) の行。列は位置でなくヘッダ名で引く
function parseUnivContentsRows(csvText: string, cmdbNo: string): string[][] {
  const rows = parseCsv(csvText);
  const header = (rows[0] ?? []).map((c) => (c ?? "").replace(/^﻿/, "").trim());
  if (!header.includes("course_id")) throw new Error("CSV に course_id 列がありません");
  const idx = [...UC_HEADERS, "CMDB番号"].map((h) => header.indexOf(h));
  return rows
    .slice(1)
    .filter((r) => r.some((c) => (c ?? "").trim() !== ""))
    .map((r) => {
      const out = idx.map((i) => (i >= 0 ? (r[i] ?? "").trim() : ""));
      if (!out[UC_CMDB_COL]) out[UC_CMDB_COL] = cmdbNo;
      return out;
    });
}

// システムごとのテンプレート。UnivContents 以外は従来の試験仕様書形式
type TcTemplate = {
  fields: TcField[];
  headers: string[];
  resultCol: number;
  isUc: boolean;
  toRows: (csvText: string, cmdbNo: string) => string[][];
};
const DEFAULT_TC_TEMPLATE: TcTemplate = {
  fields: TESTCASE_NOTION_FIELDS,
  headers: TESTCASE_HEADERS,
  resultCol: RESULT_COL,
  isUc: false,
  toRows: (csvText) => parseCsv(csvText)
    .slice(1)
    .filter((r) => r.some((c) => (c ?? "").trim() !== ""))
    .map(normalizeTestcaseRow),
};
const UC_TC_TEMPLATE: TcTemplate = {
  fields: UC_NOTION_FIELDS,
  headers: UC_HEADERS,
  resultCol: UC_RESULT_COL,
  isUc: true,
  toRows: parseUnivContentsRows,
};
function tcTemplateFor(system: string): TcTemplate {
  return system.trim() === UNIV_CONTENTS_SYSTEM ? UC_TC_TEMPLATE : DEFAULT_TC_TEMPLATE;
}
// ページ ID しか分からない処理 (BUG 移管・編集) 用。両テンプレートの属性をまとめて読む
const ALL_TC_FIELDS: TcField[] = [
  ...TESTCASE_NOTION_FIELDS,
  ...UC_NOTION_FIELDS.filter((f) => !TESTCASE_NOTION_FIELDS.some((x) => x.name === f.name)),
];

// ブラウザ検証リスト CSV → 整形 xlsx (列は CSV のまま、結果で塗り分け + 末尾に集計)
async function buildUnivContentsXlsx(originalName: string, csvText: string) {
  const rows = parseCsv(csvText);
  const header = (rows[0] ?? []).map((c) => (c ?? "").replace(/^﻿/, "").trim());
  const resultCol = header.indexOf("結果");
  const caseNoCol = header.indexOf("course_id");
  const dataRows = rows.slice(1).filter((r) => r.some((c) => (c ?? "").trim() !== ""));

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet");
  writeTestcaseHeader(ws, header);

  const baseName = originalName.replace(/\.[^.]+$/, "");
  const g: TestCaseGroupStat = {
    label: baseName, total: 0, ok: 0, block: 0, ng: 0, un: 0, shimateki: 0,
    blockCases: [], ngCases: [], unCases: [], shimatekiCases: [],
    ngReasons: [], blockReasons: [], unReasons: [],
  };
  for (const r of dataRows) {
    const out = header.map((_, i) => (r[i] ?? "").trim());
    writeTestcaseRow(ws, out, resultCol);
    const result = resultCol >= 0 ? out[resultCol] : "";
    const caseNo = caseNoCol >= 0 ? out[caseNoCol] : "";
    const remark = out[header.indexOf("備考")] ?? "";
    g.total++;
    if (result === "OK") g.ok++;
    else if (result === "NG") { g.ng++; g.ngCases.push(caseNo); g.ngReasons.push({ no: caseNo, remark }); }
    else { g.un++; g.unCases.push(caseNo); g.unReasons.push({ no: caseNo, remark }); }
  }

  const paren = (cases: string[]) => (cases.length ? ` （${cases.join(",")}）` : "");
  ws.addRow([]);
  ws.addRow([`文件名：${baseName}`]);
  ws.addRow([`テスト件数総計: ${g.total}`]);
  ws.addRow([`テストOK: ${g.ok}`]);
  ws.addRow([`テストNG: ${g.ng}${paren(g.ngCases)}`]);
  ws.addRow([`未実施: ${g.un}${paren(g.unCases)}`]);

  autoFitTestcaseColumns(ws);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { outputName: `【ブラウザ検証リスト】${baseName}.xlsx`, buffer, groups: [g] };
}

// 「2026/8/3」「2026-08-03」→ ISO(YYYY-MM-DD)。解析できなければ null
function toIsoDate(raw: string): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (!m) return null;
  const [, y, mo, d] = m;
  // 0000-00-00 や 2/30 など実在しない日付は空扱い (Notion が受け付けないため)
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (Number(y) < 1 || dt.getUTCMonth() !== Number(mo) - 1 || dt.getUTCDate() !== Number(d)) return null;
  return `${y}-${String(Number(mo)).padStart(2, "0")}-${String(Number(d)).padStart(2, "0")}`;
}

// Excel 出力と同じ整形を適用した「1行 = 21列」を返す
function normalizeTestcaseRow(r: string[]): string[] {
  const out = new Array(TESTCASE_COL_COUNT).fill("");
  // CSV は再テスト3列 (col14-16) を含まないため、col14以降を3つずらして配置
  for (let i = 0; i < 14; i++) out[i] = (r[i] ?? "").trim();
  for (let i = 14; i < r.length; i++) out[i + 3] = (r[i] ?? "").trim();
  out[RESULT_COL] = mapTestResult(out[RESULT_COL]);
  const { point, remark } = splitKeyword(r[KEYWORD_COL] ?? "");
  out[KEYWORD_COL] = point;
  out[REMARK_COL] = remark;
  return out;
}

// Notion プロパティ値を作る。changed=true の rich_text は赤字にする
function buildTcPropertyValue(f: TcField, value: string, changed: boolean): any {
  switch (f.kind) {
    case "title":
      return { title: value ? [{ type: "text", text: { content: value } }] : [] };
    case "select":
      return { select: value ? { name: value } : null };
    case "date": {
      const iso = toIsoDate(value);
      return { date: iso ? { start: iso } : null };
    }
    case "number": {
      const n = Number(value.replace(/[^0-9.\-]/g, ""));
      return { number: Number.isFinite(n) && value !== "" ? n : null };
    }
    default:
      return {
        rich_text: value
          ? [{ type: "text", text: { content: value }, annotations: { color: changed ? "red" : "default" } }]
          : [],
      };
  }
}

// 既存ページから、比較用の素の文字列を取り出す
function readTcPlain(page: any, f: TcField): string {
  const p = page?.properties?.[f.name];
  if (!p) return "";
  if (f.kind === "date") return p.date?.start ?? "";
  if (f.kind === "number") return p.number == null ? "" : String(p.number);
  return propertyToPlainText(p);
}

// アップロードで変更された項目は赤字で書き込まれる (buildTcPropertyValue)。
// readTcPlain は plain_text しか見ないため色が画面まで届いていなかった。
// 値全体が1つのセグメントに入るので、項目単位の真偽値で足りる。
function isTcFieldChanged(page: any, f: TcField): boolean {
  if (f.kind !== "rich_text") return false;
  const segs = page?.properties?.[f.name]?.rich_text;
  return Array.isArray(segs) && segs.some((s: any) => s?.annotations?.color === "red");
}

// TESTCASE_NOTION_FIELDS (UnivContents は UC_NOTION_FIELDS) から Notion のプロパティ定義を組み立てる
function buildTestcaseSchema(fields: TcField[] = TESTCASE_NOTION_FIELDS): Record<string, any> {
  const properties: Record<string, any> = {};
  for (const f of fields) {
    if (f.kind === "title") properties[f.name] = { title: {} };
    else if (f.kind === "select") properties[f.name] = { select: {} };
    else if (f.kind === "date") properties[f.name] = { date: {} };
    else if (f.kind === "number") properties[f.name] = { number: {} };
    else properties[f.name] = { rich_text: {} };
  }
  return properties;
}

// 親ページ配下から「{system}{year}」のデータベースを探し、無ければ作る。
// SDK v5 (data source モデル) ではプロパティは data source 側に定義されるため、
// ページ作成・更新に使う data_source_id を返す。
// 既存テーブルに不足しているプロパティがあれば追加する (旧バージョンで作られた表への追従)。
async function ensureTestcaseDatabase(
  parentPageId: string,
  title: string,
  fields: TcField[] = TESTCASE_NOTION_FIELDS
): Promise<{ databaseId: string; dataSourceId: string }> {
  if (!notion) throw new Error("Notion client not configured");

  // 親ページの子ブロックを走査して同名の child_database を探す
  let existingDbId: string | null = null;
  let cursor: string | undefined = undefined;
  do {
    const res: any = await notion.blocks.children.list({
      block_id: parentPageId,
      start_cursor: cursor,
      page_size: 100,
    });
    for (const block of res.results ?? []) {
      if (block.type === "child_database" && (block.child_database?.title ?? "").trim() === title) {
        existingDbId = block.id as string;
        break;
      }
    }
    cursor = existingDbId ? undefined : res.has_more ? res.next_cursor : undefined;
  } while (cursor);

  const schema = buildTestcaseSchema(fields);

  if (existingDbId) {
    const db: any = await notion.databases.retrieve({ database_id: existingDbId });
    const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) throw new Error(`データソースが見つかりません: ${title}`);
    // 既存プロパティを確認し、不足分のみ追加
    const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
    const currentProps: Record<string, any> = ds?.properties ?? {};
    const existingProps = new Set(Object.keys(currentProps));
    const patch: Record<string, any> = {};

    // title プロパティは 1 つだけで型変更もできない。既定名(名前/Name 等)のままなら
    // 「ケース番号」にリネームする (別名だと未定義扱いで書き込みに失敗するため)
    if (!existingProps.has("ケース番号")) {
      const titleName = Object.entries(currentProps).find(([, def]) => (def as any)?.type === "title")?.[0];
      if (titleName) patch[titleName] = { name: "ケース番号" };
    }

    for (const [name, def] of Object.entries(schema)) {
      if (name === "ケース番号") continue; // title は上のリネームで担保
      if (!existingProps.has(name)) patch[name] = def;
    }
    if (Object.keys(patch).length > 0) {
      await (notion as any).dataSources.update({ data_source_id: dataSourceId, properties: patch });
    }
    return { databaseId: existingDbId, dataSourceId };
  }

  // 無ければ作成 (v5 では initial_data_source にスキーマを渡す)
  const created: any = await notion.databases.create({
    parent: { type: "page_id", page_id: parentPageId },
    title: [{ type: "text", text: { content: title } }],
    initial_data_source: { properties: schema },
  } as any);
  const newDsId = created?.data_sources?.[0]?.id as string | undefined;
  if (!newDsId) throw new Error(`作成したデータベースのデータソースが取得できません: ${title}`);
  return { databaseId: created.id as string, dataSourceId: newDsId };
}

// データソース内の全ページを ケース番号 → page で引けるようにする
async function loadTestcaseIndex(dataSourceId: string): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  if (!notion) return map;
  let cursor: string | undefined = undefined;
  do {
    const r: any = await notion.dataSources.query({
      data_source_id: dataSourceId,
      start_cursor: cursor,
      page_size: 100,
    });
    for (const page of r.results ?? []) {
      const no = propertyToPlainText(page?.properties?.["ケース番号"]).trim();
      if (no) map.set(no, page);
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return map;
}

type TcUploadResult = { created: number; updated: number; skipped: number };
// total = 全 CSV の行数、next = 次に処理する行位置 (最後まで終わったら null)
type TcUploadBatchResult = TcUploadResult & { total: number; next: number | null };

// 1 リクエストで Notion へ登録する行数。Notion は約 3 req/s のため 50 行 ≒ 20 秒前後。
// 全行を 1 リクエストで登録すると Vercel の maxDuration(90秒) を超えるため、前端から分割して呼ぶ。
const TESTCASE_NOTION_BATCH_SIZE = 50;

// CSV 群を Notion の「{system}{year}」テーブルへ upsert
// range を指定した場合は、全 CSV を通した行位置 start から limit 行だけを処理する
async function uploadTestcasesToNotion(
  parentPageId: string,
  system: string,
  year: number,
  month: number,
  csvTexts: string[],
  cmdbNo = "",
  range?: { start: number; limit: number }
): Promise<TcUploadBatchResult> {
  if (!notion) throw new Error("Notion client not configured");
  const tpl = tcTemplateFor(system);
  // 選んだシステムと CSV の形式が食い違うと、属性の無い表に書き込むことになる
  for (const csvText of csvTexts) {
    if (isUnivContentsCsv(csvText) !== tpl.isUc) {
      throw new Error(tpl.isUc
        ? `${system} はブラウザ検証リスト形式 (course_no 列) の CSV のみ登録できます`
        : `ブラウザ検証リスト形式の CSV は ${UNIV_CONTENTS_SYSTEM} にのみ登録できます`);
    }
  }
  const dbTitle = `${system}${year}`;
  const { dataSourceId } = await ensureTestcaseDatabase(parentPageId, dbTitle, tpl.fields);
  const index = await loadTestcaseIndex(dataSourceId);

  const result: TcUploadResult = { created: 0, updated: 0, skipped: 0 };
  // 比較対象のフィールド (バージョンは比較しない: 更新時に +1 するため)
  const compareFields = tpl.fields.filter((f) => f.name !== TC_VERSION_FIELD);

  const start = Math.max(0, range?.start ?? 0);
  const end = range ? start + range.limit : Infinity;
  let pos = 0; // 全 CSV を通した行位置
  for (const csvText of csvTexts) {
    for (const out of tpl.toRows(csvText, cmdbNo)) {
      const inRange = pos >= start && pos < end;
      pos++;
      if (!inRange) continue;
      const caseNo = out[CASENO_COL];
      if (!caseNo) continue;
      const existing = index.get(caseNo);

      if (!existing) {
        const props: Record<string, any> = {};
        for (const f of tpl.fields) {
          const v = f.col === null ? "" : out[f.col];
          props[f.name] = buildTcPropertyValue(f, v, false);
        }
        // システム・月次は選択された値で固定 (CSV 側の表記揺れを吸収 / CSVに月の情報が無い)
        props["システム"] = { select: { name: system } };
        props["月次"] = { select: { name: String(month) } };
        // v5 では data_source_id を parent に指定する (database_id ではプロパティが解決されない)
        await notion.pages.create({
          parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
          properties: props,
        } as any);
        result.created++;
        continue;
      }

      // 差分判定
      const changedNames = new Set<string>();
      for (const f of compareFields) {
        const next = f.col === null ? "" : out[f.col];
        const nextCmp = f.kind === "date" ? (toIsoDate(next) ?? "") : next;
        const cur = readTcPlain(existing, f);
        if (nextCmp !== cur) changedNames.add(f.name);
      }
      // システム・月次は選択値で固定するため差分判定から除外
      changedNames.delete("システム");
      changedNames.delete("月次");

      if (changedNames.size === 0) {
        result.skipped++;
        continue;
      }

      const props: Record<string, any> = {};
      for (const f of tpl.fields) {
        if (f.name === TC_VERSION_FIELD) continue;
        const v = f.col === null ? "" : out[f.col];
        // 変更された rich_text は赤字、それ以外は default に戻す (赤字は最新回の変更のみ示す)
        props[f.name] = buildTcPropertyValue(f, v, changedNames.has(f.name));
      }
      props["システム"] = { select: { name: system } };
      props["月次"] = { select: { name: String(month) } };
      // バージョンは Notion 側の現在値 +1
      const curVer = Number(existing?.properties?.[TC_VERSION_FIELD]?.number ?? 0);
      props[TC_VERSION_FIELD] = { number: (Number.isFinite(curVer) ? curVer : 0) + 1 };

      await notion.pages.update({ page_id: existing.id, properties: props } as any);
      result.updated++;
    }
  }
  return { ...result, total: pos, next: end < pos ? end : null };
}

// TestCase 画面用: 指定システム・年度のテーブルから全ケースを取得
// 親ページ配下から「{システム}{年度}」の子データベースを探す。
// 無ければ null (閲覧目的では新規作成しない)。
async function findTestcaseDatabaseId(parentPageId: string, dbTitle: string): Promise<string | null> {
  if (!notion) return null;
  let cursor: string | undefined = undefined;
  do {
    const r: any = await notion.blocks.children.list({
      block_id: parentPageId,
      start_cursor: cursor,
      page_size: 100,
    });
    for (const block of r.results ?? []) {
      if (block.type === "child_database" && (block.child_database?.title ?? "").trim() === dbTitle) {
        return block.id as string;
      }
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return null;
}

// ── 案件に紐づくテストケース ────────────────────────────────────────────
// 案件名は「CMDB番号 + 案件内容」という形なので、先頭の数字を CMDB番号として
// 取り出し、TestCase 側の CMDB番号 と突き合わせる。
// 実績表を経由せず案件名から直接引くのは、relation を張らずに済むため。

// 先頭の連続する数字を取り出す。TestCase 側の CMDB番号 が
// 「10018788」でも「10018788【海外調書】…」でも同じ値になる。
function extractCmdbNo(text: string): string {
  const m = (text ?? "").trim().match(/^(\d+)/);
  return m ? m[1] : "";
}

// 「2026-09」「2026/9」「2026年9月」「202609」→ "202609"。取れなければ ""
function toMonthKeyServer(value: string): string {
  const text = (value ?? "").trim();
  if (!text) return "";
  const full = text.match(/(\d{4})[-/.年]?(\d{1,2})/);
  if (!full) return "";
  return `${full[1]}${String(Number(full[2])).padStart(2, "0")}`;
}

app.get("/api/test-center/case-testcases/:caseId", async (req, res) => {
  const parentPageId = process.env.NOTION_TESTCASE_PARENT_PAGE_ID;
  if (!notion || !parentPageId) {
    return res.status(503).json({
      error: "Notion 未設定",
      detail: "NOTION_API_KEY / NOTION_TESTCASE_PARENT_PAGE_ID を設定してください",
    });
  }
  const caseId = String(req.params.caseId ?? "").trim();
  if (!caseId) return res.status(400).json({ error: "caseId は必須です" });

  try {
    const page = await notion.pages.retrieve({ page_id: caseId });
    const item = parseProgressItem(page);
    const cmdbNo = extractCmdbNo(item.projectName);
    const monthKey = toMonthKeyServer(item.month);
    // システムは複数値のことがある (isItemInArea が , で分割している)。先頭を使う
    const system = (item.system ?? "").split(",")[0].trim();
    const year = monthKey ? monthKey.slice(0, 4) : "";
    const dbTitle = system && year ? `${system}${year}` : "";

    // 案件名から CMDB番号 が取れない場合は突き合わせ不能
    if (!cmdbNo) {
      return res.json({
        items: [], total: 0, exists: false, dbTitle, cmdbNo: "", projectName: item.projectName,
      });
    }
    if (!dbTitle) {
      return res.json({
        items: [], total: 0, exists: false, dbTitle: "", cmdbNo, projectName: item.projectName,
      });
    }

    const databaseId = await findTestcaseDatabaseId(parentPageId, dbTitle);
    if (!databaseId) {
      return res.json({ items: [], total: 0, exists: false, dbTitle, cmdbNo, projectName: item.projectName });
    }

    const db: any = await notion.databases.retrieve({ database_id: databaseId });
    const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) {
      return res.json({ items: [], total: 0, exists: false, dbTitle, cmdbNo, projectName: item.projectName });
    }

    const index = await loadTestcaseIndex(dataSourceId);
    const fields = tcTemplateFor(system).fields;
    const items: Record<string, string>[] = [];
    for (const page of index.values()) {
      const row: Record<string, string> = { id: (page as any).id };
      for (const f of fields) row[f.name] = readTcPlain(page, f);
      if (extractCmdbNo(row["CMDB番号"]) !== cmdbNo) continue;
      items.push(row);
    }
    items.sort((a, b) =>
      (a["ケース番号"] || "").localeCompare(b["ケース番号"] || "", undefined, { numeric: true })
    );

    const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
    if (bugDbId) {
      try {
        const bugMap = await loadTransferredBugs(bugDbId, system, year);
        for (const row of items) {
          const bug = bugMap.get((row["ケース番号"] || "").trim());
          if (bug) { row._bugId = bug.id; row._bugNo = bug.no; row._bugStatus = bug.status; }
        }
      } catch { /* bug status is best-effort */ }
    }

    return res.json({
      items, total: items.length, exists: true, dbTitle, cmdbNo, projectName: item.projectName,
    });
  } catch (error) {
    console.error("Case testcases query error for %s:", caseId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "取得に失敗しました",
    });
  }
});

// ── TestCase → BUG 移管 ────────────────────────────────────────────────
// テストケースから BUG 一覧表にレコードを1件作る。
// No はシステムごとに 1 から連番 (システムが変わればまた 1 から)。
// システムは BUG 表では rollup (テスト案件名 relation 由来) なので Notion 側で
// 絞り込めない。全件取得してメモリ上で分類する (BUG 総数は数十件規模)。

// プロパティの型に合わせて値を組む。書き込めない型 (rollup/created_by/formula)
// は null を返し、呼び出し側で除外する。
function buildBugProperty(prop: any, value: string): any {
  if (!prop || typeof prop !== "object") return null;
  const v = (value ?? "").trim();
  switch (prop.type) {
    case "title":
      return { title: v ? [{ type: "text", text: { content: v } }] : [] };
    case "rich_text":
      return { rich_text: v ? [{ type: "text", text: { content: v } }] : [] };
    case "number": {
      const n = Number(v.replace(/[^0-9.\-]/g, ""));
      return { number: v !== "" && Number.isFinite(n) ? n : null };
    }
    case "select":
      return { select: v ? { name: v } : null };
    case "multi_select": {
      // 読み取り (propertyToPlainText) は ", " 区切り。同じ区切りで戻す
      const names = v.split(/[,、]/).map((s) => s.trim()).filter(Boolean);
      return { multi_select: names.map((name) => ({ name })) };
    }
    case "status":
      return { status: v ? { name: v } : null };
    case "checkbox":
      return { checkbox: v === "true" };
    case "date": {
      const iso = toIsoDate(v);
      return { date: iso ? { start: iso } : null };
    }
    case "relation":
      return { relation: v ? [{ id: v }] : [] };
    default:
      return null;
  }
}

async function getBugSchema(databaseId: string): Promise<{ dataSourceId: string; properties: Record<string, any> }> {
  const database = await notion!.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) throw new Error("No data source found in NOTION_BUG_DATABASE_ID");
  const ds: any = await (notion as any).dataSources.retrieve({ data_source_id: dataSourceId });
  return { dataSourceId, properties: ds?.properties ?? {} };
}

// 移管済みかどうかの突き合わせキー。
// ケース番号は表 (システム+年度) ごとに 1 から振られるため単独では一意でない。
// BUG 側の システム と 月次(rollup) の年で絞って初めて一意になる。
function bugMatchKey(system: string, year: string, caseNo: string): string {
  return `${system.trim()}|${year}|${caseNo.trim()}`;
}

// 指定システム・年度の「ケース番号 → 移管済み BUG」を作る
// 1ケースに複数 BUG がある場合の代表状態: 未解決が1件でもあればそれ、全件 対応完了 なら 対応完了、それ以外は 対応不要
function mergeBugLinkStatus(a: string, b: string): string {
  const closed = new Set(["対応完了", "対応不要"]);
  if (!closed.has(a)) return a;
  if (!closed.has(b)) return b;
  return a === "対応完了" && b === "対応完了" ? "対応完了" : "対応不要";
}

async function loadTransferredBugs(
  databaseId: string,
  system: string,
  year: string,
): Promise<Map<string, { id: string; no: string; status: string }>> {
  const map = new Map<string, { id: string; no: string; status: string }>();
  const bugs = await queryAllBugItems(databaseId);
  for (const b of bugs) {
    const raw = (b.caseNumber ?? "").trim();
    if (!raw) continue;
    // システムは rollup なので複数値になることがある。含まれていれば対象
    if (system && !(b.system ?? "").includes(system)) continue;
    // 月次が取れない (relation 未設定) 場合は年で絞らない
    const bugYear = toMonthKeyServer(b.month).slice(0, 4);
    if (bugYear && year && bugYear !== year) continue;
    // ケース番号はカンマ or 改行で複数格納されている場合がある
    const caseNos = raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    for (const cn of caseNos) {
      const cur = map.get(cn);
      if (!cur) map.set(cn, { id: b.id, no: b.no, status: b.status });
      else cur.status = mergeBugLinkStatus(cur.status, b.status);
    }
  }
  return map;
}

// TestCase 一覧で「移管済み」バッジを出すための一括取得
app.get("/api/testcase/bug-status", async (req, res) => {
  const databaseId = process.env.NOTION_BUG_DATABASE_ID;
  const system = String(req.query.system ?? "").trim();
  const year = String(req.query.year ?? "").trim();
  if (!notion || !databaseId) {
    // BUG 表が未設定でも一覧自体は使えるようにする
    return res.json({ transferred: {} });
  }
  try {
    const map = await loadTransferredBugs(databaseId, system, year);
    const transferred: Record<string, { id: string; no: string; status: string }> = {};
    for (const [k, v] of map) transferred[k] = v;
    return res.json({ transferred });
  } catch (error) {
    console.error("Bug status query error:", error);
    return res.json({ transferred: {} });
  }
});

// BUG 1件の内容 (移管済みのケースから中身を見るため)
app.get("/api/test-center/bugs/single/:id", async (req, res) => {
  const databaseId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    // テスト案件名は relation。タイトルを解決するために1件だけ引く
    const relIds: string[] = ((page as any)?.properties?.["テスト案件名"]?.relation ?? [])
      .map((r: any) => r.id)
      .filter(Boolean);
    const relMap = new Map<string, string>();
    for (const rid of relIds) {
      try {
        const rel = await notion.pages.retrieve({ page_id: rid });
        relMap.set(rid, propertyToPlainText((rel as any)?.properties?.["案件名"]));
      } catch { /* 解決できなければ空のまま */ }
    }
    return res.json({ item: parseBugItem(page, relMap) });
  } catch (error) {
    console.error("Bug single query error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "取得に失敗しました",
    });
  }
});

// 移管ダイアログを開くための材料 (候補案件・採番・既定値)
app.get("/api/testcase/:id/bug-context", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  const progressDbId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !bugDbId || !progressDbId) {
    return res.status(503).json({
      error: "Notion 未設定",
      detail: "NOTION_API_KEY / NOTION_BUG_DATABASE_ID / NOTION_PROGRESS_DATABASE_ID を設定してください",
    });
  }
  const pageId = String(req.params.id ?? "").trim();
  const year = String(req.query.year ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });

  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    const tc: Record<string, string> = {};
    for (const f of ALL_TC_FIELDS) tc[f.name] = readTcPlain(page, f);

    const system = (tc["システム"] ?? "").trim();
    const isUc = tcTemplateFor(system).isUc;
    const cmdbNo = extractCmdbNo(tc["CMDB番号"]);
    const monthKey = year && tc["月次"]
      ? `${year}${String(Number(tc["月次"])).padStart(2, "0")}`
      : "";

    // 候補案件: CMDB番号 が一致するもの。月次まで一致するものがあればそれに絞る
    const allItems = await queryAllProgressItems(progressDbId);
    const byCmdb = allItems.filter(
      (it) => it.childProjectIds.length === 0 && cmdbNo && extractCmdbNo(it.projectName) === cmdbNo,
    );
    const byMonth = monthKey
      ? byCmdb.filter((it) => toMonthKeyServer(it.month) === monthKey)
      : [];
    const candidates = (byMonth.length > 0 ? byMonth : byCmdb).map((it) => ({
      id: it.id,
      projectName: it.projectName,
      month: it.month,
      system: it.system,
    }));

    // 採番: 同じシステムの最大 No + 1 (表示用。確定は保存時に finalizeBugNo で行う)
    const [nextNo, fieldOptions, envVersions] = await Promise.all([
      nextBugNo(bugDbId, system),
      getBugFieldOptions(bugDbId),
      loadBugEnvVersions(),
    ]);

    // モジュールは大分類 > 中分類 > 小分類。空はスキップ
    const moduleText = ["大分類", "中分類", "小分類"]
      .map((k) => (tc[k] ?? "").trim())
      .filter(Boolean)
      .join(" > ");

    // UnivContents はコース単位。NG になった検証項目を再現ステップに並べる
    const ucNgItems = UC_CHECK_ITEMS.filter((k) => (tc[k] ?? "").trim() === "NG");

    return res.json({
      testcase: tc,
      candidates,
      nextNo,
      defaults: {
        bugDesc: isUc ? (tc["course_name"] ?? "") : (tc["テスト内容"] ?? ""),
        judgment: "NG",
        status: "対応待ち",
        // 実施者にはテストケースの作成者 (UnivContents は作業者) を入れる
        assignee: (isUc ? tc["作業者"] : tc["作成者"]) ?? "",
        module: isUc ? (tc["course_no"] ?? "") : moduleText,
        reproSteps: isUc ? ucNgItems.map((k) => `${k}: NG`).join("\n") : (tc["ステップ"] ?? ""),
        expectedResult: isUc ? ucNgItems.map((k) => `${k}: OK`).join("\n") : (tc["予期結果"] ?? ""),
        priority: tc["優先級"] ?? "",
        caseNumber: tc["ケース番号"] ?? "",
        execDate: new Date().toISOString().slice(0, 10),
        browserVersion: (isUc && tc["CHROME"]) || (envVersions.chrome ?? ""),
        appVersion: [
          envVersions.IOS ? `iOS ${envVersions.IOS}` : "",
          envVersions.Android ? `Android ${envVersions.Android}` : "",
        ].filter(Boolean).join(", "), // アプリバージョン は multi_select。", " 区切りで1件ずつ入る
      },
      fieldOptions,
    });
  } catch (error) {
    console.error("Bug context error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "取得に失敗しました",
    });
  }
});

// スクリーンショットを Notion にアップロードし、file_upload_id を返す
app.post("/api/testcase/upload-bug-image", upload.single("file"), async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const file = req.file;
  if (!file) return res.status(400).json({ error: "ファイルが必要です" });
  if (!file.mimetype.startsWith("image/")) {
    return res.status(400).json({ error: "画像ファイルのみ対応しています" });
  }

  try {
    const created: any = await notion.fileUploads.create({
      mode: "single_part",
      filename: file.originalname || "screenshot.png",
      content_type: file.mimetype,
    });
    const fileUploadId: string = created.id;

    await notion.fileUploads.send({
      file_upload_id: fileUploadId,
      file: { data: new Blob([file.buffer], { type: file.mimetype }), filename: file.originalname || "screenshot.png" },
    });

    return res.json({ fileUploadId });
  } catch (error) {
    console.error("Bug image upload error:", error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "アップロードに失敗しました",
    });
  }
});

// ── BUG 採番・作成材料 (移管と BUG 一覧の新規作成で共用) ──────────────

// 同じシステムの最大 No + 1。システムは BUG 表では rollup なので含むかで判定する
async function nextBugNo(bugDbId: string, system: string, forceRefresh = false): Promise<string> {
  const bugs = await queryAllBugItems(bugDbId, forceRefresh);
  let maxNo = 0;
  for (const b of bugs) {
    if (system && !(b.system ?? "").includes(system)) continue;
    const n = Number((b.no ?? "").replace(/[^0-9]/g, ""));
    if (Number.isFinite(n) && n > maxNo) maxNo = n;
  }
  return String(maxNo + 1);
}

// 案件 (進捗管理表の行) のシステム。複数値のときは先頭を使う (case-testcases と同じ)
async function caseSystemOf(caseId: string): Promise<string> {
  const page = await notion!.pages.retrieve({ page_id: caseId });
  return (parseProgressItem(page).system ?? "").split(",")[0].trim();
}

// 保存直前の確定採番。キャッシュを使わず BUG 表の最新値から取る
async function finalizeBugNo(caseId: string): Promise<string> {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID!;
  return nextBugNo(bugDbId, await caseSystemOf(caseId), true);
}

// 環境バージョン (Chrome / iOS / Android)。取れなければ既定値
async function loadBugEnvVersions(): Promise<Record<string, string>> {
  const envDbId = process.env.NOTION_ENV_VERSION_DATABASE_ID;
  if (!envDbId) return { ...DEFAULT_ENV_VERSIONS };
  try {
    const map = await queryConfigTable(envDbId);
    const out: Record<string, string> = { ...DEFAULT_ENV_VERSIONS };
    for (const [k, row] of Object.entries(map)) {
      if (k === "chrome" || k === "IOS" || k === "ios" || k === "Android") {
        out[k === "ios" ? "IOS" : k] = row.value;
      }
    }
    return out;
  } catch {
    return { ...DEFAULT_ENV_VERSIONS };
  }
}

// BUG 一覧の新規作成ダイアログの材料 (案件候補・選択肢・既定値)
app.get("/api/test-center/bugs/new-context", async (_req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  const progressDbId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !bugDbId || !progressDbId) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  try {
    const [allItems, fieldOptions, envVersions] = await Promise.all([
      queryAllProgressItems(progressDbId),
      getBugFieldOptions(bugDbId),
      loadBugEnvVersions(),
    ]);
    // BUG のシステム・月次は案件の rollup なので、末端の案件だけを候補にする
    const candidates = allItems
      .filter((it) => it.childProjectIds.length === 0)
      .map((it) => ({ id: it.id, projectName: it.projectName, month: it.month, system: it.system }))
      .sort((a, b) =>
        (toMonthKeyServer(b.month) || "").localeCompare(toMonthKeyServer(a.month) || "")
        || a.projectName.localeCompare(b.projectName));
    return res.json({
      candidates,
      fieldOptions,
      defaults: {
        judgment: "NG",
        status: "対応待ち",
        execDate: new Date().toISOString().slice(0, 10),
        browserVersion: envVersions.chrome ?? "",
        appVersion: [
          envVersions.IOS ? `iOS ${envVersions.IOS}` : "",
          envVersions.Android ? `Android ${envVersions.Android}` : "",
        ].filter(Boolean).join(", "),
      },
    });
  } catch (error) {
    console.error("Bug new-context error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

// 選んだ案件のシステムでの No 候補 (表示用。確定は保存時)
app.get("/api/test-center/bugs/next-no", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !bugDbId) return res.status(503).json({ error: "Notion 未設定" });
  const caseId = String(req.query.caseId ?? "").trim();
  if (!caseId) return res.status(400).json({ error: "caseId は必須です" });
  try {
    const system = await caseSystemOf(caseId);
    return res.json({ system, nextNo: await nextBugNo(bugDbId, system) });
  } catch (error) {
    console.error("Bug next-no error for %s:", caseId, error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

// BUG 一覧からの新規作成 (テストケースを経由しない)
app.post("/api/test-center/bugs", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !bugDbId) return res.status(503).json({ error: "Notion 未設定" });
  const b = (req.body ?? {}) as Record<string, any>;
  // 案件が無いと システム/月次 の rollup が空になり、採番体系からも外れる
  if (!String(b.caseId ?? "").trim()) return res.status(400).json({ error: "テスト案件を選択してください" });
  if (!String(b.bugDesc ?? "").trim()) return res.status(400).json({ error: "Bug説明を入力してください" });
  if (!String(b.actualResult ?? "").trim()) return res.status(400).json({ error: "実際結果を入力してください" });
  try {
    const requestedNo = String(b.no ?? "");
    b.no = await finalizeBugNo(String(b.caseId));
    // ケース番号はテストケースとの関連付けなので、一覧からの新規では入れない
    b.caseNumber = "";
    const created = await createBugPage(bugDbId, b);
    return res.json({ ok: true, ...created, requestedNo });
  } catch (error) {
    console.error("Bug create error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "作成に失敗しました" });
  }
});

// BUG 削除 (Notion のアーカイブ。ゴミ箱から復元できる)。
// 移管元テストケースのテスト結果は変えない (関連付け解除と同じ扱い)
app.delete("/api/test-center/bugs/:id", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion 未設定" });
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  try {
    await notion.pages.update({ page_id: pageId, archived: true } as any);
    invalidateBugCache();
    return res.json({ ok: true });
  } catch (error) {
    console.error("Bug delete error for %s:", pageId, error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "削除に失敗しました" });
  }
});

// BUG 表に1件作る (プロパティ + 詳細説明/截图の子ブロック)。
// 子ブロックの追加が失敗しても BUG 作成自体は成功として扱い、結果だけ返す。
async function createBugPage(
  bugDbId: string,
  b: Record<string, any>,
): Promise<{ bugId: string; bugNo: string; skipped: string[]; childrenAttached: boolean; childrenError: string | null }> {
  const { dataSourceId, properties: schema } = await getBugSchema(bugDbId);

  const values: Record<string, string> = {
    "No": b.no ?? "",
    "テスト案件名": b.caseId ?? "",
    "Bug説明": b.bugDesc ?? "",
    "実際結果": b.actualResult ?? "",
    "判定": b.judgment ?? "",
    "ステータス": b.status ?? "",
    "モジュール": b.module ?? "",
    "再現ステップ": b.reproSteps ?? "",
    "予定結果": b.expectedResult ?? "",
    "優先度": b.priority ?? "",
    "ケース番号": b.caseNumber ?? "",
    "実施日": b.execDate ?? "",
    // 実施者。テキスト型なのでテストケースの作成者がそのまま入る
    "実施者": b.assignee ?? "",
    "ブラウザ / バージョン": b.browserVersion ?? "",
    "アプリバージョン": b.appVersion ?? "",
  };

  const props: Record<string, any> = {};
  const skipped: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const built = buildBugProperty(schema[name], value);
    if (built === null) {
      // 表に無い項目、または rollup など書けない型。値があるのに書けない場合だけ記録
      if (value.trim()) skipped.push(name);
      continue;
    }
    props[name] = built;
  }

  const created: any = await notion!.pages.create({
    parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
    properties: props,
  } as any);

  // 詳細説明 + 截图を子ブロックとして追加（失敗しても BUG 作成自体は成功扱い）
  const detailDesc = String(b.detailDesc ?? "").trim();
  const imageIds: string[] = Array.isArray(b.imageIds) ? b.imageIds : [];
  const childBlocks: any[] = [];
  if (detailDesc) {
    childBlocks.push({
      type: "paragraph",
      paragraph: { rich_text: [{ type: "text", text: { content: detailDesc } }] },
    });
  }
  for (const fid of imageIds) {
    childBlocks.push({
      type: "image",
      image: { type: "file_upload" as const, file_upload: { id: fid } },
    });
  }
  let childrenAttached = true;
  let childrenError: string | null = null;
  if (childBlocks.length > 0) {
    try {
      await notion!.blocks.children.append({ block_id: created.id, children: childBlocks });
    } catch (e) {
      childrenAttached = false;
      childrenError = e instanceof Error ? e.message : String(e);
    }
  }

  invalidateBugCache();
  return { bugId: created?.id ?? "", bugNo: values["No"], skipped, childrenAttached, childrenError };
}

// BUG を1件作り、元のテストケースのテスト結果を NG にする
app.post("/api/testcase/:id/transfer-bug", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !bugDbId) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const pageId = String(req.params.id ?? "").trim();
  const b = (req.body ?? {}) as Record<string, any>;
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  if (!String(b.caseId ?? "").trim()) {
    // 案件が決まらないと システム/月次 の rollup が空になり、
    // システムごとの採番体系から外れたレコードができてしまう
    return res.status(400).json({ error: "テスト案件を選択してください" });
  }
  if (!String(b.actualResult ?? "").trim()) {
    return res.status(400).json({ error: "実際結果を入力してください" });
  }

  try {
    // 画面で表示した No は開いた時点の値。同時に作られると重なるので保存時に取り直す
    const requestedNo = String(b.no ?? "");
    b.no = await finalizeBugNo(String(b.caseId));
    const created = await createBugPage(bugDbId, b);

    // 元のテストケースを NG にする。BUG は作れているので、ここが失敗しても
    // 全体は成功として扱い、結果だけ伝える
    let resultUpdated = true;
    let resultError: string | null = null;
    try {
      const tcPage = await notion.pages.retrieve({ page_id: pageId });
      const f = TESTCASE_NOTION_FIELDS.find((x) => x.name === "テスト結果")!;
      await notion.pages.update({
        page_id: pageId,
        properties: { ["テスト結果"]: buildTcPropertyValue(f, "NG", false) },
      } as any);
      void tcPage;
    } catch (e) {
      resultUpdated = false;
      resultError = e instanceof Error ? e.message : String(e);
    }

    invalidateBugCache();
    return res.json({ ok: true, ...created, requestedNo, resultUpdated, resultError });
  } catch (error) {
    console.error("Bug transfer error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "移管に失敗しました",
    });
  }
});

// 関連付け先の候補 BUG 一覧 (同じシステム + 同じ月次)
app.get("/api/testcase/:id/linkable-bugs", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !bugDbId) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });

  try {
    const page = await notion.pages.retrieve({ page_id: pageId });
    const tc: Record<string, string> = {};
    for (const f of TESTCASE_NOTION_FIELDS) tc[f.name] = readTcPlain(page, f);

    const system = (tc["システム"] ?? "").trim();
    const year = String(req.query.year ?? "").trim();

    const bugs = await queryAllBugItems(bugDbId);
    const items: { id: string; no: string; bugDesc: string; caseNumbers: string[]; month: string }[] = [];
    for (const b of bugs) {
      if (system && !(b.system ?? "").includes(system)) continue;
      const caseNumbers = (b.caseNumber ?? "")
        .split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
      items.push({ id: b.id, no: b.no, bugDesc: b.bugDesc, caseNumbers, month: b.month ?? "" });
    }
    // 月次の降順 → 同月内は No 降順
    items.sort((a, b) => {
      const ma = toMonthKeyServer(a.month) || "000000";
      const mb = toMonthKeyServer(b.month) || "000000";
      if (ma !== mb) return mb.localeCompare(ma);
      const na = Number(a.no.replace(/[^0-9]/g, ""));
      const nb = Number(b.no.replace(/[^0-9]/g, ""));
      return (Number.isFinite(nb) ? nb : 0) - (Number.isFinite(na) ? na : 0);
    });

    return res.json({ items });
  } catch (error) {
    console.error("Linkable bugs error for %s:", pageId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "取得に失敗しました",
    });
  }
});

// 既存 BUG にケース番号を追加で紐付ける
app.post("/api/testcase/:id/link-bug", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !bugDbId) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const pageId = String(req.params.id ?? "").trim();
  const body = (req.body ?? {}) as { bugId?: string };
  const bugId = String(body.bugId ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  if (!bugId) return res.status(400).json({ error: "bugId は必須です" });

  try {
    // 元テストケースからケース番号を取得
    const tcPage = await notion.pages.retrieve({ page_id: pageId });
    const tc: Record<string, string> = {};
    for (const f of TESTCASE_NOTION_FIELDS) tc[f.name] = readTcPlain(tcPage, f);
    const newCaseNo = (tc["ケース番号"] ?? "").trim();
    if (!newCaseNo) {
      return res.status(400).json({ error: "元テストケースにケース番号がありません" });
    }

    // BUG の既存ケース番号を読み、重複でなければ追加
    const bugPage = await notion.pages.retrieve({ page_id: bugId });
    const existing = propertyToPlainText((bugPage as any)?.properties?.["ケース番号"]);
    const existingNos = existing.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    if (existingNos.includes(newCaseNo)) {
      return res.status(409).json({ error: `ケース番号 ${newCaseNo} は既に関連付けられています` });
    }
    const updated = [...existingNos, newCaseNo].join("\n");

    // ケース番号を更新
    const { properties: schema } = await getBugSchema(bugDbId);
    const built = buildBugProperty(schema["ケース番号"], updated);
    if (built) {
      await notion.pages.update({
        page_id: bugId,
        properties: { "ケース番号": built },
      } as any);
    }

    // 元テストケースのテスト結果を NG にする
    let resultUpdated = true;
    let resultError: string | null = null;
    try {
      const f = TESTCASE_NOTION_FIELDS.find((x) => x.name === "テスト結果")!;
      await notion.pages.update({
        page_id: pageId,
        properties: { ["テスト結果"]: buildTcPropertyValue(f, "NG", false) },
      } as any);
    } catch (e) {
      resultUpdated = false;
      resultError = e instanceof Error ? e.message : String(e);
    }

    invalidateBugCache();
    return res.json({
      ok: true,
      bugId,
      bugNo: propertyToPlainText((bugPage as any)?.properties?.["No"]),
      resultUpdated,
      resultError,
    });
  } catch (error) {
    console.error("Link bug error for %s -> %s:", pageId, bugId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "関連付けに失敗しました",
    });
  }
});

// 既存 BUG からケース番号の紐付けを解除する
app.post("/api/testcase/:id/unlink-bug", async (req, res) => {
  const bugDbId = process.env.NOTION_BUG_DATABASE_ID;
  if (!notion || !bugDbId) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const pageId = String(req.params.id ?? "").trim();
  const body = (req.body ?? {}) as { bugId?: string };
  const bugId = String(body.bugId ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  if (!bugId) return res.status(400).json({ error: "bugId は必須です" });

  try {
    const tcPage = await notion.pages.retrieve({ page_id: pageId });
    const tc: Record<string, string> = {};
    for (const f of TESTCASE_NOTION_FIELDS) tc[f.name] = readTcPlain(tcPage, f);
    const caseNo = (tc["ケース番号"] ?? "").trim();
    if (!caseNo) {
      return res.status(400).json({ error: "元テストケースにケース番号がありません" });
    }

    const bugPage = await notion.pages.retrieve({ page_id: bugId });
    const existing = propertyToPlainText((bugPage as any)?.properties?.["ケース番号"]);
    const existingNos = existing.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    const updated = existingNos.filter((n) => n !== caseNo);

    if (updated.length === existingNos.length) {
      return res.status(404).json({ error: `ケース番号 ${caseNo} はこの BUG に関連付けられていません` });
    }

    const { properties: schema } = await getBugSchema(bugDbId);
    const built = buildBugProperty(schema["ケース番号"], updated.join("\n"));
    if (built) {
      await notion.pages.update({
        page_id: bugId,
        properties: { "ケース番号": built },
      } as any);
    }

    invalidateBugCache();
    return res.json({ ok: true });
  } catch (error) {
    console.error("Unlink bug error for %s -> %s:", pageId, bugId, error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "解除に失敗しました",
    });
  }
});

app.get("/api/testcase/list", async (req, res) => {
  const system = String(req.query.system ?? "").trim();
  const year = Number(String(req.query.year ?? "").trim());
  if (!system || !Number.isFinite(year) || year <= 0) {
    return res.status(400).json({ error: "system と year は必須です" });
  }
  const parentPageId = process.env.NOTION_TESTCASE_PARENT_PAGE_ID;
  if (!notion || !parentPageId) {
    return res.status(503).json({
      error: "Notion 未設定",
      detail: "NOTION_API_KEY / NOTION_TESTCASE_PARENT_PAGE_ID を設定してください",
    });
  }
  try {
    const dbTitle = `${system}${year}`;
    const databaseId = await findTestcaseDatabaseId(parentPageId, dbTitle);

    if (!databaseId) return res.json({ items: [], total: 0, exists: false, dbTitle });

    // v5: プロパティ/行は data source 側にあるため data_source_id を解決する
    const db: any = await notion.databases.retrieve({ database_id: databaseId });
    const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) return res.json({ items: [], total: 0, exists: false, dbTitle });

    const index = await loadTestcaseIndex(dataSourceId);
    // 変更された項目 (赤字) は行に混ぜず、ページID をキーにした別マップで返す。
    // 行は値がすべて文字列という前提で扱われているため、配列を混ぜると型が崩れる。
    const changed: Record<string, string[]> = {};
    const fields = tcTemplateFor(system).fields;
    const items = Array.from(index.values()).map((page: any) => {
      const row: Record<string, string> = { id: page.id };
      const red: string[] = [];
      for (const f of fields) {
        row[f.name] = readTcPlain(page, f);
        if (isTcFieldChanged(page, f)) red.push(f.name);
      }
      if (red.length) changed[page.id] = red;
      return row;
    });
    // ケース番号の数値順で安定ソート
    items.sort((a, b) =>
      (a["ケース番号"] || "").localeCompare(b["ケース番号"] || "", undefined, { numeric: true })
    );
    return res.json({ items, total: items.length, exists: true, dbTitle, changed });
  } catch (error) {
    console.error("Testcase list error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

// 詳細ダイアログから編集できる項目。
// ケース番号は重複判定のキー、システム/月次はどのテーブルの行かを決める値、
// バージョンと作成/更新の各項目はアップロード時に管理されるので対象外。
const TESTCASE_EDITABLE_FIELDS = new Set([
  "CMDB番号", "大分類", "中分類", "小分類", "機能名", "要件名",
  "テスト内容", "前提条件", "ステップ", "予期結果",
  "ポイント", "優先級", "カテゴリ", "状態", "テスト結果",
  "再テスト結果", "再実施日", "再実施者", "関連NO", "備考",
  // UnivContents (ケース番号/システム/月次/バージョンは同じ理由で対象外)
  "course_no", "course_name", "版数", "CHROME", ...UC_CHECK_ITEMS,
  "作業者", "作業日", "確認者", "確認日", "ページ数",
]);

// テストケース1件を更新する
app.post("/api/testcase/:id/update", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const pageId = String(req.params.id ?? "").trim();
  const fields = req.body?.fields;
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  if (!fields || typeof fields !== "object") {
    return res.status(400).json({ error: "fields は必須です" });
  }

  const properties: Record<string, any> = {};
  const rejected: string[] = [];
  for (const [name, raw] of Object.entries(fields as Record<string, unknown>)) {
    if (!TESTCASE_EDITABLE_FIELDS.has(name)) {
      rejected.push(name);
      continue;
    }
    const f = ALL_TC_FIELDS.find((x) => x.name === name);
    if (!f) {
      rejected.push(name);
      continue;
    }
    // 編集値は赤字にしない (赤字はアップロード時の差分表示用)
    properties[name] = buildTcPropertyValue(f, String(raw ?? "").trim(), false);
  }
  if (rejected.length) {
    return res.status(400).json({ error: `編集できない項目です: ${rejected.join("、")}` });
  }
  if (Object.keys(properties).length === 0) {
    return res.status(400).json({ error: "更新する項目がありません" });
  }

  try {
    await notion.pages.update({ page_id: pageId, properties } as any);
    return res.json({ ok: true });
  } catch (error) {
    console.error("Testcase update error:", error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "更新に失敗しました",
    });
  }
});

// テストケースのページ本文 (直下) にある画像ブロック
async function listTestcaseImages(pageId: string): Promise<{ id: string; url: string }[]> {
  const items: { id: string; url: string }[] = [];
  let cursor: string | undefined;
  do {
    const r: any = await withNotionRetry("blocks.children.list", () =>
      notion!.blocks.children.list({ block_id: pageId, start_cursor: cursor, page_size: 100 }),
    );
    for (const b of r.results as any[]) {
      if (b.type !== "image") continue;
      const url = b.image?.type === "external" ? b.image.external?.url : b.image?.file?.url;
      if (url) items.push({ id: b.id, url });
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return items;
}

// テストケースの截图一覧
app.get("/api/testcase/:id/images", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion 未設定" });
  try {
    return res.json({ items: await listTestcaseImages(req.params.id) });
  } catch (error) {
    console.error("Testcase images error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

// テストケースの截图を本文に追加・削除する。
// imageIds は /api/testcase/upload-bug-image の戻り値、removeIds は画像ブロックの ID
app.post("/api/testcase/:id/images", async (req, res) => {
  if (!notion) return res.status(503).json({ error: "Notion 未設定" });
  const pageId = req.params.id;
  const toIds = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : [];
  const imageIds = toIds(req.body?.imageIds);
  const removeIds = toIds(req.body?.removeIds);
  if (imageIds.length === 0 && removeIds.length === 0) {
    return res.status(400).json({ error: "追加または削除する画像がありません" });
  }
  try {
    // 削除を先に行う。追加は1回の呼び出しなので、途中で失敗して再保存しても二重に追加されない
    if (removeIds.length > 0) {
      // このケースの本文にある画像だけを消す (削除済み・他ページのブロックは対象外)
      const targets = (await listTestcaseImages(pageId)).filter((i) => removeIds.includes(i.id));
      for (const { id } of targets) {
        await withNotionRetry("blocks.delete", () => notion!.blocks.delete({ block_id: id }));
      }
    }
    if (imageIds.length > 0) {
      await notion.blocks.children.append({
        block_id: pageId,
        children: imageIds.map((id) => ({
          type: "image" as const,
          image: { type: "file_upload" as const, file_upload: { id } },
        })),
      });
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error("Testcase images update error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "保存に失敗しました" });
  }
});

// テストケース1件を削除する (Notion のアーカイブ)
app.delete("/api/testcase/:id", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion 未設定" });
  }
  const pageId = String(req.params.id ?? "").trim();
  if (!pageId) return res.status(400).json({ error: "id は必須です" });
  try {
    await notion.pages.update({ page_id: pageId, archived: true } as any);
    return res.json({ ok: true });
  } catch (error) {
    console.error("Testcase delete error:", error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "削除に失敗しました",
    });
  }
});

// TestCase 画面の絞り込み結果を Excel にする。
// Testcase Format の出力と同じ書式にするため、行の組み立てだけここで行い
// 書式は writeTestcaseHeader/Row と autoFitTestcaseColumns に任せる。
// 統計ブロックは付けない。あれは「今回アップロードした CSV」の集計であり、
// Notion に蓄積された行を条件で絞ったものとは母数の意味が違うため。
app.post("/api/testcase/export", async (req, res) => {
  const rows = req.body?.rows;
  const title = String(req.body?.title ?? "testcase").trim() || "testcase";
  const tpl = tcTemplateFor(String(req.body?.system ?? ""));
  if (!Array.isArray(rows)) {
    return res.status(400).json({ error: "rows は必須です" });
  }
  if (rows.length === 0) {
    return res.status(400).json({ error: "出力対象がありません" });
  }

  try {
    // UnivContents 以外はインポート形式 (Notion 全項目)。記入してそのままインポートで戻せる。
    // テスト結果の「未実施」は空欄で出す (空欄 = 未実施。インポートの選択肢に無いため)
    if (!tpl.isUc) {
      const out = (rows as Record<string, string>[]).map((r) =>
        (r["テスト結果"] || "").trim() === "未実施" ? { ...r, "テスト結果": "" } : r);
      const buffer = await buildImportWorkbook(out);
      res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.set(
        "Content-Disposition",
        `attachment; filename="testcase.xlsx"; filename*=UTF-8''${encodeURIComponent(`【試験仕様書TestCenter】${title}.xlsx`)}`,
      );
      return res.send(buffer);
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sheet");
    writeTestcaseHeader(ws, tpl.headers);

    for (const row of rows as Record<string, string>[]) {
      const out = new Array(tpl.headers.length).fill("");
      for (const f of tpl.fields) {
        // col=null は Excel に列が無い項目 (月次/大中小分類)。
        // 逆に Excel 10列目「対応」は Notion に項目が無いので空のまま。
        // UnivContents の CMDB番号 は列の外 (col >= 列数) なので出さない。
        if (f.col !== null && f.col < out.length) out[f.col] = String(row[f.name] ?? "");
      }
      writeTestcaseRow(ws, out, tpl.resultCol);
    }

    autoFitTestcaseColumns(ws);

    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const filename = tpl.isUc ? `【ブラウザ検証リスト】${title}.xlsx` : `【試験仕様書TestCenter】${title}.xlsx`;
    res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.set(
      "Content-Disposition",
      `attachment; filename="testcase.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    return res.send(buffer);
  } catch (error) {
    console.error("Testcase export error:", error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : "出力に失敗しました",
    });
  }
});

// 弾窓のシステム候補 (進捗管理表の System を重複排除)
app.get("/api/testcase-format/systems", async (_req, res) => {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ systems: [] });
  }
  try {
    const items = await queryAllProgressItems(databaseId);
    const set = new Set<string>();
    for (const it of items) {
      const s = (it.system || "").trim();
      if (s) set.add(s);
    }
    return res.json({ systems: Array.from(set).sort() });
  } catch (error) {
    console.error("Testcase systems query error:", error);
    return res.json({ systems: [] });
  }
});

// Notion 登録先 (システム・年度・月次) をリクエストから取り出す。揃っていなければ null
function parseTcNotionTarget(body: any): { system: string; year: number; month: number; cmdbNo: string } | null {
  const system = String(body?.system ?? "").trim();
  const year = Number(String(body?.year ?? "").trim());
  const month = Number(String(body?.month ?? "").trim());
  if (!system || !Number.isFinite(year) || year <= 0 || !Number.isFinite(month) || month < 1 || month > 12) {
    return null;
  }
  // CMDB番号 は UnivContents のみ。CSV に列が無い行へ入れる
  const cmdbNo = String(body?.cmdbNo ?? "").trim();
  return { system, year, month, cmdbNo };
}

// Notion 登録のみを TESTCASE_NOTION_BATCH_SIZE 行ずつ行う (Excel 整形は /api/testcase-format)。
// 前端は next が null になるまで start を進めて繰り返し呼ぶ
app.post("/api/testcase-format/notion", upload.array("files", 20), async (req, res) => {
  const multerFiles = req.files as Express.Multer.File[];
  if (!multerFiles || multerFiles.length === 0) {
    return res.status(400).json({ error: "No files provided" });
  }
  const target = parseTcNotionTarget(req.body);
  if (!target) {
    return res.status(400).json({ error: "システム・年度・月次を指定してください" });
  }
  const parentPageId = process.env.NOTION_TESTCASE_PARENT_PAGE_ID;
  if (!notion || !parentPageId) {
    return res.status(503).json({ error: "Notion 未設定 (NOTION_API_KEY / NOTION_TESTCASE_PARENT_PAGE_ID)" });
  }
  const startRaw = Number(String((req.body as any)?.start ?? "0").trim());
  const start = Number.isInteger(startRaw) && startRaw >= 0 ? startRaw : 0;
  try {
    const csvTexts = multerFiles.map((f) => f.buffer.toString("utf8"));
    const { system, year, month, cmdbNo } = target;
    const result = await uploadTestcasesToNotion(parentPageId, system, year, month, csvTexts, cmdbNo, {
      start,
      limit: TESTCASE_NOTION_BATCH_SIZE,
    });
    return res.json(result);
  } catch (e) {
    console.error("Testcase Notion upload error:", e);
    return res.status(500).json({ error: e instanceof Error ? e.message : "Notion 登録に失敗しました" });
  }
});

app.post("/api/testcase-format", upload.array("files", 20), async (req, res) => {
  const multerFiles = req.files as Express.Multer.File[];
  if (!multerFiles || multerFiles.length === 0) {
    return res.status(400).json({ error: "No files provided" });
  }
  try {
    const built: { outputName: string; buffer: Buffer; groups: TestCaseGroupStat[]; inputName: string }[] = [];
    const csvTexts: string[] = [];
    for (const file of multerFiles) {
      const inputName = Buffer.from(file.originalname, "latin1").toString("utf8");
      const csvText = file.buffer.toString("utf8");
      csvTexts.push(csvText);
      const { outputName, buffer, groups } = isUnivContentsCsv(csvText)
        ? await buildUnivContentsXlsx(inputName, csvText)
        : await buildTestCaseXlsx(inputName, csvText);
      built.push({ inputName, outputName, buffer, groups });
    }

    // Notion 登録 (システム・年度が指定された場合のみ)。失敗しても Excel 出力は継続する
    const target = parseTcNotionTarget(req.body);
    let notionResult: TcUploadResult | null = null;
    let notionError: string | null = null;
    if (target) {
      const parentPageId = process.env.NOTION_TESTCASE_PARENT_PAGE_ID;
      if (!notion || !parentPageId) {
        notionError = "Notion 未設定 (NOTION_API_KEY / NOTION_TESTCASE_PARENT_PAGE_ID)";
      } else {
        try {
          const { system, year, month, cmdbNo } = target;
          notionResult = await uploadTestcasesToNotion(parentPageId, system, year, month, csvTexts, cmdbNo);
        } catch (e) {
          console.error("Testcase Notion upload error:", e);
          notionError = e instanceof Error ? e.message : "Notion 登録に失敗しました";
        }
      }
    }

    const results = built.map((b) => ({
      inputName: b.inputName,
      outputName: b.outputName,
      groups: b.groups,
    }));

    let downloadBase64: string;
    let downloadName: string;
    let downloadMime: string;
    if (built.length === 1) {
      downloadBase64 = built[0].buffer.toString("base64");
      downloadName = built[0].outputName;
      downloadMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    } else {
      const zip = new JSZip();
      const usedNames = new Set<string>();
      for (const b of built) {
        // 同名 CSV が複数あっても zip 内で上書きされないよう連番を付与
        let name = b.outputName;
        if (usedNames.has(name)) {
          const dot = name.lastIndexOf(".");
          const stem = dot >= 0 ? name.slice(0, dot) : name;
          const ext = dot >= 0 ? name.slice(dot) : "";
          let n = 1;
          do { name = `${stem}_${n}${ext}`; n++; } while (usedNames.has(name));
        }
        usedNames.add(name);
        zip.file(name, b.buffer);
      }
      const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
      downloadBase64 = zipBuffer.toString("base64");
      downloadName = "testcase_formatted.zip";
      downloadMime = "application/zip";
    }

    return res.json({ results, downloadBase64, downloadName, downloadMime, notionResult, notionError });
  } catch (error) {
    console.error("TestCase format error:", error);
    return res.status(500).json({ error: "Failed to format testcase CSV" });
  }
});

// ── 環境バージョン設定 (Chrome / iOS / Android を Notion で一元管理) ──
// 取得できない場合のフォールバック。報告資料が欠けないよう常にこの値を返す。
const DEFAULT_ENV_VERSIONS: Record<string, string> = {
  chrome: "150.0.7871.115",
  IOS: "26.1",
  Android: "16",
};

// key → { value, comment } のマップを返す (key/value/comment 属性を持つ Notion DB を読む)
// chrome/IOS/Android の環境バージョンに加え、KPI_N_M の目標値も含む
type ConfigRow = { value: string; comment: string };
async function queryConfigTable(databaseId: string): Promise<Record<string, ConfigRow>> {
  if (!notion) return {};

  const database = await notion.databases.retrieve({ database_id: databaseId });
  const dataSourceId = (database as any)?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) {
    throw new Error("No data source found in NOTION_ENV_VERSION_DATABASE_ID");
  }

  // テストURL 等で行が増えるため 100 件を超えてもすべて読む
  const pages: any[] = [];
  let cursor: string | undefined = undefined;
  do {
    const r: any = await notion.dataSources.query({
      data_source_id: dataSourceId,
      page_size: 100,
      start_cursor: cursor,
    });
    pages.push(...(r.results ?? []));
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);

  const map: Record<string, ConfigRow> = {};
  for (const page of pages) {
    const p = page?.properties ?? {};
    const key = propertyToPlainText(p["key"]).trim();
    const value = propertyToPlainText(p["value"]).trim();
    const comment = propertyToPlainText(p["comment"]).trim();
    if (key && value) map[key] = { value, comment };
  }
  return map;
}

// <システム>_TESTURL<n> の行をシステム別にまとめる（計画資料・結果報告のテスト環境欄で使う）。
// value が空の行は queryConfigTable で除かれる。label は comment（空なら表示側で [URL]）
function collectTestUrls(map: Record<string, ConfigRow>): Record<string, { label: string; url: string }[]> {
  const grouped: Record<string, { n: number; label: string; url: string }[]> = {};
  for (const [key, row] of Object.entries(map)) {
    const m = key.match(/^([A-Z0-9_]+)_TESTURL(\d+)$/);
    if (!m) continue;
    (grouped[m[1]] ??= []).push({ n: Number(m[2]), label: row.comment, url: row.value });
  }
  const out: Record<string, { label: string; url: string }[]> = {};
  for (const [prefix, rows] of Object.entries(grouped)) {
    out[prefix] = rows.sort((a, b) => a.n - b.n).map(({ label, url }) => ({ label, url }));
  }
  return out;
}

// KPI_N_M の行を 上期(_1)/下期(_2) に振り分ける。ラベルは comment 列から取得し、
// "上期" / "下期" 接頭辞は表示側でグループ見出しがあるため取り除く
function partitionKpiTargets(map: Record<string, ConfigRow>): {
  first: { label: string; value: string }[];
  second: { label: string; value: string }[];
} {
  const first: { label: string; value: string }[] = [];
  const second: { label: string; value: string }[] = [];
  const stripPrefix = (s: string) => s.replace(/^(上期|下期)/, '').trim();
  // key 名の N をソート順とするための補助
  const parseIndex = (key: string): number => {
    const m = key.match(/^KPI_(\d+)_[12]$/);
    return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
  };
  const rows: { key: string; row: ConfigRow; suffix: '1' | '2' }[] = [];
  for (const [key, row] of Object.entries(map)) {
    if (!key.startsWith("KPI_")) continue;
    if (key.endsWith("_1")) rows.push({ key, row, suffix: '1' });
    else if (key.endsWith("_2")) rows.push({ key, row, suffix: '2' });
  }
  rows.sort((a, b) => parseIndex(a.key) - parseIndex(b.key));
  for (const { row, suffix } of rows) {
    const label = stripPrefix(row.comment) || row.comment;
    if (!label) continue;
    (suffix === '1' ? first : second).push({ label, value: row.value });
  }
  return { first, second };
}

app.get("/api/config/env-versions", async (_req, res) => {
  const databaseId = process.env.NOTION_ENV_VERSION_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ ...DEFAULT_ENV_VERSIONS });
  }
  try {
    const map = await queryConfigTable(databaseId);
    // 既定値をベースに、表で取得できた chrome/IOS/Android のみ上書き
    // (KPI_ 行はここでは無視される。互換性のため既定値はそのまま返す)
    const envOnly: Record<string, string> = {};
    for (const [k, row] of Object.entries(map)) {
      if (k === "chrome" || k === "IOS" || k === "ios" || k === "Android") {
        // IOS/ios 表記の揺れを吸収して IOS に統一
        envOnly[k === "ios" ? "IOS" : k] = row.value;
      }
    }
    // testUrls は取得できた時だけ返す（無ければ画面側で「取得できませんでした」と表示）
    return res.json({ ...DEFAULT_ENV_VERSIONS, ...envOnly, testUrls: collectTestUrls(map) });
  } catch (error) {
    console.error("Env versions query error:", error);
    return res.json({ ...DEFAULT_ENV_VERSIONS });
  }
});

// KPI 目標値を取得 (案件一覧の上期/下期モードで最上方に表示)
app.get("/api/config/kpi-targets", async (_req, res) => {
  const databaseId = process.env.NOTION_ENV_VERSION_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ first: [], second: [] });
  }
  try {
    const map = await queryConfigTable(databaseId);
    return res.json(partitionKpiTargets(map));
  } catch (error) {
    console.error("KPI targets query error:", error);
    return res.json({ first: [], second: [] });
  }
});

// レポート編集の「AI文書整理」で本文の前に付ける提示詞 (test_attribute の prompt1 行)。
// 取得できない時は空文字を返し、画面側でボタンを無効にする
app.get("/api/config/report-ai-prompt", async (_req, res) => {
  const databaseId = process.env.NOTION_ENV_VERSION_DATABASE_ID;
  if (!notion || !databaseId) {
    return res.json({ prompt: "" });
  }
  try {
    const map = await queryConfigTable(databaseId);
    return res.json({ prompt: map["prompt1"]?.value ?? "" });
  } catch (error) {
    console.error("Report AI prompt query error:", error);
    return res.json({ prompt: "" });
  }
});

// ── TestCase Library ──────────────────────────────────────────────────
// 基礎ケースライブラリ。NOTION_TESTCASE_LIBRARY_PARENT_ID 配下の子データベースを参照する。

const LIBRARY_FIELDS: TcField[] = [
  { name: "ケース番号", kind: "title", col: 0 },
  { name: "CMDB番号", kind: "rich_text", col: null },
  { name: "大分類", kind: "rich_text", col: null },
  { name: "中分類", kind: "rich_text", col: null },
  { name: "小分類", kind: "rich_text", col: null },
  { name: "機能名", kind: "rich_text", col: null },
  { name: "要件名", kind: "rich_text", col: null },
  { name: "テスト内容", kind: "rich_text", col: null },
  { name: "前提条件", kind: "rich_text", col: null },
  { name: "ステップ", kind: "rich_text", col: null },
  { name: "予期結果", kind: "rich_text", col: null },
  { name: "ポイント", kind: "rich_text", col: null },
  { name: "優先級", kind: "rich_text", col: null },
  { name: "カテゴリ", kind: "rich_text", col: null },
  { name: "状態", kind: "rich_text", col: null },
  { name: "テスト結果", kind: "select", col: null },
  { name: "備考", kind: "rich_text", col: null },
  { name: "関連NO", kind: "rich_text", col: null },
  { name: "正常/異常", kind: "rich_text", col: null },
  { name: "源", kind: "rich_text", col: null },
  { name: "システム", kind: "select", col: null },
  { name: "月次", kind: "select", col: null },
  { name: "バージョン", kind: "number", col: null },
  { name: "作成者", kind: "rich_text", col: null },
  { name: "作成日", kind: "date", col: null },
  { name: "更新者", kind: "rich_text", col: null },
  { name: "更新日", kind: "date", col: null },
];

app.get("/api/testcase-library/systems", async (_req, res) => {
  const parentPageId = process.env.NOTION_TESTCASE_LIBRARY_PARENT_ID;
  if (!notion || !parentPageId) {
    return res.status(503).json({
      error: "Notion 未設定",
      detail: "NOTION_API_KEY / NOTION_TESTCASE_LIBRARY_PARENT_ID を設定してください",
    });
  }
  try {
    const systems: { dbId: string; dbTitle: string; hasData: boolean }[] = [];
    let cursor: string | undefined = undefined;
    // 執行庫は「{system}{4桁年}」命名。ライブラリ DB を区別するため年度末尾を除外する
    const isYearSuffix = /\d{4}$/;
    do {
      const r: any = await notion.blocks.children.list({
        block_id: parentPageId,
        start_cursor: cursor,
        page_size: 100,
      });
      for (const block of r.results ?? []) {
        if (block.type === "child_database") {
          const title = (block.child_database?.title ?? "").trim();
          if (title && !isYearSuffix.test(title)) {
            systems.push({ dbId: block.id, dbTitle: title, hasData: false });
          }
        }
      }
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);

    for (const sys of systems) {
      try {
        const db: any = await notion.databases.retrieve({ database_id: sys.dbId });
        const dsId = db?.data_sources?.[0]?.id as string | undefined;
        if (!dsId) continue;
        const r: any = await (notion as any).dataSources.query({
          data_source_id: dsId,
          page_size: 1,
        });
        sys.hasData = (r?.results?.length ?? 0) > 0;
      } catch { /* skip */ }
    }

    return res.json({ systems });
  } catch (error) {
    console.error("Library systems error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

app.get("/api/testcase-library/list", async (req, res) => {
  const system = String(req.query.system ?? "").trim();
  if (!system) {
    return res.status(400).json({ error: "system は必須です" });
  }
  const parentPageId = process.env.NOTION_TESTCASE_LIBRARY_PARENT_ID;
  if (!notion || !parentPageId) {
    return res.status(503).json({
      error: "Notion 未設定",
      detail: "NOTION_API_KEY / NOTION_TESTCASE_LIBRARY_PARENT_ID を設定してください",
    });
  }
  try {
    const databaseId = await findTestcaseDatabaseId(parentPageId, system);
    if (!databaseId) return res.json({ items: [], total: 0, exists: false, dbTitle: system });

    const db: any = await notion.databases.retrieve({ database_id: databaseId });
    const dataSourceId = db?.data_sources?.[0]?.id as string | undefined;
    if (!dataSourceId) return res.json({ items: [], total: 0, exists: false, dbTitle: system });

    const pages: any[] = [];
    let cursor: string | undefined = undefined;
    do {
      const r: any = await (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: cursor,
        page_size: 100,
      });
      pages.push(...(r.results ?? []));
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);

    const items = pages.map((page: any) => {
      const row: Record<string, string> = { id: page.id };
      for (const f of LIBRARY_FIELDS) {
        row[f.name] = readTcPlain(page, f);
      }
      return row;
    });
    items.sort((a, b) =>
      (a["ケース番号"] || "").localeCompare(b["ケース番号"] || "", undefined, { numeric: true })
    );
    return res.json({ items, total: items.length, exists: true, dbTitle: system });
  } catch (error) {
    console.error("Library list error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

// ── TestCase Library → TestCase (案件に紐付けて登録) ──────────────────
// 登録先の表・月次・CMDB番号 は選んだ案件から決める。ケース番号は「CMDB番号-連番」(1始まり)。

type TestcaseTarget = {
  system: string;
  year: number;
  month: number;
  cmdbNo: string;
  dataSourceId: string;
  dbTitle: string;
};

// 案件 (進捗管理表の末端案件) から登録先を決める
async function resolveTestcaseTarget(caseId: string): Promise<TestcaseTarget> {
  const parentPageId = process.env.NOTION_TESTCASE_PARENT_PAGE_ID;
  if (!notion || !parentPageId) throw new Error("Notion 未設定 (NOTION_TESTCASE_PARENT_PAGE_ID)");
  const item = parseProgressItem(await notion.pages.retrieve({ page_id: caseId }));
  const system = (item.system ?? "").split(",")[0].trim();
  const monthKey = toMonthKeyServer(item.month);
  const cmdbNo = extractCmdbNo(item.projectName);
  if (!system) throw new Error("案件のシステムが設定されていません");
  if (!monthKey) throw new Error("案件の月次が設定されていません");
  if (!cmdbNo) throw new Error("案件名の先頭に CMDB番号 がありません");
  // UnivContents は別テンプレートの表のため、ライブラリのケースは登録できない
  if (tcTemplateFor(system).isUc) throw new Error(`${system} の案件にはコピーできません`);
  const year = Number(monthKey.slice(0, 4));
  const dbTitle = `${system}${year}`;
  const { dataSourceId } = await ensureTestcaseDatabase(parentPageId, dbTitle, TESTCASE_NOTION_FIELDS);
  return { system, year, month: Number(monthKey.slice(4)), cmdbNo, dataSourceId, dbTitle };
}

// 同じ CMDB番号 の既存ケースの最大連番と、コピー済みの関連NO (ライブラリのケース番号)
async function loadCmdbCaseState(target: TestcaseTarget): Promise<{ maxSeq: number; copiedLibNos: Set<string> }> {
  const index = await loadTestcaseIndex(target.dataSourceId);
  const re = new RegExp(`^${target.cmdbNo}-(\\d+)$`);
  const relField = TESTCASE_NOTION_FIELDS.find((f) => f.name === "関連NO")!;
  let maxSeq = 0;
  const copiedLibNos = new Set<string>();
  for (const [caseNo, page] of index) {
    const m = caseNo.match(re);
    if (!m) continue;
    maxSeq = Math.max(maxSeq, Number(m[1]));
    const rel = readTcPlain(page, relField).trim();
    if (rel) copiedLibNos.add(rel);
  }
  return { maxSeq, copiedLibNos };
}

// 1件登録。案件由来の項目とコピー時に初期化する項目はここで決める
async function createCaseInTarget(target: TestcaseTarget, caseNo: string, values: Record<string, string>): Promise<void> {
  const fixed: Record<string, string> = {
    "ケース番号": caseNo,
    "システム": target.system,
    "月次": String(target.month),
    "CMDB番号": target.cmdbNo,
    // 今回の実施分として登録するので、結果系は空にする
    "テスト結果": "", "再テスト結果": "", "再実施日": "", "再実施者": "", "状態": "",
    "バージョン": "1",
    "作成日": new Date().toISOString().slice(0, 10),
    "作成者": "", "更新者": "", "更新日": "",
  };
  const props: Record<string, any> = {};
  for (const f of TESTCASE_NOTION_FIELDS) {
    const v = fixed[f.name] ?? String(values[f.name] ?? "").trim();
    props[f.name] = buildTcPropertyValue(f, v, false);
  }
  await notion!.pages.create({
    parent: { type: "data_source_id", data_source_id: target.dataSourceId } as any,
    properties: props,
  } as any);
}

// コピー・新規作成ダイアログの案件候補 (末端案件のみ)
app.get("/api/testcase/case-candidates", async (_req, res) => {
  const progressDbId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!notion || !progressDbId) return res.status(503).json({ error: "Notion 未設定" });
  try {
    const items = await queryAllProgressItems(progressDbId);
    const candidates = items
      .filter((it) => it.childProjectIds.length === 0)
      .map((it) => ({
        id: it.id,
        projectName: it.projectName,
        month: it.month,
        system: (it.system ?? "").split(",")[0].trim(),
        cmdbNo: extractCmdbNo(it.projectName),
      }))
      .sort((a, b) =>
        (toMonthKeyServer(b.month) || "").localeCompare(toMonthKeyServer(a.month) || "")
        || a.projectName.localeCompare(b.projectName));
    return res.json({ candidates });
  } catch (error) {
    console.error("Testcase case-candidates error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "取得に失敗しました" });
  }
});

// ライブラリのケースを案件の TestCase へコピーする。
// 1回の呼び出しは最大 30 件 (Vercel の実行時間内に収めるため、画面側で分けて送る)。
// 同じ CMDB番号 に同じ関連NO が既にあればスキップするので、途中で止まっても再実行できる。
const LIBRARY_COPY_BATCH_MAX = 30;
app.post("/api/testcase/copy-from-library", async (req, res) => {
  const caseId = String(req.body?.caseId ?? "").trim();
  const rows = req.body?.rows;
  if (!caseId) return res.status(400).json({ error: "案件を選択してください" });
  if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: "コピーするケースがありません" });
  if (rows.length > LIBRARY_COPY_BATCH_MAX) {
    return res.status(400).json({ error: `1回にコピーできるのは ${LIBRARY_COPY_BATCH_MAX} 件までです` });
  }
  try {
    const target = await resolveTestcaseTarget(caseId);
    const state = await loadCmdbCaseState(target);
    let created = 0, skipped = 0;
    for (const row of rows as Record<string, string>[]) {
      const libNo = String(row["ケース番号"] ?? "").trim();
      if (libNo && state.copiedLibNos.has(libNo)) { skipped++; continue; }
      state.maxSeq++;
      // 関連NO にライブラリのケース番号を入れる (コピー元の追跡と重複判定に使う)
      await createCaseInTarget(target, `${target.cmdbNo}-${state.maxSeq}`, { ...row, "関連NO": libNo });
      if (libNo) state.copiedLibNos.add(libNo);
      created++;
    }
    return res.json({ created, skipped, dbTitle: target.dbTitle, cmdbNo: target.cmdbNo, year: target.year });
  } catch (error) {
    console.error("Copy from library error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "コピーに失敗しました" });
  }
});

// TestCase 画面からケースを1件新規作成する (ライブラリに無いケース)
app.post("/api/testcase/create", async (req, res) => {
  const caseId = String(req.body?.caseId ?? "").trim();
  const fields = (req.body?.fields ?? {}) as Record<string, unknown>;
  if (!caseId) return res.status(400).json({ error: "案件を選択してください" });
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    // 編集できる項目だけ受け付ける (ケース番号・システム・月次は案件から決める)
    if (TESTCASE_EDITABLE_FIELDS.has(k) && !["CMDB番号", "テスト結果", "再テスト結果", "再実施日", "再実施者"].includes(k)) {
      values[k] = String(v ?? "");
    }
  }
  if (!values["テスト内容"]?.trim()) return res.status(400).json({ error: "テスト内容を入力してください" });
  if (!values["予期結果"]?.trim()) return res.status(400).json({ error: "予期結果を入力してください" });
  // カテゴリはテンプレートの一覧の値だけ受け付ける (空欄は可)
  const category = (values["カテゴリ"] ?? "").trim();
  if (category && !TC_IMPORT_LISTS["カテゴリ"].includes(category)) {
    return res.status(400).json({ error: `カテゴリは一覧から選択してください: ${category}` });
  }
  try {
    const target = await resolveTestcaseTarget(caseId);
    const state = await loadCmdbCaseState(target);
    const caseNo = `${target.cmdbNo}-${state.maxSeq + 1}`;
    await createCaseInTarget(target, caseNo, values);
    return res.json({ ok: true, caseNo, dbTitle: target.dbTitle, year: target.year, system: target.system });
  } catch (error) {
    console.error("Testcase create error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "作成に失敗しました" });
  }
});

// ── TestCase インポート (テンプレート Excel → {システム}{年度} テーブル) ──
// 列は Notion の全項目 (= TestCase 画面の Excel 出力と同じ形式。出力→記入→インポートで戻せる)。
// 同じ ケース番号 + CMDB番号 の既存行があれば上書き (記入のある項目だけ)。
// 既存に無いケース番号・空欄は「CMDB番号-連番」で自動採番して追加する。

// 並びは ai-dev-platform の TestCaseインポートテンプレート.xlsx と同じ (変えるときは両方直す)。
// 読み込みは見出し名で列を探すため、並びが違う旧テンプレートのファイルも取り込める。
// TESTCASE_NOTION_FIELDS に項目を足したらここにも足す。
const TC_IMPORT_COLUMNS: string[] = [
  "ケース番号", "システム", "月次", "CMDB番号", "要件名", "機能名", "大分類", "中分類", "小分類",
  "カテゴリ", "テスト内容", "前提条件", "ステップ", "予期結果", "テスト結果", "備考", "ポイント", "優先級",
  "正常/異常", "作成者", "作成日", "バージョン", "関連NO", "更新者", "更新日", "再テスト結果",
  "再実施者", "再実施日", "状態", "源",
];
// キー (上書きで触らない) と、システム管理の項目 (Excel の値は無視する)
const TC_IMPORT_KEY_FIELDS = new Set(["ケース番号", "システム", "CMDB番号"]);
const TC_IMPORT_SYSTEM_FIELDS = new Set(["作成日", "更新日", "バージョン"]);
const TC_IMPORT_REQUIRED = new Set(["システム", "月次", "CMDB番号", "テスト内容", "予期結果"]);
// カテゴリは TestCase Library「wreport_base」(海外調書利用者) の値に揃える
const TC_IMPORT_LISTS: Record<string, string[]> = {
  "月次": Array.from({ length: 12 }, (_, i) => String(i + 1)),
  "優先級": ["高", "中", "低"],
  "カテゴリ": [
    "初期状態確認", "画面項目確認", "画面遷移確認",
    "機能確認（正常系）", "機能確認（異常系）",
    "単項目チェック（正常系）", "単項目チェック（異常系）",
    "組合せ項目チェック（正常系）", "組合せ項目チェック（異常系）",
    "権限・セキュリティ認証", "Cookie・記憶機能", "API確認", "ブラウザテスト",
  ],
  "テスト結果": ["OK", "テスト不可", "NG"],
  "再テスト結果": ["再確認OK", "再確認NG"],
};
const TC_IMPORT_HINT =
  "同じケース番号・CMDB番号の既存ケースがあれば上書きします（記入のある項目だけ更新し、バージョンを +1）。" +
  "既存に無いケース番号・空欄の行は「CMDB番号-連番」で自動採番して追加します。";

// インポート可能なシステム (TestCase 画面の候補と同じ除外 + 別テンプレートの UnivContents)
async function loadImportSystems(): Promise<string[]> {
  const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
  if (!databaseId) return [];
  const EXCLUDE = new Set(["全体システム", "脆弱性診断", UNIV_CONTENTS_SYSTEM]);
  const set = new Set<string>();
  for (const it of await queryAllProgressItems(databaseId)) {
    const s = (it.system || "").trim();
    if (s && !s.includes("改善") && !EXCLUDE.has(s)) set.add(s);
  }
  return Array.from(set).sort();
}

type TcImportRow = { rowNo: number; values: Record<string, string> };

// 1行ずつの入力チェック。エラーは「N行目: …」の文字列で返す
function validateImportRows(rows: TcImportRow[], systems: string[]): string[] {
  const errors: string[] = [];
  const lists: Record<string, string[]> = { ...TC_IMPORT_LISTS, "システム": systems };
  const seen = new Map<string, number>();
  for (const { rowNo, values } of rows) {
    for (const f of TC_IMPORT_REQUIRED) {
      if (!values[f]) errors.push(`${rowNo}行目: ${f} は必須です`);
    }
    for (const [f, list] of Object.entries(lists)) {
      if (values[f] && !list.includes(values[f])) errors.push(`${rowNo}行目: ${f}「${values[f]}」は選択肢にありません`);
    }
    for (const f of TESTCASE_NOTION_FIELDS) {
      if (f.kind === "date" && !TC_IMPORT_SYSTEM_FIELDS.has(f.name) && values[f.name] && !toIsoDate(values[f.name])) {
        errors.push(`${rowNo}行目: ${f.name}「${values[f.name]}」は日付として読めません`);
      }
    }
    const caseNo = values["ケース番号"];
    if (caseNo) {
      const key = `${values["システム"]}|${caseNo}`;
      if (seen.has(key)) errors.push(`${rowNo}行目: ケース番号 ${caseNo} がファイル内で重複しています (${seen.get(key)}行目)`);
      else seen.set(key, rowNo);
    }
  }
  return errors;
}

// システムごとの既存ケース (ケース番号 → page)。表が無ければ空
async function loadImportIndexes(systems: string[], year: number, create: boolean) {
  const parentPageId = process.env.NOTION_TESTCASE_PARENT_PAGE_ID;
  if (!notion || !parentPageId) throw new Error("Notion 未設定 (NOTION_TESTCASE_PARENT_PAGE_ID)");
  const out = new Map<string, { dataSourceId: string | null; index: Map<string, any> }>();
  for (const system of systems) {
    const dbTitle = `${system}${year}`;
    let dataSourceId: string | null = null;
    if (create) {
      dataSourceId = (await ensureTestcaseDatabase(parentPageId, dbTitle, TESTCASE_NOTION_FIELDS)).dataSourceId;
    } else {
      const dbId = await findTestcaseDatabaseId(parentPageId, dbTitle);
      if (dbId) {
        const db: any = await notion.databases.retrieve({ database_id: dbId });
        dataSourceId = db?.data_sources?.[0]?.id ?? null;
      }
    }
    out.set(system, { dataSourceId, index: dataSourceId ? await loadTestcaseIndex(dataSourceId) : new Map() });
  }
  return out;
}

const CMDB_FIELD = TESTCASE_NOTION_FIELDS.find((f) => f.name === "CMDB番号")!;

// 既存行との突き合わせ。duplicate = 上書き/新規追加の選択対象、エラーは CMDB番号違いの番号衝突
function findImportDuplicates(
  rows: TcImportRow[],
  indexes: Map<string, { index: Map<string, any> }>,
): { duplicates: Map<number, any>; errors: string[] } {
  const duplicates = new Map<number, any>();
  const errors: string[] = [];
  for (const { rowNo, values } of rows) {
    const caseNo = values["ケース番号"];
    if (!caseNo) continue;
    const page = indexes.get(values["システム"])?.index.get(caseNo);
    if (!page) continue;
    const cmdb = readTcPlain(page, CMDB_FIELD).trim();
    if (cmdb === values["CMDB番号"]) duplicates.set(rowNo, page);
    else errors.push(`${rowNo}行目: ケース番号 ${caseNo} は CMDB番号「${cmdb || "未設定"}」の既存ケースで使われています`);
  }
  return { duplicates, errors };
}

function readImportWorkbookRows(ws: ExcelJS.Worksheet): TcImportRow[] {
  const colOf = new Map<string, number>();
  ws.getRow(1).eachCell((cell, col) => {
    const name = cell.text.replace(/\*$/, "").trim();
    if (name) colOf.set(name, col);
  });
  const missing = TC_IMPORT_COLUMNS.filter((c) => !colOf.has(c));
  if (missing.length) throw new Error(`テンプレートの列が見つかりません: ${missing.join("、")}`);
  const rows: TcImportRow[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const values: Record<string, string> = {};
    for (const c of TC_IMPORT_COLUMNS) {
      const cell = row.getCell(colOf.get(c)!);
      // Excel で日付入力されたセルは Date になる (text だと "Thu Nov 19 ..." になるため ISO に直す)
      values[c] = cell.value instanceof Date ? cell.value.toISOString().slice(0, 10) : cell.text.trim();
    }
    if (Object.values(values).some(Boolean)) rows.push({ rowNo: r, values });
  }
  return rows;
}

// インポート形式のブック (テンプレート = rows 空、TestCase 画面の Excel 出力 = 絞り込み結果の行)
async function buildImportWorkbook(rows: Record<string, string>[]): Promise<Buffer> {
    const systems = await loadImportSystems();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("テストケース");
    const listWs = wb.addWorksheet("リスト", { state: "veryHidden" });
    const help = wb.addWorksheet("記入方法");

    ws.columns = TC_IMPORT_COLUMNS.map((c) => ({
      header: TC_IMPORT_REQUIRED.has(c) ? `${c}*` : c,
      key: c,
      width: ["テスト内容", "前提条件", "ステップ", "予期結果", "備考"].includes(c) ? 40 : 16,
    }));
    for (const r of rows) ws.addRow(TC_IMPORT_COLUMNS.map((c) => String(r[c] ?? "")));
    const lastRow = Math.max(1000, rows.length + 500);
    const head = ws.getRow(1);
    head.font = { bold: true };
    head.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDDEBF7" } };
    });
    ws.views = [{ state: "frozen", ySplit: 1 }];

    // 選択肢は非表示シートに置いて範囲参照する (インライン指定は 255 文字制限があるため)
    const lists: Record<string, string[]> = { "システム": systems, ...TC_IMPORT_LISTS };
    Object.entries(lists).forEach(([name, list], i) => {
      const col = i + 1;
      listWs.getCell(1, col).value = name;
      list.forEach((v, j) => { listWs.getCell(j + 2, col).value = v; });
      const letter = listWs.getColumn(col).letter;
      const target = ws.getColumn(TC_IMPORT_COLUMNS.indexOf(name as any) + 1).letter;
      (ws as any).dataValidations.add(`${target}2:${target}${lastRow}`, {
        type: "list",
        allowBlank: true,
        formulae: [`リスト!$${letter}$2:$${letter}$${Math.max(list.length, 1) + 1}`],
        showErrorMessage: true,
        errorTitle: name,
        error: `${name} は一覧から選択してください`,
      });
    });

    help.getColumn(1).width = 110;
    [
      "TestCase インポート 記入方法",
      "",
      TC_IMPORT_HINT,
      "・上書きでは、空欄の項目は既存の値を保持します。テスト結果の空欄は「未実施」として扱います。",
      "・作成日・更新日・バージョンはシステムで管理します（記入しても反映されません）。",
      "・* の項目は必須です。システム・月次・優先級・カテゴリ・テスト結果・再テスト結果は一覧から選択してください。",
      "・年度はインポート画面で選択した年度の表（{システム}{年度}）に登録します。",
      "・1行でもエラーがある場合は、ファイル全体を登録しません。",
    ].forEach((t, i) => {
      const c = help.getCell(i + 1, 1);
      c.value = t;
      if (i === 0) c.font = { bold: true, size: 14 };
    });

    return Buffer.from(await wb.xlsx.writeBuffer());
}

app.get("/api/testcase/import-template", async (_req, res) => {
  try {
    const buffer = await buildImportWorkbook([]);
    res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.set(
      "Content-Disposition",
      `attachment; filename="testcase_import.xlsx"; filename*=UTF-8''${encodeURIComponent("TestCaseインポートテンプレート.xlsx")}`,
    );
    return res.send(buffer);
  } catch (error) {
    console.error("Testcase import template error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "テンプレートの作成に失敗しました" });
  }
});

// アップロードされた Excel を読み、入力チェックと重複判定だけ行う (登録はしない)
app.post("/api/testcase/import-check", upload.single("file"), async (req, res) => {
  const year = Number(String(req.body?.year ?? "").trim());
  if (!req.file) return res.status(400).json({ error: "ファイルを選択してください" });
  if (!Number.isFinite(year) || year <= 0) return res.status(400).json({ error: "year は必須です" });
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer as any);
    const ws = wb.getWorksheet("テストケース") ?? wb.worksheets[0];
    if (!ws) return res.status(400).json({ error: "シートがありません" });
    const rows = readImportWorkbookRows(ws);
    if (rows.length === 0) return res.status(400).json({ error: "登録するデータがありません" });

    const errors = validateImportRows(rows, await loadImportSystems());
    if (errors.length) return res.json({ rows, duplicates: [], errors });

    const indexes = await loadImportIndexes([...new Set(rows.map((r) => r.values["システム"]))], year, false);
    const dup = findImportDuplicates(rows, indexes);
    const duplicates = rows
      .filter((r) => dup.duplicates.has(r.rowNo))
      .map((r) => ({
        rowNo: r.rowNo,
        caseNo: r.values["ケース番号"],
        cmdbNo: r.values["CMDB番号"],
        system: r.values["システム"],
        existingContent: readTcPlain(dup.duplicates.get(r.rowNo), TESTCASE_NOTION_FIELDS.find((f) => f.name === "テスト内容")!),
      }));
    return res.json({ rows, duplicates, errors: dup.errors });
  } catch (error) {
    console.error("Testcase import check error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "読み込みに失敗しました" });
  }
});

// 登録。rows は import-check の結果。既存ケースと一致する行は上書き、それ以外は新規採番で追加
app.post("/api/testcase/import", async (req, res) => {
  const year = Number(String(req.body?.year ?? "").trim());
  const rawRows = req.body?.rows;
  if (!Number.isFinite(year) || year <= 0) return res.status(400).json({ error: "year は必須です" });
  if (!Array.isArray(rawRows) || rawRows.length === 0) return res.status(400).json({ error: "rows は必須です" });
  const rows: TcImportRow[] = rawRows.map((r: any) => {
    const values: Record<string, string> = {};
    for (const c of TC_IMPORT_COLUMNS) values[c] = String(r?.values?.[c] ?? "").trim();
    return { rowNo: Number(r?.rowNo), values };
  });
  try {
    const errors = validateImportRows(rows, await loadImportSystems());
    if (errors.length) return res.status(400).json({ error: errors.join("\n") });
    const indexes = await loadImportIndexes([...new Set(rows.map((r) => r.values["システム"]))], year, true);
    const dup = findImportDuplicates(rows, indexes);
    if (dup.errors.length) return res.status(400).json({ error: dup.errors.join("\n") });

    // 採番用: システム|CMDB番号 → 既存ケースで使用済みの最大連番
    const maxSeq = new Map<string, number>();
    const bump = (system: string, caseNo: string) => {
      const m = caseNo.match(/^(.+)-(\d+)$/);
      if (!m) return;
      const key = `${system}|${m[1]}`;
      maxSeq.set(key, Math.max(maxSeq.get(key) ?? 0, Number(m[2])));
    };
    for (const [system, { index }] of indexes) for (const caseNo of index.keys()) bump(system, caseNo);
    const versionField = TESTCASE_NOTION_FIELDS.find((f) => f.name === TC_VERSION_FIELD)!;

    const today = new Date().toISOString().slice(0, 10);
    let created = 0;
    let updated = 0;
    for (const { rowNo, values } of rows) {
      const system = values["システム"];
      const target = indexes.get(system)!;
      const existing = dup.duplicates.get(rowNo);
      if (existing) {
        // 上書き: 空欄は既存値を保持。キー (ケース番号/システム/CMDB番号) とシステム管理項目は触らない
        const props: Record<string, any> = {};
        for (const f of TESTCASE_NOTION_FIELDS) {
          if (TC_IMPORT_KEY_FIELDS.has(f.name) || TC_IMPORT_SYSTEM_FIELDS.has(f.name)) continue;
          const v = values[f.name];
          if (v) props[f.name] = buildTcPropertyValue(f, v, false);
        }
        props["更新日"] = buildTcPropertyValue(TESTCASE_NOTION_FIELDS.find((f) => f.name === "更新日")!, today, false);
        const version = Number(readTcPlain(existing, versionField)) || 1;
        props[TC_VERSION_FIELD] = buildTcPropertyValue(versionField, String(version + 1), false);
        await withNotionRetry("pages.update", () => notion!.pages.update({ page_id: existing.id, properties: props } as any));
        updated++;
        continue;
      }
      // 既存に無いケース番号は記入値を使わず採番する
      const key = `${system}|${values["CMDB番号"]}`;
      const next = (maxSeq.get(key) ?? 0) + 1;
      maxSeq.set(key, next);
      const caseNo = `${values["CMDB番号"]}-${next}`;
      const fixed: Record<string, string> = { "ケース番号": caseNo, "バージョン": "1", "作成日": today, "更新日": "" };
      const props: Record<string, any> = {};
      for (const f of TESTCASE_NOTION_FIELDS) {
        props[f.name] = buildTcPropertyValue(f, fixed[f.name] ?? values[f.name] ?? "", false);
      }
      await withNotionRetry("pages.create", () => notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: target.dataSourceId! } as any,
        properties: props,
      } as any));
      created++;
    }
    return res.json({ ok: true, created, updated });
  } catch (error) {
    console.error("Testcase import error:", error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "登録に失敗しました" });
  }
});

// ── ノート (ニーズ管理 DB: 分野=追加説明/指摘/QA) ──
// entityType: case (関連案件), bug/testcase (将来対応)

type EntityNote = {
  id: string;
  title: string;
  category: "追加説明" | "指摘" | "QA";
  status: string;
  priority: string;
  assignee: string;
  requester: string;
  entityId: string;
  createdTime: string;
  screenshots?: string[];
};

const NOTE_CATEGORIES = ["追加説明", "指摘", "QA"] as const;

async function resolveNeedsDataSource(): Promise<string> {
  const databaseId = process.env.NOTION_NEEDS_DATABASE_ID;
  if (!notion || !databaseId) throw new Error("Notion API credentials not configured");
  const database: any = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const dataSourceId = database?.data_sources?.[0]?.id as string | undefined;
  if (!dataSourceId) throw new Error("No data source found in NOTION_NEEDS_DATABASE_ID");
  return dataSourceId;
}

function parseEntityNote(page: any): EntityNote {
  const p = page?.properties ?? {};
  const categories = (p["分野"]?.multi_select ?? []).map((o: any) => o.name);
  const category = NOTE_CATEGORIES.find((c) => categories.includes(c)) ?? "追加説明";
  return {
    id: page.id,
    title: propertyToPlainText(p["ニーズ"]),
    category,
    status: p["状態"]?.status?.name ?? "",
    priority: p["優先度"]?.select?.name ?? "",
    assignee: peopleToEmails(p["割当"]),
    requester: peopleToEmails(p["請求者"]),
    entityId: extractRelationIds(p["関連案件"])[0] ?? "",
    createdTime: p["提出日"]?.created_time ?? page.created_time ?? "",
  };
}

async function queryNotesByEntityIds(entityIds?: string[]): Promise<EntityNote[]> {
  const dataSourceId = await resolveNeedsDataSource();
  const allNotes: EntityNote[] = [];
  let hasMore = true;
  let cursor: string | undefined = undefined;

  while (hasMore) {
    const response: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: cursor,
        page_size: 100,
        filter: {
          or: NOTE_CATEGORIES.map((cat) => ({
            property: "分野",
            multi_select: { contains: cat },
          })),
        },
      }),
    );
    for (const page of response?.results ?? []) {
      const note = parseEntityNote(page);
      if (!entityIds || entityIds.includes(note.entityId)) {
        allNotes.push(note);
      }
    }
    hasMore = !!response?.has_more;
    cursor = response?.next_cursor ?? undefined;
  }
  return allNotes;
}

function splitBase64ToRichText(dataUri: string): { type: "text"; text: { content: string } }[] {
  const chunks: { type: "text"; text: { content: string } }[] = [];
  for (let i = 0; i < dataUri.length; i += 2000) {
    chunks.push({ type: "text", text: { content: dataUri.slice(i, i + 2000) } });
  }
  return chunks;
}

function buildScreenshotBlocks(screenshots: string[]): any[] {
  const RICH_TEXT_LIMIT = 100;
  const blocks: any[] = [];
  for (const dataUri of screenshots) {
    if (!dataUri.startsWith("data:image/")) continue;
    const allChunks = splitBase64ToRichText(dataUri);
    for (let i = 0; i < allChunks.length; i += RICH_TEXT_LIMIT) {
      blocks.push({
        object: "block",
        type: "code",
        code: {
          language: "plain text",
          caption: [{ type: "text", text: { content: i === 0 ? "screenshot" : "screenshot-cont" } }],
          rich_text: allChunks.slice(i, i + RICH_TEXT_LIMIT),
        },
      });
    }
  }
  return blocks;
}

async function appendScreenshots(pageId: string, screenshots: string[]): Promise<void> {
  if (!notion || screenshots.length === 0) return;
  const blocks = buildScreenshotBlocks(screenshots);
  for (const block of blocks) {
    await withNotionRetry("blocks.children.append", () =>
      notion!.blocks.children.append({ block_id: pageId, children: [block] } as any),
    );
  }
}

async function readScreenshotsFromPage(pageId: string): Promise<string[]> {
  if (!notion) return [];
  const screenshots: string[] = [];
  let cursor: string | undefined = undefined;
  let hasMore = true;
  while (hasMore) {
    const r: any = await withNotionRetry("blocks.children.list", () =>
      notion!.blocks.children.list({ block_id: pageId, start_cursor: cursor, page_size: 100 }),
    );
    for (const b of r.results ?? []) {
      if (b.type === "code") {
        const caption = (b.code?.caption ?? []).map((t: any) => t.plain_text ?? "").join("");
        const text = (b.code?.rich_text ?? []).map((t: any) => t.plain_text ?? "").join("");
        if (caption === "screenshot") {
          if (text.startsWith("data:image/")) screenshots.push(text);
        } else if (caption === "screenshot-cont" && screenshots.length > 0) {
          screenshots[screenshots.length - 1] += text;
        }
      }
    }
    hasMore = !!r.has_more;
    cursor = r.next_cursor ?? undefined;
  }
  return screenshots;
}

app.get("/api/notes", async (req, res) => {
  const entityId = (req.query.entityId ?? req.query.caseId) as string | undefined;
  if (!entityId) {
    return res.status(400).json({ error: "entityId is required" });
  }
  try {
    const notes = await queryNotesByEntityIds([entityId]);
    return res.json({ items: notes });
  } catch (error) {
    console.error("Notes list error:", error);
    return res.status(500).json({ error: "Failed to load notes" });
  }
});

app.get("/api/notes/counts", async (_req, res) => {
  try {
    const notes = await queryNotesByEntityIds();
    type NoteCount = { qa: number; note: number; issue: number };
    const counts: Record<string, NoteCount> = {};
    // 案件ツリーの親案件行で使う: totals = 中止以外の全件 (対応済を含む) / pending = 未処理 (対応済・中止以外)
    const totals: Record<string, NoteCount> = {};
    const pending: Record<string, NoteCount> = {};
    const CATEGORY_KEY: Record<string, keyof NoteCount> = { "QA": "qa", "指摘": "issue", "追加説明": "note" };
    for (const note of notes) {
      if (!note.entityId) continue;
      const key = CATEGORY_KEY[note.category];
      if (key && note.status !== "中止") {
        (totals[note.entityId] ??= { qa: 0, note: 0, issue: 0 })[key]++;
        if (note.status !== "対応済") (pending[note.entityId] ??= { qa: 0, note: 0, issue: 0 })[key]++;
      }
      if (!counts[note.entityId]) counts[note.entityId] = { qa: 0, note: 0, issue: 0 };
      if (note.category === "QA" && note.status !== "対応済" && note.status !== "中止") {
        counts[note.entityId].qa++;
      } else if (note.category === "指摘" && note.status !== "対応済" && note.status !== "中止") {
        counts[note.entityId].issue++;
      } else if (note.category === "追加説明") {
        counts[note.entityId].note++;
      }
    }
    return res.json({ counts, totals, pending });
  } catch (error) {
    console.error("Notes counts error:", error);
    return res.status(500).json({ error: "Failed to load notes counts" });
  }
});

app.get("/api/notes/by-assignee", async (_req, res) => {
  try {
    const notes = await queryNotesByEntityIds();
    const byAssignee: Record<string, EntityNote[]> = {};

    const pendingIssueQa = notes.filter(
      (n) => (n.category === "指摘" || n.category === "QA") && n.status !== "対応済" && n.status !== "中止",
    );
    for (const note of pendingIssueQa) {
      const emails = note.assignee.split(",").map((s) => s.trim()).filter(Boolean);
      for (const email of emails) {
        if (!byAssignee[email]) byAssignee[email] = [];
        byAssignee[email].push(note);
      }
    }

    const pendingExplanations = notes.filter(
      (n) => n.category === "追加説明" && n.status !== "対応済" && n.status !== "中止",
    );
    if (pendingExplanations.length > 0) {
      const databaseId = process.env.NOTION_PROGRESS_DATABASE_ID;
      const caseAssigneeMap = new Map<string, string>();
      if (databaseId) {
        const allItems = await queryAllProgressItems(databaseId);
        for (const item of allItems) {
          if (item.assignee) caseAssigneeMap.set(item.id, item.assignee);
        }
      }
      for (const note of pendingExplanations) {
        const recipients = new Set<string>();
        if (note.assignee) {
          for (const e of note.assignee.split(",").map((s) => s.trim()).filter(Boolean)) {
            recipients.add(e);
          }
        }
        const caseAssignee = caseAssigneeMap.get(note.entityId);
        if (caseAssignee) {
          for (const e of caseAssignee.split(",").map((s) => s.trim()).filter(Boolean)) {
            recipients.add(e);
          }
        }
        for (const email of recipients) {
          if (!byAssignee[email]) byAssignee[email] = [];
          byAssignee[email].push(note);
        }
      }
    }

    return res.json({ byAssignee });
  } catch (error) {
    console.error("Notes by-assignee error:", error);
    return res.status(500).json({ error: "Failed to load notes by assignee" });
  }
});

app.post("/api/notes", async (req, res) => {
  const { title, category, entityId, entityType, assignee, requester, priority, screenshots } = req.body ?? {};
  const resolvedEntityId = entityId ?? req.body?.caseId;
  if (!title || typeof title !== "string" || !title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  if (!category || !NOTE_CATEGORIES.includes(category)) {
    return res.status(400).json({ error: "category must be one of: 追加説明, 指摘, QA" });
  }
  if (!resolvedEntityId) {
    return res.status(400).json({ error: "entityId is required" });
  }
  const type = entityType ?? "case";
  if (type !== "case") {
    return res.status(400).json({ error: `entityType '${type}' is not yet supported` });
  }

  try {
    const dataSourceId = await resolveNeedsDataSource();

    const properties: Record<string, any> = {
      "ニーズ": { title: [{ type: "text", text: { content: title.trim() } }] },
      "分野": { multi_select: [{ name: category }] },
      "関連案件": { relation: [{ id: resolvedEntityId }] },
    };

    properties["状態"] = { status: { name: "新" } };

    if (priority && ["高", "中", "低"].includes(priority)) {
      properties["優先度"] = { select: { name: priority } };
    }

    if (assignee) {
      const people = await resolveEmailsToNotionPeople(assignee);
      if (people.length > 0) properties["割当"] = { people };
    }
    if (requester) {
      const people = await resolveEmailsToNotionPeople(requester);
      if (people.length > 0) properties["請求者"] = { people };
    }

    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: dataSourceId } as any,
        properties,
      } as any),
    );

    let screenshotError: string | undefined;
    if (Array.isArray(screenshots) && screenshots.length > 0) {
      try {
        await appendScreenshots(created.id, screenshots);
      } catch (e: any) {
        console.error("Screenshot append error (note created):", e?.message ?? e);
        screenshotError = "Note created but screenshots failed to attach";
      }
    }

    const result = parseEntityNote(created);
    result.screenshots = Array.isArray(screenshots) ? screenshots : undefined;
    return res.json({ ...result, ...(screenshotError ? { screenshotError } : {}) });
  } catch (error) {
    console.error("Note create error:", error);
    return res.status(500).json({ error: "Failed to create note" });
  }
});

app.get("/api/notes/:id/screenshots", async (req, res) => {
  try {
    const screenshots = await readScreenshotsFromPage(req.params.id);
    return res.json({ screenshots });
  } catch (error) {
    console.error("Note screenshots error:", error);
    return res.status(500).json({ error: "Failed to load screenshots" });
  }
});

app.post("/api/notes/:id/toggle", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { done } = req.body ?? {};
  if (typeof done !== "boolean") {
    return res.status(400).json({ error: "done (boolean) is required" });
  }
  try {
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({
        page_id: req.params.id,
        properties: {
          "状態": { status: { name: done ? "対応済" : "新" } },
        },
      }),
    );

    if (done) {
      try {
        const page: any = await withNotionRetry("pages.retrieve", () =>
          notion!.pages.retrieve({ page_id: req.params.id }),
        );
        const requesterEmail = peopleToEmails(page.properties?.["請求者"]);
        if (requesterEmail) {
          const people = await resolveEmailsToNotionPeople(requesterEmail);
          if (people.length > 0) {
            const categories = (page.properties?.["分野"]?.multi_select ?? []).map((o: any) => o.name);
            const category = NOTE_CATEGORIES.find((c: string) => categories.includes(c)) ?? "追加説明";
            const label = category === "指摘" ? "対応済み" : category === "QA" ? "解決済み" : "閲覧済み";
            const now = new Date().toLocaleDateString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" });
            const richText: any[] = [
              { type: "mention", mention: { type: "user", user: { id: people[0].id } } },
              { type: "text", text: { content: ` ${now} — ${label}にしました` } },
            ];
            await withNotionRetry("blocks.children.append", () =>
              notion!.blocks.children.append({
                block_id: req.params.id,
                children: [{ object: "block", type: "paragraph", paragraph: { rich_text: richText } }],
              } as any),
            );
          }
        }
      } catch (mentionErr) {
        console.warn("Auto-mention on toggle failed (non-fatal):", mentionErr);
      }
    }

    return res.json({ id: req.params.id, done });
  } catch (error) {
    console.error("Note toggle error:", error);
    return res.status(500).json({ error: "Failed to toggle note" });
  }
});

app.post("/api/notes/:id/update", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { title, assignee, requester, priority } = req.body ?? {};
  const properties: Record<string, any> = {};

  if (typeof title === "string" && title.trim()) {
    properties["ニーズ"] = { title: [{ type: "text", text: { content: title.trim() } }] };
  }
  if (typeof assignee === "string") {
    if (assignee === "") {
      properties["割当"] = { people: [] };
    } else {
      const people = await resolveEmailsToNotionPeople(assignee);
      if (people.length > 0) properties["割当"] = { people };
    }
  }
  if (typeof requester === "string") {
    if (requester === "") {
      properties["請求者"] = { people: [] };
    } else {
      const people = await resolveEmailsToNotionPeople(requester);
      if (people.length > 0) properties["請求者"] = { people };
    }
  }
  if (typeof priority === "string") {
    if (priority === "") {
      properties["優先度"] = { select: null };
    } else if (["高", "中", "低"].includes(priority)) {
      properties["優先度"] = { select: { name: priority } };
    }
  }

  if (Object.keys(properties).length === 0) {
    return res.status(400).json({ error: "No fields to update" });
  }

  try {
    const updated: any = await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: req.params.id, properties }),
    );
    const result = parseEntityNote(updated);
    return res.json(result);
  } catch (error) {
    console.error("Note update error:", error);
    return res.status(500).json({ error: "Failed to update note" });
  }
});

app.get("/api/notes/:id/replies", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  try {
    const blocks: any[] = [];
    let cursor: string | undefined = undefined;
    let hasMore = true;
    while (hasMore) {
      const r: any = await withNotionRetry("blocks.children.list", () =>
        notion!.blocks.children.list({
          block_id: req.params.id,
          start_cursor: cursor,
          page_size: 100,
        }),
      );
      for (const b of r.results ?? []) {
        if (b.type === "paragraph" || b.type === "callout" || b.type === "quote") {
          const richText = b[b.type]?.rich_text ?? [];
          const text = richText.map((t: any) => t.plain_text ?? "").join("");
          if (text.trim()) {
            blocks.push({
              id: b.id,
              text,
              createdTime: b.created_time ?? "",
              type: b.type,
            });
          }
        } else if (b.type === "code") {
          const caption = (b.code?.caption ?? []).map((t: any) => t.plain_text ?? "").join("");
          if (caption === "screenshot") {
            const dataUri = (b.code?.rich_text ?? []).map((t: any) => t.plain_text ?? "").join("");
            if (dataUri.startsWith("data:image/")) {
              blocks.push({
                id: b.id,
                text: "",
                screenshot: dataUri,
                createdTime: b.created_time ?? "",
                type: "screenshot",
              });
            }
          }
        }
      }
      hasMore = !!r.has_more;
      cursor = r.next_cursor ?? undefined;
    }
    return res.json({ replies: blocks });
  } catch (error) {
    console.error("Note replies error:", error);
    return res.status(500).json({ error: "Failed to load replies" });
  }
});

app.post("/api/notes/:id/reply", async (req, res) => {
  if (!notion) {
    return res.status(503).json({ error: "Notion API credentials not configured" });
  }
  const { text, author, screenshots, mention } = req.body ?? {};
  if ((!text || typeof text !== "string" || !text.trim()) && !(Array.isArray(screenshots) && screenshots.length > 0)) {
    return res.status(400).json({ error: "text or screenshots required" });
  }
  const authorLabel = author ? `[${author}] ` : "";
  const now = new Date().toLocaleDateString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" });
  const bodyText = text?.trim() || "(画像)";

  const richText: any[] = [];
  if (mention) {
    const people = await resolveEmailsToNotionPeople(mention);
    if (people.length > 0) {
      richText.push({ type: "mention", mention: { type: "user", user: { id: people[0].id } } });
      richText.push({ type: "text", text: { content: " " } });
    }
  }
  richText.push({ type: "text", text: { content: `${authorLabel}${now} — ${bodyText}` } });

  try {
    await withNotionRetry("blocks.children.append", () =>
      notion!.blocks.children.append({
        block_id: req.params.id,
        children: [{
          object: "block",
          type: "paragraph",
          paragraph: { rich_text: richText },
        }],
      } as any),
    );
    if (Array.isArray(screenshots) && screenshots.length > 0) {
      await appendScreenshots(req.params.id, screenshots);
    }
    return res.json({ ok: true, content: `${authorLabel}${now} — ${bodyText}` });
  } catch (error) {
    console.error("Note reply error:", error);
    return res.status(500).json({ error: "Failed to add reply" });
  }
});

// ── レポート共有・批注（NOTION_REPORT_DATABASE_ID / NOTION_REPORT_COMMENT_DATABASE_ID） ──
// レポート本文は Notion が原稿。毎回最新を読み、キャッシュしない（保存即反映のため）。
// 批注は匿名。返信は批注ページの本文（paragraph ブロック）に保存する。

function reportEnv(res: express.Response): { reportDb: string; commentDb: string } | null {
  const reportDb = process.env.NOTION_REPORT_DATABASE_ID;
  const commentDb = process.env.NOTION_REPORT_COMMENT_DATABASE_ID;
  if (!notion || !reportDb || !commentDb) {
    res.status(503).json({
      error: "Notion API credentials not configured",
      detail: "Please set NOTION_API_KEY, NOTION_REPORT_DATABASE_ID and NOTION_REPORT_COMMENT_DATABASE_ID",
    });
    return null;
  }
  return { reportDb, commentDb };
}

// 編集キー：レポートごとのランダムな文字列（Notion「編集キー」列）。一覧から開いた時だけ URL に付く。
// 共有リンク（キー無し）で開いた人は閲覧・注記のみで、本文の保存・ステータス変更・画像アップロードはできない
const newReportEditKey = () => randomBytes(16).toString("hex");

function hasReportEditKey(page: any, req: express.Request): boolean {
  const stored = Buffer.from(propertyToPlainText(page?.properties?.["編集キー"]).trim());
  const given = Buffer.from(String(req.get("x-report-key") ?? ""));
  return stored.length > 0 && stored.length === given.length && timingSafeEqual(stored, given);
}

const reportDataSourceIdCache = new Map<string, string>();
async function resolveReportDataSourceId(databaseId: string): Promise<string> {
  const cached = reportDataSourceIdCache.get(databaseId);
  if (cached) return cached;
  const database: any = await withNotionRetry("databases.retrieve", () =>
    notion!.databases.retrieve({ database_id: databaseId }),
  );
  const id = database?.data_sources?.[0]?.id as string | undefined;
  if (!id) throw new Error(`No data source found in database ${databaseId}`);
  reportDataSourceIdCache.set(databaseId, id);
  return id;
}

const normalizeNotionId = (id: unknown) => String(id ?? "").replace(/-/g, "").toLowerCase();
const NOTION_ID_PATTERN = /^[0-9a-f]{32}$/;

// 指定ページが指定 DB の行かを確認する。URL の ID を書き換えて、
// integration が見られる他の Notion ページ（BUG・案件等）を読み書きさせないため。
async function retrievePageInDatabase(pageId: string, databaseId: string): Promise<any | null> {
  if (!NOTION_ID_PATTERN.test(normalizeNotionId(pageId))) return null;
  const dataSourceId = await resolveReportDataSourceId(databaseId);
  let page: any;
  try {
    page = await withNotionRetry("pages.retrieve", () => notion!.pages.retrieve({ page_id: pageId }));
  } catch (error: any) {
    if (error?.code === "object_not_found" || error?.code === "validation_error") return null;
    throw error;
  }
  const parent = page?.parent ?? {};
  const inDb =
    normalizeNotionId(parent.data_source_id) === normalizeNotionId(dataSourceId) ||
    normalizeNotionId(parent.database_id) === normalizeNotionId(databaseId);
  if (!inDb || page.archived || page.in_trash) return null;
  return page;
}

async function queryAllPagesInDataSource(dataSourceId: string, filter?: any): Promise<any[]> {
  const pages: any[] = [];
  let cursor: string | undefined = undefined;
  do {
    const c = cursor;
    const r: any = await withNotionRetry("dataSources.query", () =>
      (notion as any).dataSources.query({
        data_source_id: dataSourceId,
        start_cursor: c,
        page_size: 100,
        ...(filter ? { filter } : {}),
      }),
    );
    pages.push(...(r.results ?? []));
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return pages;
}

// Notion の text オブジェクトは 1 個 2000 文字まで
function toRichTextChunks(text: string): any[] {
  const chunks: any[] = [];
  for (let i = 0; i < text.length; i += 2000) {
    chunks.push({ type: "text", text: { content: text.slice(i, i + 2000) } });
  }
  return chunks;
}

function parseReportComment(page: any) {
  const props = page.properties ?? {};
  return {
    id: page.id as string,
    content: propertyToPlainText(props["内容"]),
    blockId: propertyToPlainText(props["ブロックID"]),
    snapshot: propertyToPlainText(props["原文"]),
    blockType: propertyToPlainText(props["ブロック種別"]),
    resolved: !!props["解決済み"]?.checkbox,
    createdTime: (props["作成日時"]?.created_time ?? page.created_time ?? "") as string,
  };
}

function parseReportReply(block: any) {
  return {
    id: block.id as string,
    text: (block.paragraph?.rich_text ?? []).map((t: any) => t.plain_text ?? "").join(""),
    createdTime: (block.created_time ?? "") as string,
  };
}

// 返信ブロックが批注 DB のページ直下の paragraph であることを確認する
async function retrieveReplyBlock(blockId: string, commentDb: string): Promise<any | null> {
  if (!NOTION_ID_PATTERN.test(normalizeNotionId(blockId))) return null;
  let block: any;
  try {
    block = await withNotionRetry("blocks.retrieve", () => notion!.blocks.retrieve({ block_id: blockId }));
  } catch (error: any) {
    if (error?.code === "object_not_found" || error?.code === "validation_error") return null;
    throw error;
  }
  if (block?.type !== "paragraph" || block.parent?.type !== "page_id") return null;
  const page = await retrievePageInDatabase(block.parent.page_id, commentDb);
  return page ? block : null;
}

const textOf = (v: unknown) => (typeof v === "string" ? v.trim() : "");

app.get("/api/reports", async (_req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const [reportDs, commentDs] = await Promise.all([
      resolveReportDataSourceId(env.reportDb),
      resolveReportDataSourceId(env.commentDb),
    ]);
    const [reports, unresolved] = await Promise.all([
      queryAllPagesInDataSource(reportDs),
      queryAllPagesInDataSource(commentDs, { property: "解決済み", checkbox: { equals: false } }),
    ]);
    // 編集キーが無い（機能追加前に作った）レポートには、ここで発行して保存する
    for (const p of reports) {
      if (propertyToPlainText(p.properties?.["編集キー"]).trim()) continue;
      const key = newReportEditKey();
      await withNotionRetry("pages.update", () =>
        notion!.pages.update({ page_id: p.id, properties: { "編集キー": { rich_text: toRichTextChunks(key) } } } as any),
      );
      p.properties = { ...p.properties, "編集キー": { type: "rich_text", rich_text: [{ plain_text: key }] } };
    }
    const unresolvedCount = new Map<string, number>();
    for (const c of unresolved) {
      for (const rel of c.properties?.["レポート"]?.relation ?? []) {
        const key = normalizeNotionId(rel.id);
        unresolvedCount.set(key, (unresolvedCount.get(key) ?? 0) + 1);
      }
    }
    const items = reports
      .map((p: any) => ({
        id: p.id as string,
        title: propertyToPlainText(p.properties?.["タイトル"]),
        status: propertyToPlainText(p.properties?.["ステータス"]),
        author: propertyToPlainText(p.properties?.["作成者"]).trim(),
        updatedTime: (p.properties?.["更新日時"]?.last_edited_time ?? p.last_edited_time ?? "") as string,
        unresolvedCount: unresolvedCount.get(normalizeNotionId(p.id)) ?? 0,
        editKey: propertyToPlainText(p.properties?.["編集キー"]).trim(),
      }))
      .sort((a, b) => b.updatedTime.localeCompare(a.updatedTime));
    return res.json({ items });
  } catch (error) {
    console.error("Report list error:", error);
    return res.status(500).json({ error: "Failed to load reports" });
  }
});

app.get("/api/reports/:id", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    const blocks: ReportRenderOptions["blocks"] = [];
    const html = await renderBlocksToHtml(page.id, 0, { blocks });
    return res.json({
      id: page.id,
      title: propertyToPlainText(page.properties?.["タイトル"]),
      status: propertyToPlainText(page.properties?.["ステータス"]),
      updatedTime: page.last_edited_time ?? "",
      html,
      blocks,
    });
  } catch (error) {
    console.error("Report detail error:", error);
    return res.status(500).json({ error: "Failed to load report" });
  }
});

app.get("/api/reports/:id/comments", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    const commentDs = await resolveReportDataSourceId(env.commentDb);
    const comments = await queryAllPagesInDataSource(commentDs, {
      property: "レポート",
      relation: { contains: page.id },
    });
    return res.json({ comments: comments.map(parseReportComment) });
  } catch (error) {
    console.error("Report comments error:", error);
    return res.status(500).json({ error: "Failed to load comments" });
  }
});

app.post("/api/reports/:id/comments", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const { blockId, content, snapshot, blockType } = req.body ?? {};
  const text = textOf(content);
  if (!text) return res.status(400).json({ error: "content is required" });
  if (typeof blockId !== "string" || !NOTION_ID_PATTERN.test(normalizeNotionId(blockId))) {
    return res.status(400).json({ error: "valid blockId is required" });
  }
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    const commentDs = await resolveReportDataSourceId(env.commentDb);
    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: commentDs } as any,
        properties: {
          "内容": { title: toRichTextChunks(text) },
          "レポート": { relation: [{ id: page.id }] },
          "ブロックID": { rich_text: toRichTextChunks(blockId) },
          "原文": { rich_text: toRichTextChunks(String(snapshot ?? "").slice(0, 2000)) },
          "ブロック種別": { rich_text: toRichTextChunks(String(blockType ?? "")) },
          "解決済み": { checkbox: false },
        },
      } as any),
    );
    return res.json({ comment: parseReportComment(created) });
  } catch (error) {
    console.error("Report comment create error:", error);
    return res.status(500).json({ error: "Failed to create comment" });
  }
});

app.post("/api/reports", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const title = textOf(req.body?.title);
  if (!title) return res.status(400).json({ error: "title is required" });
  const author = textOf(req.body?.author);
  if (!author) return res.status(400).json({ error: "author is required" });
  const editKey = newReportEditKey();
  try {
    const reportDs = await resolveReportDataSourceId(env.reportDb);
    const created: any = await withNotionRetry("pages.create", () =>
      notion!.pages.create({
        parent: { type: "data_source_id", data_source_id: reportDs } as any,
        properties: {
          "タイトル": { title: toRichTextChunks(title) },
          "ステータス": { select: { name: "下書き" } },
          "編集キー": { rich_text: toRichTextChunks(editKey) },
          "作成者": { rich_text: toRichTextChunks(author) },
        },
      } as any),
    );
    return res.json({ id: created.id, editKey });
  } catch (error) {
    console.error("Report create error:", error);
    return res.status(500).json({ error: "Failed to create report" });
  }
});

// ステータス（下書き／公開中）の切り替え。rakuraku から変更し、Notion 側の操作を不要にする
const REPORT_STATUSES = ["下書き", "公開中"];

app.post("/api/reports/:id/status", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const status = req.body?.status;
  if (!REPORT_STATUSES.includes(status)) return res.status(400).json({ error: "status must be 下書き or 公開中" });
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    if (!hasReportEditKey(page, req)) return res.status(403).json({ error: "Edit key is required" });
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: page.id, properties: { "ステータス": { select: { name: status } } } } as any),
    );
    return res.json({ ok: true, status });
  } catch (error) {
    console.error("Report status update error:", error);
    return res.status(500).json({ error: "Failed to update status" });
  }
});

// レポートの削除（Notion でアーカイブ。Notion のゴミ箱から戻せる）。紐づく注記はそのまま残す
app.delete("/api/reports/:id", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    if (!hasReportEditKey(page, req)) return res.status(403).json({ error: "Edit key is required" });
    await withNotionRetry("pages.update", () => notion!.pages.update({ page_id: page.id, archived: true } as any));
    return res.json({ ok: true });
  } catch (error) {
    console.error("Report delete error:", error);
    return res.status(500).json({ error: "Failed to delete report" });
  }
});

// ── レポート編集（Tiptap/ProseMirror JSON ⇔ Notion ブロック） ──
// 原稿は Notion。編集画面は Notion ブロックを ProseMirror JSON に変換して渡し、
// 保存時は差分だけを Notion に反映する（既存ブロックの ID を保つため注記が外れない）。
// Notion に無い書式（文字サイズ・任意の色）は保存できない。色は Notion の 9 色に寄せる。

type PMNode = { type: string; attrs?: Record<string, any>; content?: PMNode[]; text?: string; marks?: { type: string; attrs?: Record<string, any> }[] };

const NOTION_TEXT_HEX: Record<string, string> = {
  gray: "#787774", brown: "#9F6B53", orange: "#D9730D", yellow: "#CB912F", green: "#448361",
  blue: "#337EA9", purple: "#9065B0", pink: "#C14C8A", red: "#D44C47",
};
const NOTION_BG_HEX: Record<string, string> = {
  gray: "#F1F1EF", brown: "#F4EEEE", orange: "#FBECDD", yellow: "#FBF3DB", green: "#EDF3EC",
  blue: "#E7F3F8", purple: "#F6F3F9", pink: "#FAF1F5", red: "#FDEBEC",
};
const NAMED_CSS_COLORS: Record<string, string> = {
  black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00",
  orange: "#ffa500", purple: "#800080", pink: "#ffc0cb", brown: "#a52a2a", gray: "#808080", grey: "#808080",
};

const NOTION_CODE_LANGUAGES = new Set([
  "abap", "abc", "agda", "arduino", "ascii art", "assembly", "bash", "basic", "bnf", "c", "c#", "c++", "clojure",
  "coffeescript", "coq", "css", "dart", "dhall", "diff", "docker", "ebnf", "elixir", "elm", "erlang", "f#", "flow",
  "fortran", "gherkin", "glsl", "go", "graphql", "groovy", "haskell", "hcl", "html", "idris", "java", "javascript",
  "json", "julia", "kotlin", "latex", "less", "lisp", "livescript", "llvm ir", "lua", "makefile", "markdown", "markup",
  "matlab", "mathematica", "mermaid", "nix", "notion formula", "objective-c", "ocaml", "pascal", "perl", "php",
  "plain text", "powershell", "prolog", "protobuf", "purescript", "python", "r", "racket", "reason", "ruby", "rust",
  "sass", "scala", "scheme", "scss", "shell", "smalltalk", "solidity", "sql", "swift", "toml", "typescript", "vb.net",
  "verilog", "vhdl", "visual basic", "webassembly", "xml", "yaml", "java/c/c++/c#",
]);

export function normalizeCodeLanguage(lang: unknown): string {
  const l = String(lang ?? "").toLowerCase().trim();
  if (NOTION_CODE_LANGUAGES.has(l)) return l;
  const alias: Record<string, string> = { js: "javascript", ts: "typescript", py: "python", sh: "shell", yml: "yaml", md: "markdown", text: "plain text", plaintext: "plain text" };
  return alias[l] ?? "plain text";
}

function parseCssColor(value: unknown): [number, number, number] | null {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v) return null;
  const hex = NAMED_CSS_COLORS[v] ?? v;
  let m = hex.match(/^#([0-9a-f]{3})$/);
  if (m) return [0, 1, 2].map((i) => parseInt(m![1][i] + m![1][i], 16)) as [number, number, number];
  m = hex.match(/^#([0-9a-f]{6})/);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1].slice(i, i + 2), 16)) as [number, number, number];
  m = v.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+%?))?\s*\)$/);
  if (m) {
    if (m[4] !== undefined && parseFloat(m[4]) === 0) return null; // 透明
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  return null;
}

function rgbToHsl([r, g, b]: [number, number, number]): [number, number, number] {
  const rr = r / 255, gg = g / 255, bb = b / 255;
  const max = Math.max(rr, gg, bb), min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === rr ? (gg - bb) / d + (gg < bb ? 6 : 0) : max === gg ? (bb - rr) / d + 2 : (rr - gg) / d + 4;
  return [h * 60, s, l];
}

// 任意の CSS 色を Notion の色名へ寄せる。黒文字・白背景など「色なし」相当は null
export function nearestNotionColor(value: unknown, kind: "text" | "bg"): string | null {
  const exact = Object.entries(kind === "text" ? NOTION_TEXT_HEX : NOTION_BG_HEX)
    .find(([, hexColor]) => hexColor.toLowerCase() === String(value ?? "").trim().toLowerCase());
  if (exact) return exact[0];
  const rgb = parseCssColor(value);
  if (!rgb) return null;
  const [h, s, l] = rgbToHsl(rgb);
  if (kind === "text" && l < 0.25) return null;
  if (kind === "bg" && l > 0.97) return null;
  if (s < 0.15) return kind === "text" && l < 0.35 ? null : "gray";
  // 色相の区間で判定する（Notion の 9 色は彩度が低いので距離では不安定）
  if (h >= 10 && h < 45 && (l < 0.38 || s < 0.45)) return "brown";
  if (h < 15 || h >= 345) return "red";
  if (h < 40) return "orange";
  if (h < 70) return "yellow";
  if (h < 170) return "green";
  if (h < 260) return "blue";
  if (h < 300) return "purple";
  return "pink";
}

// Notion rich_text → ProseMirror のインライン
export function notionRichToPm(rich: any[] = []): PMNode[] {
  const out: PMNode[] = [];
  for (const t of rich ?? []) {
    const text = String(t?.plain_text ?? t?.text?.content ?? "");
    if (!text) continue;
    const a = t?.annotations ?? {};
    const marks: NonNullable<PMNode["marks"]> = [];
    if (a.bold) marks.push({ type: "bold" });
    if (a.italic) marks.push({ type: "italic" });
    if (a.underline) marks.push({ type: "underline" });
    if (a.strikethrough) marks.push({ type: "strike" });
    if (a.code) marks.push({ type: "code" });
    const href = t?.href ?? t?.text?.link?.url;
    if (href) marks.push({ type: "link", attrs: { href } });
    const color = String(a.color ?? "default");
    if (color.endsWith("_background")) {
      const base = color.replace(/_background$/, "");
      if (NOTION_BG_HEX[base]) marks.push({ type: "textStyle", attrs: { backgroundColor: NOTION_BG_HEX[base] } });
    } else if (NOTION_TEXT_HEX[color]) {
      marks.push({ type: "textStyle", attrs: { color: NOTION_TEXT_HEX[color] } });
    }
    text.split("\n").forEach((part, i) => {
      if (i > 0) out.push({ type: "hardBreak" });
      if (part) out.push(marks.length ? { type: "text", text: part, marks } : { type: "text", text: part });
    });
  }
  return out;
}

const isAllowedLink = (href: unknown) => typeof href === "string" && /^(https?:\/\/|mailto:)/i.test(href.trim());

// ProseMirror のインライン → Notion rich_text（同じ書式の連続は結合し、2000 文字ごとに分割）
export function pmInlineToRich(nodes: PMNode[] = []): any[] {
  const runs: { content: string; link: string | null; annotations: Record<string, any> }[] = [];
  for (const n of nodes ?? []) {
    let content = "";
    const ann = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };
    let link: string | null = null;
    if (n.type === "hardBreak") {
      // 改行は直前の文字と同じ書式に含める（無ければ書式なし）
      if (runs.length) { runs[runs.length - 1].content += "\n"; continue; }
      content = "\n";
    } else if (n.type === "text") {
      content = String(n.text ?? "");
      let textColor: string | null = null;
      let bgColor: string | null = null;
      for (const m of n.marks ?? []) {
        if (m.type === "bold") ann.bold = true;
        else if (m.type === "italic") ann.italic = true;
        else if (m.type === "underline") ann.underline = true;
        else if (m.type === "strike") ann.strikethrough = true;
        else if (m.type === "code") ann.code = true;
        else if (m.type === "link" && isAllowedLink(m.attrs?.href)) link = String(m.attrs!.href).trim();
        else if (m.type === "textStyle") {
          textColor = nearestNotionColor(m.attrs?.color, "text") ?? textColor;
          bgColor = nearestNotionColor(m.attrs?.backgroundColor, "bg") ?? bgColor;
        } else if (m.type === "highlight") {
          bgColor = nearestNotionColor(m.attrs?.color, "bg") ?? "yellow";
        }
      }
      // Notion は 1 つの文字に文字色と背景色を同時に持てないため、背景色を優先
      ann.color = bgColor ? `${bgColor}_background` : textColor ?? "default";
    }
    if (!content) continue;
    const last = runs[runs.length - 1];
    if (last && last.link === link && JSON.stringify(last.annotations) === JSON.stringify(ann)) last.content += content;
    else runs.push({ content, link, annotations: ann });
  }
  const rich: any[] = [];
  for (const r of runs) {
    for (let i = 0; i < r.content.length; i += 2000) {
      rich.push({
        type: "text",
        text: { content: r.content.slice(i, i + 2000), ...(r.link ? { link: { url: r.link } } : {}) },
        annotations: r.annotations,
      });
    }
  }
  return rich.slice(0, 100);
}

const paragraphOf = (rich: any[]): PMNode => {
  const content = notionRichToPm(rich);
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
};

const READONLY_LABELS: Record<string, string> = {
  callout: "コールアウト", column_list: "段組み", bookmark: "ブックマーク", embed: "埋め込み", video: "動画",
  file: "ファイル", pdf: "PDF", equation: "数式", child_page: "子ページ", child_database: "データベース",
  synced_block: "同期ブロック", table_of_contents: "目次", link_to_page: "ページリンク", breadcrumb: "パンくず",
};

async function listAllBlockChildren(blockId: string): Promise<any[]> {
  const blocks: any[] = [];
  let cursor: string | undefined = undefined;
  do {
    const c = cursor;
    const r: any = await withNotionRetry("blocks.children.list", () =>
      notion!.blocks.children.list({ block_id: blockId, start_cursor: c, page_size: 100 }),
    );
    blocks.push(...(r.results ?? []));
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return blocks;
}

// 編集できないブロック（段組み・コールアウト等）は読み取り専用の塊として表示する
async function readonlyBlockHtml(b: any): Promise<string> {
  const c = b[b.type];
  if (b.type === "column_list") {
    return `<div class="notion-columns">${await renderBlocksToHtml(b.id, 0, { blocks: [] })}</div>`;
  }
  const text = Array.isArray(c?.rich_text) ? richTextToHtml(c.rich_text) : "";
  const children = b.has_children ? await renderBlocksToHtml(b.id, 0, { blocks: [] }) : "";
  return `${text ? `<p>${text}</p>` : ""}${children}`;
}

// Notion のブロック列 → ProseMirror のブロック列（連続するリスト項目はリストにまとめる）
async function notionBlocksToPm(blocks: any[], depth = 0): Promise<PMNode[]> {
  const out: PMNode[] = [];
  const childrenOf = async (b: any) => (b.has_children && depth < 8 ? notionBlocksToPm(await listAllBlockChildren(b.id), depth + 1) : []);
  const pushListItem = (listType: string, item: PMNode) => {
    const last = out[out.length - 1];
    if (last?.type === listType) last.content!.push(item);
    else out.push({ type: listType, content: [item] });
  };
  for (const b of blocks) {
    const t = b.type;
    const c = b[t] ?? {};
    const blockId = b.id;
    switch (t) {
      case "paragraph":
        out.push({ ...paragraphOf(c.rich_text), attrs: { blockId } });
        break;
      case "heading_1":
      case "heading_2":
      case "heading_3": {
        const content = notionRichToPm(c.rich_text);
        out.push({ type: "heading", attrs: { level: Number(t.slice(-1)), blockId }, ...(content.length ? { content } : {}) });
        break;
      }
      case "bulleted_list_item":
      case "numbered_list_item":
        pushListItem(t === "bulleted_list_item" ? "bulletList" : "orderedList", {
          type: "listItem",
          attrs: { blockId },
          content: [paragraphOf(c.rich_text), ...(await childrenOf(b))],
        });
        break;
      case "to_do":
        pushListItem("taskList", {
          type: "taskItem",
          attrs: { blockId, checked: !!c.checked },
          content: [paragraphOf(c.rich_text), ...(await childrenOf(b))],
        });
        break;
      case "quote":
        out.push({ type: "blockquote", attrs: { blockId }, content: [paragraphOf(c.rich_text), ...(await childrenOf(b))] });
        break;
      case "toggle": {
        const inner = await childrenOf(b);
        const summary = notionRichToPm(c.rich_text);
        out.push({
          type: "details",
          attrs: { blockId, open: true }, // 編集画面では Toggle を開いた状態で表示
          content: [
            { type: "detailsSummary", ...(summary.length ? { content: summary } : {}) },
            { type: "detailsContent", content: inner.length ? inner : [{ type: "paragraph" }] },
          ],
        });
        break;
      }
      case "code": {
        const code = (c.rich_text ?? []).map((x: any) => x.plain_text ?? "").join("");
        out.push({ type: "codeBlock", attrs: { blockId, language: c.language ?? "plain text" }, ...(code ? { content: [{ type: "text", text: code }] } : {}) });
        break;
      }
      case "divider":
        out.push({ type: "horizontalRule", attrs: { blockId } });
        break;
      case "image": {
        const src = c.type === "external" ? c.external?.url : c.file?.url;
        out.push({ type: "image", attrs: { blockId, src: src ?? "" } });
        break;
      }
      case "file":
        out.push({ type: "reportFile", attrs: { blockId, name: notionFileName(c) } });
        break;
      case "table": {
        const rows = (await listAllBlockChildren(b.id)).filter((r: any) => r.type === "table_row");
        const width = c.table_width ?? 1;
        out.push({
          type: "table",
          attrs: { blockId },
          content: rows.map((r: any, ri: number) => ({
            type: "tableRow",
            attrs: { blockId: r.id },
            content: Array.from({ length: width }, (_, ci) => ({
              type: ri === 0 && c.has_column_header ? "tableHeader" : "tableCell",
              content: [paragraphOf(r.table_row?.cells?.[ci] ?? [])],
            })),
          })),
        });
        break;
      }
      default:
        out.push({
          type: "notionBlock",
          attrs: { blockId, label: READONLY_LABELS[t] ?? t, html: await readonlyBlockHtml(b) },
        });
    }
  }
  return out;
}

// 保存用の中間表現。id があれば既存ブロックの更新候補、無ければ新規作成
export interface ReportBlockSpec {
  id: string | null;
  type: string;            // Notion のブロック種別。"__readonly" は編集不可ブロック
  body: any;               // Notion へ送る種別ごとの中身（子ブロックは含めない）
  children: ReportBlockSpec[] | null; // 子ブロックを同期する種別のみ配列
}

const firstParagraphSplit = (content: PMNode[] = []) => {
  const [first, ...rest] = content;
  return first?.type === "paragraph"
    ? { rich: pmInlineToRich(first.content), rest }
    : { rich: [], rest: content };
};

// ProseMirror のブロック列 → Notion ブロックの中間表現
export function pmNodesToSpecs(nodes: PMNode[] = []): ReportBlockSpec[] {
  const specs: ReportBlockSpec[] = [];
  const idOf = (n: PMNode) => (typeof n.attrs?.blockId === "string" && n.attrs.blockId ? n.attrs.blockId : null);
  for (const n of nodes ?? []) {
    switch (n.type) {
      case "paragraph":
        specs.push({ id: idOf(n), type: "paragraph", body: { rich_text: pmInlineToRich(n.content) }, children: null });
        break;
      case "heading": {
        const level = Math.min(3, Math.max(1, Number(n.attrs?.level) || 1));
        specs.push({ id: idOf(n), type: `heading_${level}`, body: { rich_text: pmInlineToRich(n.content) }, children: null });
        break;
      }
      case "bulletList":
      case "orderedList":
        for (const li of n.content ?? []) {
          const { rich, rest } = firstParagraphSplit(li.content);
          specs.push({
            id: idOf(li),
            type: n.type === "bulletList" ? "bulleted_list_item" : "numbered_list_item",
            body: { rich_text: rich },
            children: pmNodesToSpecs(rest),
          });
        }
        break;
      case "taskList":
        for (const li of n.content ?? []) {
          const { rich, rest } = firstParagraphSplit(li.content);
          specs.push({ id: idOf(li), type: "to_do", body: { rich_text: rich, checked: !!li.attrs?.checked }, children: pmNodesToSpecs(rest) });
        }
        break;
      case "blockquote": {
        const { rich, rest } = firstParagraphSplit(n.content);
        specs.push({ id: idOf(n), type: "quote", body: { rich_text: rich }, children: pmNodesToSpecs(rest) });
        break;
      }
      case "details": {
        const summary = (n.content ?? []).find((x) => x.type === "detailsSummary");
        const inner = (n.content ?? []).find((x) => x.type === "detailsContent");
        specs.push({ id: idOf(n), type: "toggle", body: { rich_text: pmInlineToRich(summary?.content) }, children: pmNodesToSpecs(inner?.content) });
        break;
      }
      case "codeBlock": {
        const code = (n.content ?? []).map((x) => x.text ?? "").join("");
        const rich = [];
        for (let i = 0; i < code.length; i += 2000) rich.push({ type: "text", text: { content: code.slice(i, i + 2000) } });
        specs.push({ id: idOf(n), type: "code", body: { rich_text: rich, language: normalizeCodeLanguage(n.attrs?.language) }, children: null });
        break;
      }
      case "horizontalRule":
        specs.push({ id: idOf(n), type: "divider", body: {}, children: null });
        break;
      case "image": {
        const uploadId = n.attrs?.uploadId;
        const src = String(n.attrs?.src ?? "");
        const body = uploadId
          ? { type: "file_upload", file_upload: { id: uploadId } }
          : /^https?:\/\//i.test(src) ? { type: "external", external: { url: src } } : null;
        // 既存の画像（ID あり）は内容を送らない。新規で保存できない画像（未アップロード等）は捨てる
        if (idOf(n) || body) specs.push({ id: idOf(n), type: "image", body: body ?? {}, children: null });
        break;
      }
      case "reportFile": {
        // 既存のファイル（ID あり）は内容を送らない。アップロードしていない新規ファイルは捨てる
        const uploadId = n.attrs?.uploadId;
        const body = uploadId ? { type: "file_upload", file_upload: { id: uploadId } } : null;
        if (idOf(n) || body) specs.push({ id: idOf(n), type: "file", body: body ?? {}, children: null });
        break;
      }
      case "table": {
        const rows = n.content ?? [];
        const width = Math.max(1, ...rows.map((r) => (r.content ?? []).length));
        const hasHeader = rows.length > 0 && (rows[0].content ?? []).every((cell) => cell.type === "tableHeader");
        specs.push({
          id: idOf(n),
          type: "table",
          body: { table_width: width, has_column_header: hasHeader, has_row_header: false },
          children: rows.map((r) => ({
            id: idOf(r),
            type: "table_row",
            body: {
              cells: Array.from({ length: width }, (_, ci) => {
                const cell = r.content?.[ci];
                // セル内の複数段落は改行でつなぐ
                const inline: PMNode[] = [];
                (cell?.content ?? []).forEach((p, pi) => {
                  if (pi > 0) inline.push({ type: "hardBreak" });
                  inline.push(...(p.content ?? []));
                });
                return pmInlineToRich(inline);
              }),
            },
            children: null,
          })),
        });
        break;
      }
      case "notionBlock":
        if (idOf(n)) specs.push({ id: idOf(n), type: "__readonly", body: {}, children: null });
        break;
      default:
        // 想定外のノードは段落として文字だけ残す
        if (n.content) specs.push({ id: null, type: "paragraph", body: { rich_text: pmInlineToRich(n.content.filter((x) => x.type === "text" || x.type === "hardBreak")) }, children: null });
    }
  }
  return specs;
}

// 既存ブロックを同じ変換に通した比較用の中身（変更が無ければ更新しない＝メンション等を壊さない）
function existingBlockBody(b: any): any {
  const c = b[b.type] ?? {};
  const canon = (rich: any[]) => pmInlineToRich(notionRichToPm(rich));
  switch (b.type) {
    case "to_do": return { rich_text: canon(c.rich_text), checked: !!c.checked };
    case "code": {
      const code = (c.rich_text ?? []).map((x: any) => x.plain_text ?? "").join("");
      const rich = [];
      for (let i = 0; i < code.length; i += 2000) rich.push({ type: "text", text: { content: code.slice(i, i + 2000) } });
      return { rich_text: rich, language: normalizeCodeLanguage(c.language) };
    }
    case "divider": case "image": case "file": return null;
    case "table": return { table_width: c.table_width, has_column_header: !!c.has_column_header, has_row_header: false };
    case "table_row": return { cells: (c.cells ?? []).map(canon) };
    default: return { rich_text: canon(c.rich_text) };
  }
}

// 並び順を保てる既存ブロックの組を選ぶ（最長増加部分列）。外れたものは作り直す
export function longestIncreasing(pairs: { d: number; e: number }[]): Set<number> {
  const tails: number[] = [];
  const prev: number[] = new Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]].e < pairs[i].e) lo = mid + 1; else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) keep.add(pairs[i].d);
  return keep;
}

function specToRequest(s: ReportBlockSpec): any {
  if (s.type === "table") {
    return {
      object: "block",
      type: "table",
      table: { ...s.body, children: (s.children ?? []).map((r) => ({ object: "block", type: "table_row", table_row: r.body })) },
    };
  }
  return { object: "block", type: s.type, [s.type]: s.body };
}

// 子ブロックを差分同期する。allIds は文書全体に残っている ID（別の場所へ移った読み取り専用ブロックは消さない）
async function syncReportChildren(parentId: string, desired: ReportBlockSpec[], allIds: Set<string>): Promise<void> {
  const existing = await listAllBlockChildren(parentId);
  const exIndex = new Map(existing.map((b, i) => [normalizeNotionId(b.id), i]));
  const pairs: { d: number; e: number }[] = [];
  desired.forEach((s, d) => {
    if (!s.id) return;
    const e = exIndex.get(normalizeNotionId(s.id));
    if (e === undefined) return;
    const b = existing[e];
    const compatible = s.type === "__readonly" || (b.type === s.type && (s.type !== "table" || b.table?.table_width === s.body.table_width));
    if (compatible) pairs.push({ d, e });
  });
  const keep = longestIncreasing(pairs);
  const keptExisting = new Map<number, any>();
  for (const p of pairs) if (keep.has(p.d)) keptExisting.set(p.d, existing[p.e]);
  const keptIds = new Set([...keptExisting.values()].map((b) => normalizeNotionId(b.id)));

  for (const b of existing) {
    const id = normalizeNotionId(b.id);
    if (keptIds.has(id)) continue;
    const readonlyElsewhere = !["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item",
      "to_do", "quote", "toggle", "code", "divider", "image", "table", "table_row"].includes(b.type) && allIds.has(id);
    if (readonlyElsewhere) continue;
    await withNotionRetry("blocks.delete", () => notion!.blocks.delete({ block_id: b.id }));
  }

  let prevId: string | null = null;
  let pending: ReportBlockSpec[] = [];
  const flush = async () => {
    for (let i = 0; i < pending.length; i += 100) {
      const chunk = pending.slice(i, i + 100);
      const position = prevId ? { type: "after_block", after_block: { id: prevId } } : { type: "start" };
      const r: any = await withNotionRetry("blocks.children.append", () =>
        notion!.blocks.children.append({ block_id: parentId, children: chunk.map(specToRequest), position } as any),
      );
      const created: any[] = r.results ?? [];
      for (let k = 0; k < chunk.length; k++) {
        const spec = chunk[k];
        const block = created[k];
        if (block && spec.type !== "table" && spec.children?.length) await syncReportChildren(block.id, spec.children, allIds);
      }
      if (created.length) prevId = created[created.length - 1].id;
    }
    pending = [];
  };

  for (let d = 0; d < desired.length; d++) {
    const s = desired[d];
    const b = keptExisting.get(d);
    if (b) {
      await flush();
      if (s.type !== "__readonly") {
        const before = existingBlockBody(b);
        if (before !== null && JSON.stringify(before) !== JSON.stringify(s.body)) {
          const body = s.type === "table" ? { has_column_header: s.body.has_column_header } : s.body;
          await withNotionRetry("blocks.update", () => notion!.blocks.update({ block_id: b.id, [s.type]: body } as any));
        }
        if (s.children) await syncReportChildren(b.id, s.children, allIds);
      }
      prevId = b.id;
    } else if (s.type !== "__readonly" && !((s.type === "image" || s.type === "file") && !s.body?.type)) {
      pending.push(s);
    }
  }
  await flush();
}

function collectSpecIds(specs: ReportBlockSpec[], out = new Set<string>()): Set<string> {
  for (const s of specs) {
    if (s.id) out.add(normalizeNotionId(s.id));
    if (s.children) collectSpecIds(s.children, out);
  }
  return out;
}

app.get("/api/reports/:id/doc", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    const content = await notionBlocksToPm(await listAllBlockChildren(page.id));
    return res.json({ doc: { type: "doc", content: content.length ? content : [{ type: "paragraph" }] } });
  } catch (error) {
    console.error("Report doc load error:", error);
    return res.status(500).json({ error: "Failed to load report document" });
  }
});

app.post("/api/reports/:id/doc", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const doc = req.body?.doc;
  if (doc?.type !== "doc" || !Array.isArray(doc.content)) return res.status(400).json({ error: "doc is required" });
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    if (!hasReportEditKey(page, req)) return res.status(403).json({ error: "Edit key is required" });
    const specs = pmNodesToSpecs(doc.content);
    await syncReportChildren(page.id, specs, collectSpecIds(specs));
    return res.json({ ok: true });
  } catch (error) {
    console.error("Report doc save error:", error);
    return res.status(500).json({ error: "Failed to save report document" });
  }
});

// 編集画面で貼り付け・挿入した画像を Notion にアップロードする（保存時にブロックへ添付）
const reportImageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

app.post("/api/reports/:id/upload", (req, res, next) => {
  reportImageUpload.single("file")(req, res, (err: any) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "画像は 5MB までです" : "Upload failed" });
    next();
  });
}, async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.mimetype.startsWith("image/")) return res.status(400).json({ error: "image file is required" });
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    if (!hasReportEditKey(page, req)) return res.status(403).json({ error: "Edit key is required" });
    const filename = file.originalname || `image.${file.mimetype.split("/")[1] ?? "png"}`;
    return res.json({ uploadId: await uploadToNotion(filename, file.mimetype, file.buffer) });
  } catch (error) {
    console.error("Report image upload error:", error);
    return res.status(500).json({ error: "Failed to upload image" });
  }
});

// Notion へ 1 ファイルをアップロードし、ブロックに添付するための file_upload の ID を返す
async function uploadToNotion(filename: string, contentType: string, data: Buffer): Promise<string> {
  const created: any = await withNotionRetry("fileUploads.create", () =>
    (notion as any).fileUploads.create({ mode: "single_part", filename, content_type: contentType }),
  );
  await withNotionRetry("fileUploads.send", () =>
    (notion as any).fileUploads.send({
      file_upload_id: created.id,
      file: { filename, data: new Blob([new Uint8Array(data)], { type: contentType }) },
    }),
  );
  return created.id;
}

// 編集画面で挿入したファイル（画像以外も可）。Vercel の 1 リクエスト上限（約 4.5MB）に収まるよう 4MB まで
const REPORT_FILE_MAX_BYTES = 4 * 1024 * 1024;
const reportFileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: REPORT_FILE_MAX_BYTES } });

app.post("/api/reports/:id/upload-file", (req, res, next) => {
  reportFileUpload.single("file")(req, res, (err: any) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "ファイルは 4MB までです" : "Upload failed" });
    next();
  });
}, async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) return res.status(400).json({ error: "file is required" });
  // multipart のファイル名は UTF-8 で読めないことがあるため、日本語名はフォームの filename を使う
  const filename = String(req.body?.filename ?? "").trim().slice(0, 200) || file.originalname || "file";
  try {
    const page = await retrievePageInDatabase(req.params.id, env.reportDb);
    if (!page) return res.status(404).json({ error: "Report not found" });
    if (!hasReportEditKey(page, req)) return res.status(403).json({ error: "Edit key is required" });
    return res.json({ uploadId: await uploadToNotion(filename, file.mimetype || "application/octet-stream", file.buffer) });
  } catch (error: any) {
    console.error("Report file upload error:", error);
    if (error?.code === "validation_error") {
      return res.status(400).json({ error: `「${filename}」は Notion に保存できない形式です` });
    }
    return res.status(500).json({ error: "Failed to upload file" });
  }
});

// レポート閲覧画面のファイルリンク。そのブロックがレポートのページ内にある場合だけダウンロードさせる
app.get("/api/report-files/:blockId", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  if (!NOTION_ID_PATTERN.test(normalizeNotionId(req.params.blockId))) return res.status(404).json({ error: "File not found" });
  try {
    const retrieve = (id: string) => withNotionRetry("blocks.retrieve", () => notion!.blocks.retrieve({ block_id: id }));
    const block: any = await retrieve(req.params.blockId);
    if (block?.type !== "file" && block?.type !== "pdf") return res.status(404).json({ error: "File not found" });
    let parent = block.parent;
    for (let i = 0; parent?.type === "block_id" && i < 10; i++) parent = ((await retrieve(parent.block_id)) as any).parent;
    if (parent?.type !== "page_id" || !(await retrievePageInDatabase(parent.page_id, env.reportDb))) {
      return res.status(404).json({ error: "File not found" });
    }
    const c = block[block.type];
    const url: string | undefined = c?.type === "external" ? c.external?.url : c?.file?.url;
    if (!url) return res.status(404).json({ error: "File not found" });
    if (c.type === "external") return res.redirect(url);
    const r = await fetch(url);
    if (!r.ok) return res.status(502).json({ error: "Failed to fetch file" });
    // Vercel の応答上限を超える大きさ（Notion で直接追加したファイル等）は Notion の URL へ移動する
    if (Number(r.headers.get("content-length") || 0) > REPORT_FILE_MAX_BYTES) {
      await r.body?.cancel();
      return res.redirect(url);
    }
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length > REPORT_FILE_MAX_BYTES) return res.redirect(url);
    const name = notionFileName(c);
    const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    res.set("Content-Type", r.headers.get("content-type") || "application/octet-stream");
    res.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`);
    return res.send(data);
  } catch (error: any) {
    if (error?.code === "object_not_found" || error?.code === "validation_error") return res.status(404).json({ error: "File not found" });
    console.error("Report file download error:", error);
    return res.status(500).json({ error: "Failed to download file" });
  }
});

app.post("/api/report-comments/:id/update", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const { content, resolved } = req.body ?? {};
  const properties: Record<string, any> = {};
  if (content !== undefined) {
    const text = textOf(content);
    if (!text) return res.status(400).json({ error: "content must not be empty" });
    properties["内容"] = { title: toRichTextChunks(text) };
  }
  if (typeof resolved === "boolean") properties["解決済み"] = { checkbox: resolved };
  if (Object.keys(properties).length === 0) return res.status(400).json({ error: "No fields to update" });
  try {
    const page = await retrievePageInDatabase(req.params.id, env.commentDb);
    if (!page) return res.status(404).json({ error: "Comment not found" });
    const updated: any = await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: page.id, properties }),
    );
    return res.json({ comment: parseReportComment(updated) });
  } catch (error) {
    console.error("Report comment update error:", error);
    return res.status(500).json({ error: "Failed to update comment" });
  }
});

app.delete("/api/report-comments/:id", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const page = await retrievePageInDatabase(req.params.id, env.commentDb);
    if (!page) return res.status(404).json({ error: "Comment not found" });
    // アーカイブ（Notion のゴミ箱から復元可能）
    await withNotionRetry("pages.update", () =>
      notion!.pages.update({ page_id: page.id, archived: true }),
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error("Report comment delete error:", error);
    return res.status(500).json({ error: "Failed to delete comment" });
  }
});

app.get("/api/report-comments/:id/replies", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const page = await retrievePageInDatabase(req.params.id, env.commentDb);
    if (!page) return res.status(404).json({ error: "Comment not found" });
    const replies: any[] = [];
    let cursor: string | undefined = undefined;
    do {
      const c = cursor;
      const r: any = await withNotionRetry("blocks.children.list", () =>
        notion!.blocks.children.list({ block_id: page.id, start_cursor: c, page_size: 100 }),
      );
      for (const b of r.results ?? []) if (b.type === "paragraph") replies.push(parseReportReply(b));
      cursor = r.has_more ? r.next_cursor : undefined;
    } while (cursor);
    return res.json({ replies });
  } catch (error) {
    console.error("Report replies error:", error);
    return res.status(500).json({ error: "Failed to load replies" });
  }
});

app.post("/api/report-comments/:id/replies", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const text = textOf(req.body?.text);
  if (!text) return res.status(400).json({ error: "text is required" });
  try {
    const page = await retrievePageInDatabase(req.params.id, env.commentDb);
    if (!page) return res.status(404).json({ error: "Comment not found" });
    const r: any = await withNotionRetry("blocks.children.append", () =>
      notion!.blocks.children.append({
        block_id: page.id,
        children: [{ object: "block", type: "paragraph", paragraph: { rich_text: toRichTextChunks(text) } }],
      } as any),
    );
    return res.json({ reply: parseReportReply(r.results?.[0] ?? {}) });
  } catch (error) {
    console.error("Report reply create error:", error);
    return res.status(500).json({ error: "Failed to add reply" });
  }
});

app.post("/api/report-replies/:id/update", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  const text = textOf(req.body?.text);
  if (!text) return res.status(400).json({ error: "text is required" });
  try {
    const block = await retrieveReplyBlock(req.params.id, env.commentDb);
    if (!block) return res.status(404).json({ error: "Reply not found" });
    const updated: any = await withNotionRetry("blocks.update", () =>
      notion!.blocks.update({ block_id: block.id, paragraph: { rich_text: toRichTextChunks(text) } } as any),
    );
    return res.json({ reply: parseReportReply(updated) });
  } catch (error) {
    console.error("Report reply update error:", error);
    return res.status(500).json({ error: "Failed to update reply" });
  }
});

app.delete("/api/report-replies/:id", async (req, res) => {
  const env = reportEnv(res);
  if (!env) return;
  try {
    const block = await retrieveReplyBlock(req.params.id, env.commentDb);
    if (!block) return res.status(404).json({ error: "Reply not found" });
    await withNotionRetry("blocks.delete", () => notion!.blocks.delete({ block_id: block.id }));
    return res.json({ ok: true });
  } catch (error) {
    console.error("Report reply delete error:", error);
    return res.status(500).json({ error: "Failed to delete reply" });
  }
});

// 未知の /api/* は 404 の JSON で返す。
// これが無いと dev の Vite / 本番の SPA フォールバックが index.html を
// 200 で返してしまい、クライアントでは res.ok が true になった後の
// res.json() が JSON パースエラーになって原因が分かりにくい。
app.use("/api", (req, res) => {
  res.status(404).json({ error: `Unknown API route: ${req.method} ${req.baseUrl}${req.path}` });
});

export default app;

