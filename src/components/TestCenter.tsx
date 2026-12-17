import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSubRoute } from '../hooks/useSubRoute';
import {
  AlertCircle,
  Building2,
  ChevronDown,
  Eye,
  Globe2,
  History,
  Landmark,
  Loader2,
  FileText,
  RefreshCw,
  School,
  Smartphone,
  BookOpen,
  Trash2,
  Users,
  Briefcase,
  Calendar,
  ArrowLeft,
  ArrowRight,
  Cloud,
  SlidersHorizontal,
  ChevronRight,
  Pencil,
  Save,
  Check,
  Database,
} from 'lucide-react';
import { type Lang, createT } from '../i18n/testcenter';
import { NoteBadges } from './shared/NoteWidgets';
import BugList from './BugList';
import ProgressAlerts from './ProgressAlerts';
import CaseStats from './CaseStats';
import CaseBugList from './CaseBugList';
import CaseSchedule from './CaseSchedule';
import CaseEffort from './CaseEffort';
import CaseTestcases from './CaseTestcases';
import { classifyReminders, REMINDER_DEFS, type ReminderKey } from '../utils/caseReminders';
import { fetchBugChildrenMap, inlineChildImages } from './bugListPdf';
import {
  BarChart,
  Bar,
  LineChart,
  Line,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  Legend,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
} from 'recharts';

type TestCenterProps = {
  onBack: () => void;
};

type AreaId = 'jmotto' | 'univ' | 'credit' | 'overseas' | 'jmotto-app' | 'univ-app' | 'univ-contents' | 'nayose' | 'gyoshu' | 'ros' | 'meikancho' | 'credit-asp' | 'cmdb';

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
  actualStartDate: string;
  actualDesignCompleteDate: string;
  actualExecutionCompleteDate: string;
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
  designActual: string;
  implActual: string;
  execActual: string;
  reviewActual: string;
  verificationDate: string;
};

type ApiResponse = {
  area: AreaId;
  total: number;
  items: ProgressItem[];
};

type OverviewItem = {
  id: string;
  areaId: AreaId;
  month: string;
  status: string;
  projectName: string;
  bugCount: string;
  testTotalCount: string;
  estimateTotal: string;
  actualTotal: string;
  unexpectedNgCount: string;
  japanNgCount: string;
  tcNgCount: string;
};

const OVERVIEW_CACHE_KEY = 'testcenter:overview:v1';

type OverviewCache = {
  items: OverviewItem[];
  updatedAt: number;
};

function loadOverviewCache(): OverviewCache | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(OVERVIEW_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.updatedAt !== 'number') return null;
    return parsed as OverviewCache;
  } catch {
    return null;
  }
}

function saveOverviewCache(cache: OverviewCache) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(OVERVIEW_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // localStorage 不可用时静默失败，保留内存状态
  }
}

const AREA_CACHE_KEY_PREFIX = 'testcenter:area:';
// v2: 工数実績4項目 (designActual 等) を追加。v1 のキャッシュには無いため読まない
const AREA_CACHE_KEY_SUFFIX = ':v2';

type AreaCache = {
  items: ProgressItem[];
  updatedAt: number;
};

function loadAreaCache(areaId: AreaId): AreaCache | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${AREA_CACHE_KEY_PREFIX}${areaId}${AREA_CACHE_KEY_SUFFIX}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items) || typeof parsed.updatedAt !== 'number') return null;
    return parsed as AreaCache;
  } catch {
    return null;
  }
}

function saveAreaCache(areaId: AreaId, cache: AreaCache) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${AREA_CACHE_KEY_PREFIX}${areaId}${AREA_CACHE_KEY_SUFFIX}`, JSON.stringify(cache));
  } catch {
    // 配额满/隐私模式静默失败
  }
}

function formatUpdatedAt(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type ResultDraft = {
  testTotalCount: string;
  bugCount: string;
  testBlockedCount: string;
  pendingConfirmCount: string;
  unexpectedNgCount: string;
  japanCaseCount: string;
  japanBugCount: string;
};

type SaveNotice = {
  type: 'success' | 'error';
  message: string;
};

type AreaDocMeta = {
  releaseNameJa: string;
  planFileNamePrefix: string;
  svnPathSegment: string;
};

function getTargetMonthKeys(): string[] {
  const now = new Date();
  const keys: string[] = [];
  for (let offset = 0; offset <= 2; offset++) {
    const date = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    keys.push(`${year}${month}`);
  }
  return keys;
}

function toMonthKey(value: string): string {
  const text = value.trim();
  if (!text) return '';

  const fullPattern = text.match(/(\d{4})[\-/.年](\d{1,2})/);
  if (fullPattern) {
    const year = fullPattern[1];
    const month = String(Number(fullPattern[2])).padStart(2, '0');
    return `${year}${month}`;
  }

  const monthOnlyPattern = text.match(/(\d{1,2})月/);
  if (monthOnlyPattern) {
    const now = new Date();
    const month = Number(monthOnlyPattern[1]);
    const candidates = getTargetMonthKeys();
    const matched = candidates.find((key) => Number(key.slice(4, 6)) === month);
    return matched ?? `${now.getFullYear()}${String(month).padStart(2, '0')}`;
  }

  const compactPattern = text.match(/^(\d{4})(\d{2})$/);
  if (compactPattern) {
    return `${compactPattern[1]}${compactPattern[2]}`;
  }

  const isoPattern = text.match(/^(\d{4})-(\d{2})/);
  if (isoPattern) {
    return `${isoPattern[1]}${isoPattern[2]}`;
  }

  return '';
}

function formatToday(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseNumber(value: string): number {
  const normalized = value.replace(/[^\d.-]/g, '');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : 0;
}

function hasValue(value: string): boolean {
  return value.trim().length > 0;
}

function addDays(dateText: string, days: number): string {
  const normalized = dateText.trim().slice(0, 10).replace(/\./g, '-').replace(/\//g, '-');
  const match = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) return '';
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setDate(date.getDate() + days);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function safeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : parseFloat(n.toFixed(2)).toString();
}

function replaceToken(source: string, token: string, value: string): string {
  return source.replace(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), value);
}

type TestUrl = { label: string; url: string };
// testUrls は Notion「test_attribute」表の <システム>_TESTURL<n> 行（値が空の行は除外済み）。
// 取得できていない間・取得失敗時は undefined
type EnvVersions = { chrome: string; IOS: string; Android: string; testUrls?: Record<string, TestUrl[]> };

// Notion 取得失敗時のフォールバック。api/index.ts の DEFAULT_ENV_VERSIONS と揃える。
const DEFAULT_ENV_VERSIONS: EnvVersions = {
  chrome: '150.0.7871.115',
  IOS: '26.1',
  Android: '16',
};

// エリア → test_attribute のキー接頭辞（例: cmdb → CMDB_TESTURL1, CMDB_TESTURL2 …）。
// テストURL欄の無いエリアは含めない
const TEST_URL_KEY_PREFIX: Partial<Record<AreaId, string>> = {
  jmotto: 'JMOTTO',
  univ: 'UNIV',
  credit: 'CREDIT',
  overseas: 'OVERSEAS',
  'univ-app': 'UNIV_APP',
  'univ-contents': 'UNIV_CONTENTS',
  nayose: 'NAYOSE',
  gyoshu: 'GYOSHU',
  ros: 'ROS',
  meikancho: 'MEIKANCHO',
  'credit-asp': 'CREDIT_ASP',
  cmdb: 'CMDB',
};

function testUrlLines(areaId: AreaId, testUrls: EnvVersions['testUrls']): string[] {
  const prefix = TEST_URL_KEY_PREFIX[areaId];
  if (!prefix) return [];
  if (!testUrls) return ['☑ [URL] （テストURLを取得できませんでした）'];
  const urls = testUrls[prefix] ?? [];
  if (urls.length === 0) return ['☑ [URL] テスト環境の確認をよろしくお願いします。'];
  return urls.map(({ label, url }) => `☑ [${label || 'URL'}] ${url}`);
}

function getDefaultTestEnvironmentHtml(areaId: AreaId, versions: EnvVersions = DEFAULT_ENV_VERSIONS): string {
  const { chrome, IOS, Android } = versions;
  // テストURL以外の行（ブラウザ・端末・アカウント）。テストURLは test_attribute 表から末尾に付ける
  const byArea: Record<AreaId, string[]> = {
    jmotto: [
      `☑ [ブラウザ] Chrome（${chrome}）`,
    ],
    univ: [
      `☑ [ブラウザ] Chrome (${chrome})`,
      `☑ [ スマホ ] IOS${IOS} ｜ android${Android}`,
    ],
    credit: [
      `☑ [ブラウザ] Chrome (${chrome})`,
    ],
    overseas: [
      `☑ [ChromeVersion] ${chrome}`,
    ],
    'jmotto-app': [
      '[本番環境]',
      `☑ IOS${IOS}（iphone13）`,
      `☑ Android${Android}（Pixel 6A）`,
      '[テストアカウント]',
      '☑ JM0000017 / 00391 / test1234',
    ],
    'univ-app': [
      '[検証環境]',
      `☑ IOS${IOS}（iphone13）(safari)`,
      `☑ Android${Android}（Pixel 6A）(chrome)`,
    ],
    'univ-contents': [
      `☑ [ブラウザ] Chrome (${chrome})`,
      `☑ [ スマホ ] IOS${IOS} ｜ android${Android}`,
      '☑ [ スマホ ] IOS18 ｜ android12（比較バージョン）',
    ],
    'nayose': [
      `☑ [ブラウザ] Chrome（${chrome}）`,
    ],
    'gyoshu': [
      `☑ Chrome（${chrome}）`,
      `☑ IOS${IOS}（iphone13）`,
      `☑ Android${Android}（Pixel 6A）`,
    ],
    'ros': [
      `☑ [ブラウザ] Chrome（${chrome}）`,
    ],
    'meikancho': [
      `☑ [ブラウザ] Chrome（${chrome}）`,
    ],
    'credit-asp': [
      `☑ [ブラウザ] Chrome（${chrome}）`,
    ],
    'cmdb': [
      `☑ [ブラウザ] Chrome（${chrome}）`,
    ],
  };
  return [...byArea[areaId], ...testUrlLines(areaId, versions.testUrls)]
    .map((line) => `<div>${safeHtml(line)}</div>`)
    .join('');
}

const AREA_DOC_META: Record<AreaId, AreaDocMeta> = {
  jmotto: {
    releaseNameJa: 'jmottoポータル',
    planFileNamePrefix: 'jmottoポータル',
    svnPathSegment: 'J-motto(Web)'
  },
  univ: {
    releaseNameJa: 'UNIV',
    planFileNamePrefix: 'UNIV',
    svnPathSegment: 'Univ(Web)'
  },
  overseas: {
    releaseNameJa: '海外調書',
    planFileNamePrefix: '海外調書',
    svnPathSegment: '海外調書'
  },
  credit: {
    releaseNameJa: '企業信用情報',
    planFileNamePrefix: '企業信用情報',
    svnPathSegment: '企業調査WEB,SYS'
  },
  'jmotto-app': {
    releaseNameJa: 'jmottoアプリ',
    planFileNamePrefix: 'jmottoアプリ',
    svnPathSegment: 'J-motto(スマホ)',
  },
  'univ-app': {
    releaseNameJa: 'Univアプリ',
    planFileNamePrefix: 'Univアプリ',
    svnPathSegment: 'Univ(スマホ)',
  },
  'univ-contents': {
    releaseNameJa: 'UnivContents',
    planFileNamePrefix: 'Univコンテンツ',
    svnPathSegment: 'Univ(コンテンツ)',
  },
  'nayose': {
    releaseNameJa: '名寄せアプリ',
    planFileNamePrefix: '名寄せアプリ',
    svnPathSegment: '名寄せアプリ',
  },
  'gyoshu': {
    releaseNameJa: '業種別審査ノート',
    planFileNamePrefix: '業種別審査ノート',
    svnPathSegment: '業種別',
  },
  'ros': {
    releaseNameJa: '与信ROS',
    planFileNamePrefix: '与信ROS',
    svnPathSegment: '与信ROS',
  },
  'meikancho': {
    releaseNameJa: '名館長クラウド',
    planFileNamePrefix: '名館長クラウド',
    svnPathSegment: '名館長クラウド',
  },
  'credit-asp': {
    releaseNameJa: '与信ASP',
    planFileNamePrefix: '与信ASP',
    svnPathSegment: '与信ASP',
  },
  'cmdb': {
    releaseNameJa: 'CMDB',
    planFileNamePrefix: 'CMDB',
    svnPathSegment: 'CMDB',
  },
};

/** ブラウザ「名前を付けて PDF 保存」の初期ファイル名に使う（document.title と一致） */
function getPlanPdfFilename(monthKey: string, areaId: AreaId): string {
  const meta = AREA_DOC_META[areaId];
  if (monthKey.length >= 6) {
    const yyyy = monthKey.slice(0, 4);
    const mm = monthKey.slice(4, 6);
    return `海南テストセンター_${meta.planFileNamePrefix}${mm}月リリース計画書${yyyy}${mm}.pdf`;
  }
  return `海南テストセンター_${meta.planFileNamePrefix}計画書.pdf`;
}

function getReportPdfFilename(monthKey: string, areaId: AreaId): string {
  const meta = AREA_DOC_META[areaId];
  if (monthKey.length >= 6) {
    const yyyy = monthKey.slice(0, 4);
    const mm = monthKey.slice(4, 6);
    return `海南テストセンター_テスト結果報告書(${meta.planFileNamePrefix}${mm}月リリース)_${yyyy}${mm}.pdf`;
  }
  return `海南テストセンター_テスト結果報告書(${meta.planFileNamePrefix}).pdf`;
}

function buildPlanHtml(
  template: string,
  selectedItems: ProgressItem[],
  monthKey: string,
  areaId: AreaId,
  versions: EnvVersions
): string {
  if (selectedItems.length === 0) return template;

  const first = selectedItems[0];
  const yyyy = monthKey.slice(0, 4);
  const mm = monthKey.slice(4, 6);
  const areaMeta = AREA_DOC_META[areaId];

  const projectListHtml = selectedItems
    .map((item) => `<li>${safeHtml(item.projectName || '-')}</li>`)
    .join('\n');

  const workBlocksHtml = selectedItems
    .map(
      (item) => `
      <div class="work-block">
        <div class="work-title">${safeHtml(item.projectName || '-')}</div>
        <table class="work-table">
          <tbody>
            <tr><th>開発工数</th><td contenteditable="true">${safeHtml(item.developmentEffort || '')}</td></tr>
            <tr><th>テストセンターの見積工数</th><td contenteditable="true">${safeHtml(item.estimateTotal || '')}</td></tr>
            <tr><th>詳細内訳</th><td contenteditable="true">設計書作成: ${safeHtml(item.designEstimate || '')}<br>実装作成: ${safeHtml(item.implementationEstimate || '')}<br>テスト実施: ${safeHtml(item.executionEstimate || '')}<br>レビュー: ${safeHtml(item.reviewEstimate || '')}</td></tr>
          </tbody>
        </table>
      </div>`
    )
    .join('\n');

  const totalDevelopment = selectedItems.reduce((sum, item) => sum + parseNumber(item.developmentEffort), 0);
  const totalEstimate = selectedItems.reduce((sum, item) => sum + parseNumber(item.estimateTotal), 0);
  const tcDesign = first.tcDesignCompleteDate || '';
  const tcExec = first.tcExecutionCompleteDate || '';

  let html = template;
  html = replaceToken(html, '{{PROJECT_LIST}}', projectListHtml);
  html = replaceToken(html, '{{TEST_ENVIRONMENT_BLOCK}}', getDefaultTestEnvironmentHtml(areaId, versions));
  html = replaceToken(html, '{{WORK_BLOCKS}}', workBlocksHtml);
  html = replaceToken(html, '{{Today}}', formatToday());
  html = replaceToken(html, '{{YYYY}}', yyyy);
  html = replaceToken(html, '{{MM}}', mm);
  html = replaceToken(html, '{{PDF_DOCUMENT_TITLE}}', getPlanPdfFilename(monthKey, areaId));
  html = replaceToken(html, '{{AREA_RELEASE_NAME}}', areaMeta.releaseNameJa);
  html = replaceToken(html, '{{SVN_PATH_SEGMENT}}', areaMeta.svnPathSegment);
  html = replaceToken(html, '{{開発工数総計}}', fmtNum(totalDevelopment));
  html = replaceToken(html, '{{見積工数総計}}', fmtNum(totalEstimate));
  html = replaceToken(html, '{{TC開始予定日}}', first.tcStartDate || '');
  html = replaceToken(html, '{{TC設計書完了予定日}}', tcDesign);
  html = replaceToken(html, '{{TC実施完了予定日}}', tcExec);
  html = replaceToken(html, '{{TC設計書完了予定日+1}}', addDays(tcDesign, 1));
  html = replaceToken(html, '{{TC設計書完了予定日+2}}', addDays(tcDesign, 2));
  html = replaceToken(html, '{{TC実施完了予定日+1}}', addDays(tcExec, 1));
  html = replaceToken(html, '{{TC実施完了予定日+2}}', addDays(tcExec, 2));
  html = replaceToken(html, '{{案件名}}', safeHtml(first.projectName || ''));
  html = replaceToken(html, '{{開発工数}}', safeHtml(first.developmentEffort || ''));
  html = replaceToken(html, '{{見積総}}', safeHtml(first.estimateTotal || ''));
  html = replaceToken(html, '{{実績総}}', safeHtml(first.actualTotal || ''));
  html = html.replace(/\{\{案件名\}\}\}/g, safeHtml(first.projectName || ''));
  return html;
}

type ReportBug = {
  id: string;
  no: string;
  bugDesc: string;
  judgment: string;
  status: string;
  priority: string;
  reproSteps: string;
  expectedResult: string;
  actualResult: string;
  remarks: string;
  execDate: string;
  assignee: string;
  browserVersion: string;
};

function reportDateShort(v: string): string {
  return v ? v.slice(0, 10) : '-';
}

// NG説明欄に埋め込む、案件の関連バグ (折りたたみ)。印刷時はCSSで全展開。
// childMap: バグ子ページHTML(画像はbase64埋め込み済み)を No/詳細スクリーンショットとして表示。
function renderCaseBugsHtml(bugs: ReportBug[], childMap?: Record<string, string>): string {
  const cards = bugs
    .map((b) => {
      const childHtml = childMap?.[b.id] ?? '';
      const shots = childHtml.trim()
        ? `<div class="bug-shots"><div class="bk">詳細スクリーンショット</div><div class="bug-shots-body">${childHtml}</div></div>`
        : '';
      return `
      <details class="bug-card">
        <summary>
          <span class="bug-card-no">${safeHtml(b.no || '-')}</span>
          <span class="bug-card-desc">${safeHtml(b.bugDesc || '-')}</span>
          <span class="bug-card-tags">${b.judgment ? `<span class="bpill j">${safeHtml(b.judgment)}</span>` : ''}${b.status ? `<span class="bpill s">${safeHtml(b.status)}</span>` : ''}${b.priority ? `<span class="bpill p">${safeHtml(b.priority)}</span>` : ''}</span>
        </summary>
        <div class="bug-card-body">
          <div class="bcell"><span class="bk">再現ステップ</span><span class="bv">${safeHtml(b.reproSteps || '-')}</span></div>
          <div class="bgrid">
            <div class="bcell"><span class="bk">期待結果</span><span class="bv">${safeHtml(b.expectedResult || '-')}</span></div>
            <div class="bcell"><span class="bk">実際結果</span><span class="bv">${safeHtml(b.actualResult || '-')}</span></div>
          </div>
          <div class="bcell"><span class="bk">確認結果</span><span class="bv">${safeHtml(b.remarks || '-')}</span></div>
          <div class="bmeta">実施日: ${safeHtml(reportDateShort(b.execDate))}　実施者: ${safeHtml(b.assignee || '-')}　ブラウザ: ${safeHtml(b.browserVersion || '-')}</div>
          ${shots}
        </div>
      </details>`;
    })
    .join('\n');
  return `<div class="case-bugs">${cards}</div>`;
}

// テスト結論(サマリ) を BUG から自動生成 (結果報告(BUG付き)専用)。
// 案件ごとに 関連バグ有無で【OK】/【不具合あり】、優先度別(P0〜P3)件数は実在するもののみ列挙。
const SUMMARY_PRIORITY_DESC: Record<string, string> = {
  P3: '低（文字・表示系の問題。お客様のご利用に軽微な影響がある。）',
  P2: '中（機能が仕様・期待と一致しないが、ご利用には影響しない。）',
  P1: '高（機能が仕様・期待と一致せず、お客様のご利用に影響がある。）',
  P0: '最優先（機能が仕様・期待と著しく乖離しており、かつシステムへの影響が大きい。）',
};
const SUMMARY_PRIORITY_ORDER = ['P3', 'P2', 'P1', 'P0'];

// 「予定通り完了」「遅延完了」はどちらも完了扱い（概要・ガント等の表示用。結果報告は isReportCompleted を使う）
function isCompletedStatus(status?: string): boolean {
  return status === '予定通り完了' || status === '遅延完了';
}

// 結果報告の完了判定は Notion「状態」の Complete グループに従う（案件管理画面と同じ status-options API）
const STATUS_GROUP_COMPLETE = 'Complete';
// API 取得失敗・グループ未取得時の既定値（Notion の Complete グループと同じ並び）
const DEFAULT_REPORT_COMPLETE_STATUSES = ['予定通り完了', '遅延完了', '停止中', 'テスト実施不要'];

async function fetchReportCompleteStatuses(): Promise<Set<string>> {
  try {
    const r = await fetch('/api/case-management/status-options');
    if (r.ok) {
      const d = await r.json();
      const complete: string[] = d?.groups?.[STATUS_GROUP_COMPLETE] ?? [];
      if (complete.length > 0) return new Set(complete);
    }
  } catch {
    // 既定値で続行
  }
  return new Set(DEFAULT_REPORT_COMPLETE_STATUSES);
}

function isReportCompleted(status: string | undefined, completeStatuses: Set<string>): boolean {
  return completeStatuses.has(status?.trim() ?? '');
}

function getStatusBadgeHtml(status: string | undefined, completeStatuses: Set<string>): string {
  const s = status?.trim() ?? '';
  if (isReportCompleted(s, completeStatuses)) {
    if (s === '予定通り完了') return '';
    if (s === '遅延完了') {
      return ' <span style="background:#fef3c7;color:#b45309;font-size:11px;font-weight:600;padding:1px 8px;border-radius:9999px;margin-left:6px;">遅延完了</span>';
    }
    return ` <span style="background:#f3f4f6;color:#4b5563;font-size:11px;font-weight:600;padding:1px 8px;border-radius:9999px;margin-left:6px;">${safeHtml(s)}</span>`;
  }
  return ' <span style="background:#fef3c7;color:#b45309;font-size:11px;font-weight:600;padding:1px 8px;border-radius:9999px;margin-left:6px;">実施中</span>';
}

function buildBugSummaryHtml(completedItems: ProgressItem[], bugsByCase: Map<string, ReportBug[]>): string {
  const lines: string[] = [];
  for (const item of completedItems) {
    const n = bugsByCase.get(item.id)?.length ?? 0;
    const tag = n > 0 ? '【不具合あり】' : '【OK】';
    lines.push(`<div>${tag}案件名：${safeHtml(item.projectName || '-')}</div>`);
  }
  const priCount = new Map<string, number>();
  for (const bugs of bugsByCase.values()) {
    for (const b of bugs) {
      const p = (b.priority || '').trim();
      if (p) priCount.set(p, (priCount.get(p) ?? 0) + 1);
    }
  }
  const priLines: string[] = [];
  for (const p of SUMMARY_PRIORITY_ORDER) {
    const c = priCount.get(p) ?? 0;
    if (c > 0) {
      priLines.push(`<div>${p}：${c}件</div>`);
      priLines.push(`<div>優先度 ${SUMMARY_PRIORITY_DESC[p]}</div>`);
    }
  }
  if (priLines.length > 0) {
    lines.push('<div><br></div>');
    lines.push(...priLines);
  }
  return lines.join('\n');
}

function buildResultReportHtml(
  template: string,
  selectedItems: ProgressItem[],
  monthKey: string,
  areaId: AreaId,
  versions: EnvVersions,
  completeStatuses: Set<string>,
  bugsByCase?: Map<string, ReportBug[]>,
  bugChildMap?: Record<string, string>
): string {
  if (selectedItems.length === 0) return template;

  const completedItems = selectedItems.filter(item => isReportCompleted(item.status, completeStatuses));
  const inProgressItems = selectedItems.filter(item => !isReportCompleted(item.status, completeStatuses));

  const first = selectedItems[0];
  const yyyy = monthKey.slice(0, 4);
  const mm = monthKey.slice(4, 6);
  const areaMeta = AREA_DOC_META[areaId];
  const tcDesign = first.tcDesignCompleteDate || '';
  const tcExec = first.tcExecutionCompleteDate || '';

  const totalTestCount = completedItems.reduce((sum, item) => sum + parseNumber(item.testTotalCount), 0);
  const totalBugCount = completedItems.reduce((sum, item) => sum + parseNumber(item.bugCount), 0);
  const totalUnexpectedNgCount = completedItems.reduce((sum, item) => sum + parseNumber(item.unexpectedNgCount), 0);
  const totalBlockedCount = completedItems.reduce((sum, item) => sum + parseNumber(item.testBlockedCount), 0);
  const totalPendingCount = completedItems.reduce((sum, item) => sum + parseNumber(item.pendingConfirmCount), 0);
  const totalEstimateEffort = completedItems.reduce((sum, item) => sum + parseNumber(item.estimateTotal), 0);
  const totalActualEffort = completedItems.reduce((sum, item) => sum + parseNumber(item.actualTotal), 0);
  const totalEffortDiff = parseFloat((totalActualEffort - totalEstimateEffort).toFixed(2));
  const totalEstimateEffortStr = fmtNum(totalEstimateEffort);
  const totalActualEffortStr = fmtNum(totalActualEffort);

  const projectListHtml = selectedItems
    .map((item) => {
      const badge = getStatusBadgeHtml(item.status, completeStatuses);
      return `<li>${safeHtml(item.projectName || '-')}${badge}</li>`;
    })
    .join('\n');

  const resultCardsHtml = completedItems
    .map((item) => {
      const testTotal = parseNumber(item.testTotalCount);
      const bug = parseNumber(item.bugCount);
      const blocked = parseNumber(item.testBlockedCount);
      const pending = parseNumber(item.pendingConfirmCount);
      const unexpectedNg = parseNumber(item.unexpectedNgCount);
      const pass = Math.max(0, testTotal - bug - blocked - pending);

      // stats-row 直下に条件付き説明行を追加（案件名ヘッダーなし）
      const explainRows: string[] = [];
      if (bug > 0 || unexpectedNg > 0) {
        const caseBugs = bugsByCase?.get(item.id) ?? [];
        const ngRight = caseBugs.length > 0
          ? renderCaseBugsHtml(caseBugs, bugChildMap)
          : `<div class="editable-note" contenteditable="true">ここにNGの詳細説明を記入してください。</div>`;
        explainRows.push(`
          <div class="supplement-item">
            <div class="supplement-label">NG説明</div>
            ${ngRight}
          </div>`);
      }
      if (blocked > 0) {
        explainRows.push(`
          <div class="supplement-item">
            <div class="supplement-label">テスト不可説明</div>
            <div class="editable-note" contenteditable="true">ここにテスト不可の理由・影響を記入してください。</div>
          </div>`);
      }
      if (pending > 0) {
        explainRows.push(`
          <div class="supplement-item">
            <div class="supplement-label">判断不可/想定外説明</div>
            <div class="editable-note" contenteditable="true">ここに判断不可/想定外事項の内容と対応方針を記入してください。</div>
          </div>`);
      }
      const explainHtml = explainRows.length > 0
        ? `<div class="supplement-items" style="border-top:1px solid #e2e8f0;">${explainRows.join('')}</div>`
        : '';

      return `
      <div class="task-block">
        <div class="task-header">${safeHtml(item.projectName || '-')}</div>
        <div class="stats-row">
          <div class="stat-item"><span class="stat-label">テスト総件数</span><span class="stat-number">${testTotal}</span></div>
          <div class="stat-item"><span class="stat-label">テストOK</span><span class="stat-number ok-badge">${pass}</span></div>
          <div class="stat-item"><span class="stat-label">テスト不可</span><span class="stat-number pending-badge">${blocked}</span></div>
          <div class="stat-item"><span class="stat-label">テストNG</span><span class="stat-number ng-badge">${bug}</span></div>
          <div class="stat-item"><span class="stat-label">想定外NG数</span><span class="stat-number ng-badge">${unexpectedNg}</span></div>
          <div class="stat-item"><span class="stat-label">判断不可/想定外</span><span class="stat-number pending-badge">${pending}</span></div>
        </div>
        ${explainHtml}
      </div>`;
    })
    .join('\n');

  const effortProjectBlocksHtml = selectedItems
    .map((item) => {
      const isCompleted = isReportCompleted(item.status, completeStatuses);
      const estimate = parseNumber(item.estimateTotal);
      const actual = parseNumber(item.actualTotal);
      const diff = parseFloat((actual - estimate).toFixed(2));
      const badge = getStatusBadgeHtml(item.status, completeStatuses);
      const actualCell = isCompleted ? fmtNum(actual) : '';

      const effortNoteRow = isCompleted && diff > 2
        ? `<tr><th style="color:#b91c1c;">工数差分説明</th><td contenteditable="true" style="color:#b91c1c;min-width:200px;">差分が${fmtNum(diff)}人日を超えています。理由を記入してください。</td></tr>`
        : '';

      return `
      <div class="effort-project-block">
        <div class="effort-project-title">${safeHtml(item.projectName || '-')}${badge}</div>
        <table class="effort-project-table">
          <tbody>
            <tr><th>開発工数</th><td>${safeHtml(item.developmentEffort || '0')}</td></tr>
            <tr><th>見積工数</th><td>${fmtNum(estimate)}</td></tr>
            <tr><th>実績工数</th><td>${actualCell}</td></tr>
            ${effortNoteRow}
          </tbody>
        </table>
      </div>`;
    })
    .join('\n');

  const reportConclusion = bugsByCase
    ? buildBugSummaryHtml(completedItems, bugsByCase)
    : totalBugCount + totalUnexpectedNgCount + totalBlockedCount + totalPendingCount > 0
      ? '一部の案件でテスト不可・NG・判断不可/想定外が存在します。詳細は案件別結果をご確認ください。'
      : '全案件で重大な問題は確認されませんでした。';
  const isActualOverEstimate = totalActualEffort > totalEstimateEffort;
  const totalEffortDiffLabel = totalEffortDiff > 0 ? `+${fmtNum(totalEffortDiff)}` : fmtNum(totalEffortDiff);

  let html = template;
  html = replaceToken(html, '{{REPORT_DOCUMENT_TITLE}}', getReportPdfFilename(monthKey, areaId));
  html = replaceToken(html, '{{Today}}', formatToday());
  html = replaceToken(html, '{{YYYY}}', yyyy);
  html = replaceToken(html, '{{MM}}', mm);
  html = replaceToken(html, '{{AREA_RELEASE_NAME}}', areaMeta.releaseNameJa);
  html = replaceToken(html, '{{PROJECT_LIST}}', projectListHtml);
  html = replaceToken(html, '{{TEST_ENVIRONMENT_BLOCK}}', getDefaultTestEnvironmentHtml(areaId, versions));
  html = replaceToken(html, '{{TC開始予定日}}', first.tcStartDate || '');
  html = replaceToken(html, '{{TC設計書完了予定日}}', tcDesign);
  html = replaceToken(html, '{{TC実施完了予定日}}', tcExec);
  html = replaceToken(html, '{{TC設計書完了予定日+1}}', addDays(tcDesign, 1));
  html = replaceToken(html, '{{TC設計書完了予定日+2}}', addDays(tcDesign, 2));
  html = replaceToken(html, '{{TC実施完了予定日+1}}', addDays(tcExec, 1));
  html = replaceToken(html, '{{TC実施完了予定日+2}}', addDays(tcExec, 2));
  html = replaceToken(html, '{{TEST_TOTAL_COUNT}}', String(totalTestCount));
  html = replaceToken(html, '{{BUG_COUNT}}', String(totalBugCount));
  html = replaceToken(html, '{{UNEXPECTED_NG_COUNT}}', String(totalUnexpectedNgCount));
  html = replaceToken(html, '{{TEST_BLOCKED_COUNT}}', String(totalBlockedCount));
  html = replaceToken(html, '{{PENDING_CONFIRM_COUNT}}', String(totalPendingCount));
  html = replaceToken(html, '{{ESTIMATE_TOTAL_EFFORT}}', totalEstimateEffortStr);
  html = replaceToken(html, '{{ACTUAL_TOTAL_EFFORT}}', totalActualEffortStr);
  html = replaceToken(html, '{{TOTAL_EFFORT_DIFF}}', totalEffortDiffLabel);
  html = replaceToken(
    html,
    '{{ACTUAL_EFFORT_EXTRA_CLASS}}',
    isActualOverEstimate ? ' effort-overrun' : ''
  );
  html = replaceToken(html, '{{EFFORT_PROJECT_BLOCKS}}', effortProjectBlocksHtml);
  html = replaceToken(html, '{{RESULT_CARDS}}', resultCardsHtml);
  html = replaceToken(html, '{{REPORT_CONCLUSION}}', reportConclusion);
  return html;
}

// ---- HTML 保存履歴 (Notion 后端持久化) ----

type HtmlHistory = {
  id: string;
  type: 'plan' | 'report';
  areaId: string;
  monthKey: string;
  title: string;
  htmlContent?: string; // 列表接口不返回；预览/打印前按需懒加载
  savedAt: string;
};

// 旧版本本地存储 key，仅用于一次性迁移到后端
const LEGACY_HISTORY_STORAGE_KEY = 'testcenter-html-history';

function loadLegacyLocalHistory(): HtmlHistory[] {
  try {
    const raw = localStorage.getItem(LEGACY_HISTORY_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as HtmlHistory[]) : [];
  } catch {
    return [];
  }
}

function clearLegacyLocalHistory(): void {
  try { localStorage.removeItem(LEGACY_HISTORY_STORAGE_KEY); } catch { /* ignore */ }
}

async function apiFetchHistory(): Promise<HtmlHistory[]> {
  const res = await fetch('/api/test-center/history');
  if (!res.ok) throw new Error(`Failed to load history (${res.status})`);
  const data = await res.json();
  return (data.items ?? []) as HtmlHistory[];
}

async function apiFetchHistoryEntry(id: string): Promise<HtmlHistory> {
  const res = await fetch(`/api/test-center/history/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`Failed to load entry (${res.status})`);
  return (await res.json()) as HtmlHistory;
}

async function apiCreateHistory(entry: HtmlHistory): Promise<void> {
  const res = await fetch('/api/test-center/history', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  });
  if (!res.ok) {
    // 413: レポートが大きすぎ(画像多数)て履歴保存できない
    if (res.status === 413) throw new Error('PAYLOAD_TOO_LARGE');
    throw new Error(`Failed to save history (${res.status})`);
  }
}

async function apiDeleteHistory(id: string): Promise<void> {
  const res = await fetch(`/api/test-center/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Failed to delete history (${res.status})`);
}

function newEntryId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function KpiInline({ label, value, suffix }: { label: string; value: number; suffix?: string }) {
  return (
    <div className="flex flex-col items-end leading-tight">
      <span className="text-[11px] text-neutral-500">{label}</span>
      <span className="text-base font-bold text-neutral-900">
        {value.toLocaleString()}{suffix ? <span className="text-xs font-normal text-neutral-500 ml-0.5">{suffix}</span> : null}
      </span>
    </div>
  );
}

function DashboardCard({ title, iconColor, badge, children, onClick, actionHint }: { title: string; iconColor: string; badge?: string; children: ReactNode; onClick?: () => void; actionHint?: string }) {
  return (
    <section
      onClick={onClick}
      className={`bg-white border border-neutral-200 rounded-xl p-4 shadow-sm ${onClick ? 'cursor-pointer hover:border-neutral-300 hover:shadow-md transition-all' : ''}`}
    >
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <span className={`w-2 h-2 rounded-sm ${iconColor}`} />
          <h3 className="text-sm font-semibold text-neutral-800">{title}</h3>
        </div>
        {actionHint ? (
          <span className="text-[11px] text-blue-500 font-medium">{actionHint}</span>
        ) : (
          badge && <span className="text-[11px] text-neutral-400 font-medium">{badge}</span>
        )}
      </div>
      {children}
    </section>
  );
}

const STATUS_PALETTE: Record<string, string> = {
  '完了': '#10b981',
  '進行中': '#3b82f6',
  'ブロック': '#ef4444',
  '未開始': '#cbd5e1',
};

function getStatusColor(status: string, fallbackIdx: number): string {
  if (STATUS_PALETTE[status]) return STATUS_PALETTE[status];
  const fallback = ['#a855f7', '#f59e0b', '#14b8a6', '#f43f5e', '#64748b'];
  return fallback[fallbackIdx % fallback.length];
}

function StatusDonut({ data, noDataLabel, caseLabel }: { data: { status: string; count: number }[]; noDataLabel: string; caseLabel: string }) {
  const total = data.reduce((sum, row) => sum + row.count, 0);
  if (total === 0) {
    return <p className="text-xs text-neutral-400 py-10 text-center">{noDataLabel}</p>;
  }
  return (
    <div className="flex items-center gap-3">
      <div className="relative w-28 h-28 flex-shrink-0">
        <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0}>
          <PieChart>
            <Pie
              data={data}
              dataKey="count"
              nameKey="status"
              innerRadius={36}
              outerRadius={52}
              paddingAngle={2}
              startAngle={90}
              endAngle={-270}
              isAnimationActive={false}
            >
              {data.map((row, idx) => (
                <Cell key={row.status} fill={getStatusColor(row.status, idx)} />
              ))}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span className="text-lg font-bold text-neutral-900 leading-none">{total}</span>
          <span className="text-[10px] text-neutral-400 mt-0.5">{caseLabel}</span>
        </div>
      </div>
      <div className="flex-1 space-y-1.5 text-xs">
        {data.map((row, idx) => (
          <div key={row.status} className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: getStatusColor(row.status, idx) }} />
            <span className="text-neutral-600 flex-1 truncate">{row.status}</span>
            <span className="font-semibold text-neutral-800">{row.count}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Gantt Chart View ──

type GanttViewProps = {
  lang: Lang;
  onBack: () => void;
  onHome: () => void;
  fetchArea: (id: AreaId, refresh?: boolean) => Promise<ProgressItem[]>;
  filterYear: number;
  initialMonth?: number;
};

function parseDate(s: string): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function fmtShortDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function isWeekend(d: Date): boolean {
  const day = d.getDay();
  return day === 0 || day === 6;
}

type BarMode = 'both' | 'plan' | 'actual';

type GanttRow = ProgressItem & { _areaId: AreaId; _areaLabel: string };

const DAY_WIDTH = 28;

function GanttView({ lang, onBack, onHome, fetchArea, filterYear, initialMonth }: GanttViewProps) {
  const [allItems, setAllItems] = useState<GanttRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const t = useMemo(() => createT(lang), [lang]);

  const [fMonthFrom, setFMonthFrom] = useState<number>(1);
  const [fMonthTo, setFMonthTo] = useState<number>(12);
  const [fStatuses, setFStatuses] = useState<Set<string> | 'all'>('all');
  const [fAreas, setFAreas] = useState<Set<string> | 'all'>('all');
  const [showFilters, setShowFilters] = useState(true);
  const [barMode, setBarMode] = useState<BarMode>('both');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [containerWidth, setContainerWidth] = useState(0);

  const loadAll = useCallback(async (refresh: boolean) => {
    const results: GanttRow[] = [];
    await Promise.all(AREAS.map(async (area) => {
      try {
        const fetched = await fetchArea(area.id, refresh);
        const label = area.title[lang].replace(/エリア$|区域$/, '');
        for (const it of fetched) results.push({ ...it, _areaId: area.id, _areaLabel: label });
      } catch { /* ignore */ }
    }));
    return results;
  }, [fetchArea, lang]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      const data = await loadAll(true);
      if (!cancelled) { setAllItems(data); setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [loadAll]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    const data = await loadAll(false);
    setAllItems(data);
    setRefreshing(false);
  }, [loadAll]);

  const statusOptions = useMemo(() => {
    const set = new Set<string>();
    for (const it of allItems) { if (it.status) set.add(it.status); }
    return Array.from(set).sort();
  }, [allItems]);

  const areaOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: { id: string; label: string }[] = [];
    for (const it of allItems) {
      if (!seen.has(it._areaId)) { seen.add(it._areaId); list.push({ id: it._areaId, label: it._areaLabel }); }
    }
    return list;
  }, [allItems]);

  useEffect(() => {
    if (statusOptions.length > 0 && fStatuses === 'all') {
      setFStatuses(new Set(statusOptions));
    }
  }, [statusOptions]);

  useEffect(() => {
    if (areaOptions.length > 0 && fAreas === 'all') {
      setFAreas(new Set(areaOptions.map(a => a.id)));
    }
  }, [areaOptions]);

  const filtered = useMemo(() => {
    return allItems.filter((it) => {
      const mk = toMonthKey(it.month);
      if (!mk) return false;
      const y = parseInt(mk.slice(0, 4), 10);
      const m = parseInt(mk.slice(4), 10);
      if (y !== filterYear) return false;
      if (m < fMonthFrom || m > fMonthTo) return false;
      if (fStatuses !== 'all' && !fStatuses.has(it.status)) return false;
      if (fAreas !== 'all' && !fAreas.has(it._areaId)) return false;
      return true;
    });
  }, [allItems, filterYear, fMonthFrom, fMonthTo, fStatuses, fAreas]);

  const grouped = useMemo(() => {
    const map = new Map<string, { areaId: AreaId; label: string; items: GanttRow[] }>();
    for (const it of filtered) {
      let group = map.get(it._areaId);
      if (!group) { group = { areaId: it._areaId, label: it._areaLabel, items: [] }; map.set(it._areaId, group); }
      group.items.push(it);
    }
    return Array.from(map.values());
  }, [filtered]);

  const { minDate, maxDate, totalDays } = useMemo(() => {
    const allDates: Date[] = [];
    for (const it of filtered) {
      for (const f of [it.tcStartDate, it.tcDesignCompleteDate, it.tcExecutionCompleteDate, it.actualStartDate, it.actualDesignCompleteDate, it.actualExecutionCompleteDate]) {
        const d = parseDate(f);
        if (d) allDates.push(d);
      }
    }
    if (allDates.length === 0) {
      const now = new Date();
      return { minDate: now, maxDate: new Date(now.getTime() + 30 * 86400000), totalDays: 30 };
    }
    const sorted = allDates.sort((a, b) => a.getTime() - b.getTime());
    const mn = new Date(sorted[0].getFullYear(), sorted[0].getMonth(), sorted[0].getDate());
    mn.setDate(mn.getDate() - 2);
    const mx = new Date(sorted[sorted.length - 1].getFullYear(), sorted[sorted.length - 1].getMonth(), sorted[sorted.length - 1].getDate());
    mx.setDate(mx.getDate() + 3);
    const days = Math.ceil((mx.getTime() - mn.getTime()) / 86400000);
    return { minDate: mn, maxDate: mx, totalDays: Math.max(days, 7) };
  }, [filtered]);

  const ganttTotalWidth = totalDays * DAY_WIDTH;

  const dayToX = useCallback((d: Date) => {
    const diff = (d.getTime() - minDate.getTime()) / 86400000;
    return diff * DAY_WIDTH;
  }, [minDate]);

  const allDays = useMemo(() => {
    const days: Date[] = [];
    const cur = new Date(minDate);
    for (let i = 0; i < totalDays; i++) {
      days.push(new Date(cur));
      cur.setDate(cur.getDate() + 1);
    }
    return days;
  }, [minDate, totalDays]);

  const monthBands = useMemo(() => {
    const bands: { label: string; startX: number; width: number }[] = [];
    let i = 0;
    while (i < allDays.length) {
      const d = allDays[i];
      const month = d.getMonth();
      const label = `${d.getMonth() + 1}月`;
      const startX = i * DAY_WIDTH;
      let count = 0;
      while (i < allDays.length && allDays[i].getMonth() === month) { count++; i++; }
      bands.push({ label, startX, width: count * DAY_WIDTH });
    }
    return bands;
  }, [allDays]);

  const renderSegments = (startStr: string, midStr: string, endStr: string, color1: string, color2: string, labelPrefix: string) => {
    const s = parseDate(startStr);
    const m = parseDate(midStr);
    const e = parseDate(endStr);
    if (!s && !m && !e) return null;
    const segments: ReactNode[] = [];
    const effectiveEnd = e || m || s;
    const effectiveStart = s || m || e;
    if (effectiveStart && effectiveEnd) {
      if (m) {
        const left = dayToX(effectiveStart);
        const right = dayToX(m);
        if (right > left) {
          segments.push(
            <div key="design" className="absolute h-[7px] rounded-l-sm" style={{ left: `${left}px`, width: `${Math.max(right - left, 4)}px`, backgroundColor: color1 }} title={`${labelPrefix}(設計): ${fmtShortDate(effectiveStart)} ~ ${fmtShortDate(m)}`} />
          );
        }
        if (e) {
          const left2 = dayToX(m);
          const right2 = dayToX(e);
          if (right2 > left2) {
            segments.push(
              <div key="exec" className="absolute h-[7px] rounded-r-sm" style={{ left: `${left2}px`, width: `${Math.max(right2 - left2, 4)}px`, backgroundColor: color2 }} title={`${labelPrefix}(実施): ${fmtShortDate(m)} ~ ${fmtShortDate(e)}`} />
            );
          }
        }
      } else {
        const left = dayToX(effectiveStart);
        const right = dayToX(effectiveEnd);
        if (right > left || (s && e)) {
          segments.push(
            <div key="full" className="absolute h-[7px] rounded-sm" style={{ left: `${left}px`, width: `${Math.max(right - left, 4)}px`, backgroundColor: color2 }} title={`${labelPrefix}: ${fmtShortDate(effectiveStart)} ~ ${fmtShortDate(effectiveEnd)}`} />
          );
        }
      }
    }
    return segments.length > 0 ? segments : null;
  };

  const todayX = dayToX(new Date());
  const monthNums = Array.from({ length: 12 }, (_, i) => i + 1);
  const selectClass = 'px-2 py-1 text-xs border border-neutral-200 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-blue-400 hover:border-neutral-300 transition-colors';

  const toggleGroup = (areaId: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(areaId)) next.delete(areaId); else next.add(areaId);
      return next;
    });
  };

  const toggleStatus = (s: string) => {
    setFStatuses(prev => {
      const set = prev === 'all' ? new Set(statusOptions) : new Set(prev);
      if (set.has(s)) set.delete(s); else set.add(s);
      return set;
    });
  };

  const toggleArea = (id: string) => {
    setFAreas(prev => {
      const set = prev === 'all' ? new Set(areaOptions.map(a => a.id)) : new Set(prev);
      if (set.has(id)) set.delete(id); else set.add(id);
      return set;
    });
  };

  const isAllStatuses = fStatuses === 'all' || (fStatuses instanceof Set && fStatuses.size === statusOptions.length);
  const isAllAreas = fAreas === 'all' || (fAreas instanceof Set && fAreas.size === areaOptions.length);

  useEffect(() => {
    if (!loading && scrollRef.current && initialMonth) {
      const targetDate = new Date(filterYear, initialMonth - 1, 1);
      const x = dayToX(targetDate);
      scrollRef.current.scrollLeft = Math.max(0, x - 40);
    }
  }, [loading, initialMonth, filterYear, dayToX]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handleScroll = () => { setScrollLeft(el.scrollLeft); };
    const obs = new ResizeObserver(() => { setContainerWidth(el.clientWidth); });
    el.addEventListener('scroll', handleScroll, { passive: true });
    obs.observe(el);
    setContainerWidth(el.clientWidth);
    return () => { el.removeEventListener('scroll', handleScroll); obs.disconnect(); };
  }, [loading]);

  const sliderMax = Math.max(0, ganttTotalWidth - containerWidth);
  const handleSliderChange = (e: { target: { value: string } }) => {
    const v = Number(e.target.value);
    if (scrollRef.current) scrollRef.current.scrollLeft = v;
  };

  const showPlan = barMode === 'both' || barMode === 'plan';
  const showActual = barMode === 'both' || barMode === 'actual';

  const LEFT_W = 240 + 72;

  return (
    <div className="space-y-4">
      {/* Breadcrumb */}
      <nav className="flex items-center gap-2 text-sm">
        <button type="button" onClick={onHome} className="text-neutral-500 hover:text-neutral-900 hover:underline transition-colors">ホーム</button>
        <span className="text-neutral-400">{'>>'}</span>
        <button type="button" onClick={onBack} className="text-neutral-500 hover:text-neutral-900 hover:underline transition-colors">TestCenter</button>
        <span className="text-neutral-400">{'>>'}</span>
        <span className="text-neutral-900 font-medium">案件スケジュール</span>
      </nav>

      {/* Title bar */}
      <div className="flex items-end justify-between">
        <div className="flex items-baseline gap-3">
          <h2 className="text-2xl font-bold text-neutral-900">案件スケジュール</h2>
          <span className="text-sm text-neutral-400 tabular-nums">{filtered.length}件</span>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setShowFilters((v) => !v)} className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg border transition-colors ${showFilters ? 'bg-neutral-900 border-neutral-900 text-white' : 'bg-white border-neutral-200 text-neutral-600 hover:bg-neutral-50'}`}>
            <SlidersHorizontal size={14} />フィルター
          </button>
          <button type="button" onClick={handleRefresh} disabled={refreshing} className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg border border-neutral-200 bg-white text-neutral-600 hover:bg-neutral-50 disabled:opacity-50 transition-colors">
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />更新
          </button>
        </div>
      </div>

      {/* Filters */}
      {showFilters && (
        <div className="bg-white border border-neutral-200 rounded-xl shadow-sm px-4 py-3 space-y-3">
          {/* Row 1: month range + bar mode */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-neutral-600">
            <label className="flex items-center gap-1.5">
              <Calendar size={13} className="text-neutral-400" />
              <span className="text-neutral-500 font-medium">月:</span>
              <select className={selectClass} value={fMonthFrom} onChange={(e) => setFMonthFrom(Number(e.target.value))}>
                {monthNums.map((m) => <option key={m} value={m}>{m}月</option>)}
              </select>
              <span className="text-neutral-400">~</span>
              <select className={selectClass} value={fMonthTo} onChange={(e) => setFMonthTo(Number(e.target.value))}>
                {monthNums.map((m) => <option key={m} value={m}>{m}月</option>)}
              </select>
            </label>
            <div className="flex items-center gap-1.5">
              <span className="text-neutral-500 font-medium">表示:</span>
              <div className="flex rounded-lg border border-neutral-200 overflow-hidden">
                {([['both', '予定と実績'], ['plan', '予定'], ['actual', '実績']] as [BarMode, string][]).map(([mode, label]) => (
                  <button key={mode} type="button" onClick={() => setBarMode(mode)} className={`px-2.5 py-1 text-xs transition-colors ${barMode === mode ? 'bg-neutral-900 text-white' : 'bg-white text-neutral-500 hover:bg-neutral-50'}`}>{label}</button>
                ))}
              </div>
            </div>
            <button type="button" onClick={() => { setFMonthFrom(1); setFMonthTo(12); setFStatuses(new Set(statusOptions)); setFAreas(new Set(areaOptions.map(a => a.id))); setBarMode('both'); }} className="ml-auto text-xs text-neutral-500 hover:text-neutral-700 transition-colors">
              リセット
            </button>
          </div>
          {/* Row 2: status multi-select */}
          <div className="flex items-center gap-2 text-xs border-t border-neutral-100 pt-3">
            <span className="text-neutral-500 font-medium shrink-0">ステータス:</span>
            <button type="button" onClick={() => setFStatuses(isAllStatuses ? new Set() : new Set(statusOptions))} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${isAllStatuses ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 bg-white text-neutral-500 hover:bg-neutral-50'}`}>すべて</button>
            {statusOptions.map(s => {
              const on = fStatuses === 'all' || fStatuses.has(s);
              return <button key={s} type="button" onClick={() => toggleStatus(s)} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${on ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 bg-white text-neutral-500 hover:bg-neutral-50'}`}>{s}</button>;
            })}
          </div>
          {/* Row 3: area multi-select */}
          <div className="flex items-center gap-2 text-xs border-t border-neutral-100 pt-3 flex-wrap">
            <span className="text-neutral-500 font-medium shrink-0">システム:</span>
            <button type="button" onClick={() => setFAreas(isAllAreas ? new Set() : new Set(areaOptions.map(a => a.id)))} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${isAllAreas ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 bg-white text-neutral-500 hover:bg-neutral-50'}`}>すべて</button>
            {areaOptions.map(a => {
              const on = fAreas === 'all' || fAreas.has(a.id);
              return <button key={a.id} type="button" onClick={() => toggleArea(a.id)} className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${on ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 bg-white text-neutral-500 hover:bg-neutral-50'}`}>{a.label}</button>;
            })}
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-20"><Loader2 className="animate-spin text-neutral-400" size={28} /></div>
      ) : filtered.length === 0 ? (
        <p className="text-neutral-400 text-center py-16">{t('noData')}</p>
      ) : (
        <div className="border border-neutral-200 rounded-xl overflow-hidden bg-white shadow-sm">
          {/* Legend */}
          <div className="flex items-center gap-5 px-4 py-2 border-b border-neutral-200 bg-neutral-50/80 text-[11px] text-neutral-500">
            {showPlan && <div className="flex items-center gap-1.5"><div className="w-3 h-[7px] rounded-sm" style={{ backgroundColor: '#bfdbfe' }} /><div className="w-3 h-[7px] rounded-sm" style={{ backgroundColor: '#3b82f6' }} /><span>予定(設計/実施)</span></div>}
            {showActual && <div className="flex items-center gap-1.5"><div className="w-3 h-[7px] rounded-sm" style={{ backgroundColor: '#bbf7d0' }} /><div className="w-3 h-[7px] rounded-sm" style={{ backgroundColor: '#16a34a' }} /><span>実績(設計/実施)</span></div>}
            <div className="flex items-center gap-1.5"><div className="w-0.5 h-3 bg-red-500 rounded-full" /><span>今日</span></div>
            <div className="flex items-center gap-1.5"><div className="w-3 h-3 rounded-sm bg-neutral-100 border border-neutral-200" /><span>土日</span></div>
          </div>

          <div className="flex">
            {/* Left fixed panel */}
            <div className="shrink-0" style={{ width: `${LEFT_W}px` }}>
              {/* Header */}
              <div className="flex border-b border-neutral-200 bg-neutral-50/60" style={{ height: '44px' }}>
                <div className="w-60 shrink-0 px-4 border-r border-neutral-200 text-xs font-medium text-neutral-500 flex items-end pb-2">案件名</div>
                <div className="w-[72px] shrink-0 px-2 border-r border-neutral-200 text-xs font-medium text-neutral-500 text-right flex items-end justify-end pb-2">工数</div>
              </div>
              {/* Rows */}
              {grouped.map((group) => (
                <div key={group.areaId}>
                  <div
                    className="flex items-center gap-2 px-4 py-2 bg-neutral-100/80 border-b border-neutral-200 border-l-[3px] border-l-neutral-400 cursor-pointer hover:bg-neutral-200/60 select-none"
                    onClick={() => toggleGroup(group.areaId)}
                  >
                    <ChevronDown size={14} className={`text-neutral-400 transition-transform ${collapsedGroups.has(group.areaId) ? '-rotate-90' : ''}`} />
                    <span className="text-[13px] font-bold text-neutral-700">{group.label}</span>
                    <span className="text-xs text-neutral-400 tabular-nums">{group.items.length}件</span>
                  </div>
                  {!collapsedGroups.has(group.areaId) && group.items.map((it, idx) => {
                    const rowH = barMode === 'both' ? 44 : 22;
                    return (
                      <div key={it.id} className={`flex border-b border-neutral-100 ${idx % 2 === 0 ? 'bg-white' : 'bg-neutral-50/40'}`} style={{ height: `${rowH}px` }}>
                        <div className="w-60 shrink-0 px-4 border-r border-neutral-100 text-[13px] text-neutral-800 font-medium truncate flex items-center" title={it.projectName}>
                          {it.projectName || '-'}
                        </div>
                        <div className="w-[72px] shrink-0 border-r border-neutral-100 flex flex-col justify-center">
                          {showPlan && <div className="px-2 py-0.5 text-[11px] text-blue-600 text-right tabular-nums">{fmtNum(parseNumber(it.estimateTotal))}</div>}
                          {showActual && <div className="px-2 py-0.5 text-[11px] text-emerald-600 text-right tabular-nums">{fmtNum(parseNumber(it.actualTotal))}</div>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>

            {/* Right scrollable gantt area */}
            <div className="flex-1 overflow-x-auto border-l border-neutral-200" ref={scrollRef} style={{ scrollbarWidth: 'none' }}>
              <div style={{ width: `${ganttTotalWidth}px`, minWidth: `${ganttTotalWidth}px` }}>
                {/* Timeline header */}
                <div className="relative border-b border-neutral-200 bg-neutral-50/60" style={{ height: '44px' }}>
                  {/* Month bands */}
                  {monthBands.map((band, i) => (
                    <div
                      key={`mb${i}`}
                      className={`absolute top-0 h-[22px] flex items-center justify-center text-[11px] font-medium text-neutral-600 border-r border-neutral-200 ${i % 2 === 0 ? 'bg-neutral-100/60' : 'bg-transparent'}`}
                      style={{ left: `${band.startX}px`, width: `${band.width}px` }}
                    >
                      {band.label}
                    </div>
                  ))}
                  {/* Day numbers */}
                  {allDays.map((d, i) => (
                    <span key={`dn${i}`} className={`absolute text-[10px] ${d.getDate() === 1 ? 'text-neutral-600 font-medium' : isWeekend(d) ? 'text-neutral-300' : 'text-neutral-400'}`} style={{ left: `${i * DAY_WIDTH + DAY_WIDTH / 2}px`, transform: 'translateX(-50%)', top: '25px' }}>{d.getDate()}</span>
                  ))}
                </div>

                {/* Data rows */}
                {grouped.map((group) => (
                  <div key={group.areaId}>
                    {/* Group header spacer */}
                    <div className="border-b border-neutral-200 bg-neutral-100/80" style={{ height: '34px' }} />
                    {!collapsedGroups.has(group.areaId) && group.items.map((it, idx) => {
                      const rowH = barMode === 'both' ? 44 : 22;
                      return (
                        <div key={it.id} className={`relative border-b border-neutral-100 hover:bg-blue-50/30 transition-colors ${idx % 2 === 0 ? 'bg-white' : 'bg-neutral-50/40'}`} style={{ height: `${rowH}px` }}>
                          {/* Weekend bands */}
                          {allDays.map((d, di) => isWeekend(d) ? (
                            <div key={`we${di}`} className="absolute top-0 bottom-0 bg-neutral-100/50" style={{ left: `${di * DAY_WIDTH}px`, width: `${DAY_WIDTH}px` }} />
                          ) : null)}
                          {/* Day grid lines */}
                          {allDays.map((d, di) => (
                            <div key={`gl${di}`} className={`absolute top-0 bottom-0 ${d.getDate() === 1 ? 'border-l border-neutral-200' : 'border-l border-neutral-100/60'}`} style={{ left: `${di * DAY_WIDTH}px` }} />
                          ))}
                          {/* Today line */}
                          {todayX >= 0 && todayX <= ganttTotalWidth && (
                            <div className="absolute top-0 bottom-0 z-10" style={{ left: `${todayX}px` }}>
                              <div className="absolute top-0 bottom-0 w-[2px] bg-red-500/80 -translate-x-1/2" />
                            </div>
                          )}
                          {/* Bars */}
                          {showPlan && (
                            <div className="relative flex items-center" style={{ height: '22px' }}>
                              {renderSegments(it.tcStartDate, it.tcDesignCompleteDate, it.tcExecutionCompleteDate, '#bfdbfe', '#3b82f6', '予定') || <span className="text-[10px] text-neutral-300 pl-1">-</span>}
                            </div>
                          )}
                          {showActual && (
                            <div className="relative flex items-center" style={{ height: '22px' }}>
                              {renderSegments(it.actualStartDate, it.actualDesignCompleteDate, it.actualExecutionCompleteDate, '#bbf7d0', '#16a34a', '実績') || <span className="text-[10px] text-neutral-300 pl-1">-</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Scroll slider */}
          {sliderMax > 0 && (
            <div className="px-4 py-2 border-t border-neutral-200 bg-neutral-50/80 flex items-center gap-3">
              <span className="text-[10px] text-neutral-400 shrink-0">スクロール</span>
              <input type="range" min={0} max={sliderMax} value={scrollLeft} onChange={handleSliderChange} className="flex-1 h-1.5 accent-neutral-400 cursor-pointer" style={{ marginLeft: `${LEFT_W}px` }} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const AREAS = [
  {
    id: 'jmotto' as AreaId,
    title: { zh: 'jmotto区域', ja: 'jmottoエリア' },
    description: { zh: '用于 jmotto 相关测试项的统一管理。', ja: 'jmotto関連テスト項目の統一管理。' },
    icon: <School className="text-blue-600" size={22} />
  },
  {
    id: 'univ' as AreaId,
    title: { zh: 'UNIV区域', ja: 'UNIVエリア' },
    description: { zh: '用于 UNIV 相关测试项的统一管理。', ja: 'UNIV関連テスト項目の統一管理。' },
    icon: <Landmark className="text-violet-600" size={22} />
  },
  {
    id: 'credit' as AreaId,
    title: { zh: '企業信用情報区域', ja: '企業信用情報エリア' },
    description: { zh: '用于企業信用情報测试任务的统一管理。', ja: '企業信用情報関連テスト項目の統一管理。' },
    icon: <Building2 className="text-amber-600" size={22} />
  },
  {
    id: 'overseas' as AreaId,
    title: { zh: '海外調書区域', ja: '海外調書エリア' },
    description: { zh: '用于海外調書测试任务的统一管理。', ja: '海外調書関連テスト項目の統一管理。' },
    icon: <Globe2 className="text-emerald-600" size={22} />
  },
  {
    id: 'jmotto-app' as AreaId,
    title: { zh: 'jmottoアプリ区域', ja: 'jmottoアプリエリア' },
    description: { zh: 'jmottoアプリ相关测试项的统一管理。', ja: 'jmottoアプリ関連のテスト項目を統一管理する。' },
    icon: <Smartphone className="text-blue-500" size={22} />
  },
  {
    id: 'univ-app' as AreaId,
    title: { zh: 'Univアプリ区域', ja: 'Univアプリエリア' },
    description: { zh: 'Univアプリ相关测试项的统一管理。', ja: 'Univアプリ関連のテスト項目を統一管理する。' },
    icon: <Smartphone className="text-violet-500" size={22} />
  },
  {
    id: 'univ-contents' as AreaId,
    title: { zh: 'UnivContents区域', ja: 'UnivContentsエリア' },
    description: { zh: 'UnivContents相关测试项的统一管理。', ja: 'UnivContents関連のテスト項目を統一管理する。' },
    icon: <BookOpen className="text-teal-600" size={22} />
  },
  {
    id: 'nayose' as AreaId,
    title: { zh: '名寄せアプリ区域', ja: '名寄せアプリエリア' },
    description: { zh: '名寄せアプリ相关测试项的统一管理。', ja: '名寄せアプリ関連のテスト項目を統一管理する。' },
    icon: <Users className="text-orange-500" size={22} />
  },
  {
    id: 'gyoshu' as AreaId,
    title: { zh: '業種別区域', ja: '業種別エリア' },
    description: { zh: '業種別審査ノート相关测试项的统一管理。', ja: '業種別審査ノート関連のテスト項目を統一管理する。' },
    icon: <Briefcase className="text-rose-500" size={22} />
  },
  {
    id: 'ros' as AreaId,
    title: { zh: '与信ROS区域', ja: '与信ROSエリア' },
    description: { zh: '与信ROS相关测试项的统一管理。', ja: '与信ROS関連のテスト項目を統一管理する。' },
    icon: <FileText className="text-cyan-600" size={22} />
  },
  {
    id: 'meikancho' as AreaId,
    title: { zh: '名館長クラウド区域', ja: '名館長クラウドエリア' },
    description: { zh: '名館長クラウド相关测试项的统一管理。', ja: '名館長クラウド関連のテスト項目を統一管理する。' },
    icon: <Cloud className="text-sky-600" size={22} />
  },
  {
    id: 'credit-asp' as AreaId,
    title: { zh: '与信ASP区域', ja: '与信ASPエリア' },
    description: { zh: '与信ASP相关测试项的统一管理。', ja: '与信ASP関連のテスト項目を統一管理する。' },
    icon: <FileText className="text-indigo-600" size={22} />
  },
  {
    id: 'cmdb' as AreaId,
    title: { zh: 'CMDB区域', ja: 'CMDBエリア' },
    description: { zh: 'CMDB相关测试项的统一管理。', ja: 'CMDB関連のテスト項目を統一管理する。' },
    icon: <Database className="text-slate-600" size={22} />
  },
];

export default function TestCenter({ onBack }: TestCenterProps) {
  const [subRoute, setSubRoute] = useSubRoute();
  const VALID_AREA_IDS = new Set<string>(['jmotto', 'univ', 'credit', 'overseas', 'jmotto-app', 'univ-app', 'univ-contents', 'nayose', 'gyoshu', 'ros', 'meikancho', 'credit-asp', 'cmdb']);
  const selectedAreaId: AreaId | null = VALID_AREA_IDS.has(subRoute[0]) ? (subRoute[0] as AreaId) : null;
  const caseStatsOpen = subRoute[0] === 'case-stats';
  const bugListOpen = subRoute[0] === 'bugs';
  const ganttOpen = subRoute[0] === 'gantt';
  const areaDetailView: 'summary' | 'detail' | 'history' = (subRoute[1] === 'detail' || subRoute[1] === 'history') ? subRoute[1] : 'summary';

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<ProgressItem[]>([]);
  const [envVersions, setEnvVersions] = useState<EnvVersions>(DEFAULT_ENV_VERSIONS);
  const [activeMonthTab, setActiveMonthTab] = useState<string>('');
  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>({});
  const [planHtml, setPlanHtml] = useState('');
  const [planOpen, setPlanOpen] = useState(false);
  const planPreviewIframeRef = useRef<HTMLIFrameElement>(null);
  const reportPreviewIframeRef = useRef<HTMLIFrameElement>(null);
  const historyPreviewIframeRef = useRef<HTMLIFrameElement>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [templateHtml, setTemplateHtml] = useState('');
  const [creatingPlan, setCreatingPlan] = useState(false);
  const [reportHtml, setReportHtml] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportTemplateHtml, setReportTemplateHtml] = useState('');
  const [creatingReport, setCreatingReport] = useState(false);
  const [creatingReportBugs, setCreatingReportBugs] = useState(false);
  const [resultDraftMap, setResultDraftMap] = useState<Record<string, ResultDraft>>({});
  const [savingResultMap, setSavingResultMap] = useState<Record<string, boolean>>({});
  const [resultSaveNoticeMap, setResultSaveNoticeMap] = useState<Record<string, SaveNotice>>({});
  const [resultEditingId, setResultEditingId] = useState<string | null>(null);
  // 案件行展开状态: 展示 7 输入项 (Test総件数/NG数/Test不可/確認中/想定外NG数/日本側case数/日本側NG数)
  const [expandedInputsMap, setExpandedInputsMap] = useState<Record<string, boolean>>({});
  const toggleInputsExpand = (id: string) => setExpandedInputsMap((prev) => ({ ...prev, [id]: !prev[id] }));
  const [htmlHistory, setHtmlHistory] = useState<HtmlHistory[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyShowAll, setHistoryShowAll] = useState(false);
  const [historyPreviewId, setHistoryPreviewId] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [migrating, setMigrating] = useState(false);
  // 仅在挂载时检查一次本地是否还有旧履历（迁移按钮的可见条件）
  const [hasLegacyHistory, setHasLegacyHistory] = useState<boolean>(() => loadLegacyLocalHistory().length > 0);
  const initialOverview = useMemo(() => loadOverviewCache(), []);
  const [overviewItems, setOverviewItems] = useState<OverviewItem[]>(initialOverview?.items ?? []);
  const [overviewUpdatedAt, setOverviewUpdatedAt] = useState<number | null>(initialOverview?.updatedAt ?? null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [areaAlerts, setAreaAlerts] = useState<Map<string, { overdue: number; risk: number }>>(new Map());
  const [bugChartItems, setBugChartItems] = useState<{ judgment: string; month: string }[]>([]);
  const [kpiTargets, setKpiTargets] = useState<{ first: { label: string; value: string }[]; second: { label: string; value: string }[] }>({ first: [], second: [] });
  useEffect(() => {
    let alive = true;
    fetch('/api/config/kpi-targets')
      .then((res) => (res.ok ? res.json() : null))
      .then((d) => { if (alive && d) setKpiTargets({ first: d.first ?? [], second: d.second ?? [] }); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const initialAreaUpdatedAtMap = useMemo<Record<string, number>>(() => {
    const map: Record<string, number> = {};
    const allAreaIds: AreaId[] = ['jmotto', 'univ', 'credit', 'overseas', 'jmotto-app', 'univ-app', 'univ-contents', 'nayose', 'gyoshu', 'ros', 'meikancho', 'credit-asp', 'cmdb'];
    for (const id of allAreaIds) {
      const cache = loadAreaCache(id);
      if (cache) map[id] = cache.updatedAt;
    }
    return map;
  }, []);
  const [areaUpdatedAtMap, setAreaUpdatedAtMap] = useState<Record<string, number>>(initialAreaUpdatedAtMap);
  const [filterYear, setFilterYear] = useState<number>(() => new Date().getFullYear());
  const [filterMonth, setFilterMonth] = useState<'all' | number>(() => new Date().getMonth() + 1);
  const [noteCounts, setNoteCounts] = useState<Record<string, { qa: number; note: number; issue: number }>>({});
  const [tcMemberOptions, setTcMemberOptions] = useState<string[]>([]);
  const loadNoteCounts = useCallback(() => {
    fetch('/api/notes/counts')
      .then((r) => r.json())
      .then((d) => { if (d.counts) setNoteCounts(d.counts); })
      .catch(() => {});
  }, []);
  useEffect(() => {
    loadNoteCounts();
    fetch('/api/case-management/member-options')
      .then((r) => r.ok ? r.json() : { members: [] })
      .then((d) => setTcMemberOptions(d.members ?? []))
      .catch(() => {});
  }, [loadNoteCounts]);
  // 日本語固定（言語切替は廃止）
  const lang: Lang = 'ja';
  const [bugListInitialMonth, setBugListInitialMonth] = useState('');
  const t = useMemo(() => createT(lang), [lang]);
  const [areaYear, setAreaYear] = useState<number>(() => new Date().getFullYear());
  const [areaMonth, setAreaMonth] = useState<number>(() => new Date().getMonth() + 1);
  const setAreaDetailView = (v: 'summary' | 'detail' | 'history') => setSubRoute(v === 'summary' ? [selectedAreaId!] : [selectedAreaId!, v]);
  const targetMonthKeys = useMemo(() => {
    const m = String(areaMonth).padStart(2, '0');
    return [`${areaYear}${m}`];
  }, [areaYear, areaMonth]);
  const targetMonthKeySet = useMemo(() => new Set(targetMonthKeys), [targetMonthKeys]);

  // 結果報告の左側に表示する：このエリアの最新の計画資料HTML
  const latestPlanEntry = useMemo(
    () => htmlHistory.find((e) => e.type === 'plan' && e.areaId === selectedAreaId) ?? null,
    [htmlHistory, selectedAreaId]
  );

  // 履歴の HTML 本体を必要なタイミングで懶加载
  useEffect(() => {
    if (latestPlanEntry && latestPlanEntry.htmlContent === undefined) {
      ensureHistoryBody(latestPlanEntry.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestPlanEntry?.id]);

  useEffect(() => {
    if (historyPreviewId) {
      ensureHistoryBody(historyPreviewId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyPreviewId]);

  // 履歴モーダル用フィルタ済みリスト
  const filteredHistory = useMemo(
    () => (historyShowAll || !selectedAreaId)
      ? htmlHistory
      : htmlHistory.filter((e) => e.areaId === selectedAreaId),
    [htmlHistory, historyShowAll, selectedAreaId]
  );

  const selectedArea = useMemo(
    () => AREAS.find((area) => area.id === selectedAreaId) ?? null,
    [selectedAreaId]
  );
  const isAreaSelected = !!selectedAreaId;

  // 報告資料の環境バージョン (Chrome / iOS / Android) とテストURLを Notion から取得。
  // 失敗時は既定値のまま (report が欠けないよう state は初期値を維持)。
  const fetchEnvVersions = useCallback(async () => {
    try {
      const res = await fetch('/api/config/env-versions');
      if (!res.ok) return;
      const data = await res.json();
      setEnvVersions({
        chrome: data.chrome || DEFAULT_ENV_VERSIONS.chrome,
        IOS: data.IOS || DEFAULT_ENV_VERSIONS.IOS,
        Android: data.Android || DEFAULT_ENV_VERSIONS.Android,
        testUrls: data.testUrls && typeof data.testUrls === 'object' ? data.testUrls : undefined,
      });
    } catch {
      // 既定値を維持
    }
  }, []);

  useEffect(() => {
    fetchEnvVersions();
  }, [fetchEnvVersions]);

  const fetchAreaFromNotion = async (areaId: AreaId, refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/test-center?area=${areaId}${refresh ? '&refresh=true' : ''}`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || t('fetchFailed'));
      }
      const data = (await response.json()) as ApiResponse;
      const fetchedItems = data.items ?? [];
      const updatedAt = Date.now();
      setItems(fetchedItems);
      saveAreaCache(areaId, { items: fetchedItems, updatedAt });
      setAreaUpdatedAtMap((prev) => ({ ...prev, [areaId]: updatedAt }));
    } catch (err) {
      const message = err instanceof Error ? err.message : t('fetchFailed');
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  // 現在 items に読み込み済みのエリア。URL直接オープン・F5・戻る/進む時の自動読込判定に使う
  const loadedAreaRef = useRef<AreaId | null>(null);

  const loadAreaData = async (areaId: AreaId, syncRoute = true) => {
    loadedAreaRef.current = areaId;
    // URL起点の読込では detail/history などのサブパスを保持するため route を書き換えない
    if (syncRoute) setSubRoute([areaId]);
    setError(null);
    setItems([]);
    setActiveMonthTab('');
    setCheckedMap({});
    setPlanError(null);
    setReportError(null);
    setResultDraftMap({});
    setSavingResultMap({});
    setResultSaveNoticeMap({});

    const cache = loadAreaCache(areaId);
    if (cache) {
      setItems(cache.items);
      // 缓存里的 updatedAt 已经在 initialAreaUpdatedAtMap 里，无需再同步
      return;
    }

    await fetchAreaFromNotion(areaId);
  };

  // カードクリック以外 (URL直接オープン・F5・戻る/進む) でエリアに入った場合もデータを読み込む
  useEffect(() => {
    if (!selectedAreaId) {
      loadedAreaRef.current = null;
      return;
    }
    if (loadedAreaRef.current === selectedAreaId) return;
    void loadAreaData(selectedAreaId, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAreaId]);

  const jumpToCase = async (areaId: string, _caseId: string) => {
    if (!AREAS.some((a) => a.id === areaId)) return;
    await loadAreaData(areaId as AreaId);
  };

  const reloadAreaData = async () => {
    if (!selectedAreaId) return;
    setResultDraftMap({});
    await Promise.all([fetchAreaFromNotion(selectedAreaId, true), fetchEnvVersions()]);
  };

  const renderField = (label: string, value: string) => (
    <div className="space-y-1">
      <p className="text-[11px] tracking-wider uppercase text-neutral-400 font-semibold">{label}</p>
      <p className="text-sm text-neutral-700 break-all">{value || '-'}</p>
    </div>
  );

  const monthGroups = useMemo(() => {
    if (!selectedAreaId) return [];
    const grouped = new Map<string, ProgressItem[]>();

    for (const item of items) {
      const key = toMonthKey(item.month);
      if (!targetMonthKeySet.has(key)) continue;
      const existing = grouped.get(key) ?? [];
      existing.push(item);
      grouped.set(key, existing);
    }

    return Array.from(grouped.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, groupItems]) => ({
      month,
      items: groupItems,
    }));
  }, [items, selectedAreaId, targetMonthKeySet]);

  const currentItems = useMemo(() => {
    if (monthGroups.length === 0) {
      return items.filter((item) => targetMonthKeySet.has(toMonthKey(item.month)));
    }

    const currentMonth = activeMonthTab || monthGroups[0].month;
    return monthGroups.find((group) => group.month === currentMonth)?.items ?? [];
  }, [activeMonthTab, items, monthGroups, targetMonthKeySet]);

  // 詳細画面のリマインド (選択中の月の案件が対象)。完了判定は Notion「状態」の Complete グループ
  const [completeStatuses, setCompleteStatuses] = useState<Set<string>>(new Set());
  const [detailReminder, setDetailReminder] = useState<ReminderKey | null>(null);
  useEffect(() => {
    fetchReportCompleteStatuses().then(setCompleteStatuses);
  }, []);
  useEffect(() => {
    setDetailReminder(null);
  }, [selectedAreaId, activeMonthTab]);
  const detailReminders = useMemo(() => {
    const d = new Date();
    const todayYmd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return classifyReminders(currentItems, completeStatuses, todayYmd);
  }, [currentItems, completeStatuses]);
  const detailItems = useMemo(() => {
    if (!detailReminder) return currentItems;
    const ids = new Set(detailReminders[detailReminder]);
    return currentItems.filter((i) => ids.has(i.id));
  }, [currentItems, detailReminder, detailReminders]);

  useEffect(() => {
    if (currentItems.length === 0) return;
    setCheckedMap((prev) => {
      const next: Record<string, boolean> = {};
      for (const item of currentItems) {
        next[item.id] = prev[item.id] ?? true;
      }
      return next;
    });
  }, [currentItems]);

  const fetchBugChartData = async (refresh = false) => {
    try {
      const res = await fetch(`/api/test-center/bugs${refresh ? '?refresh=true' : ''}`);
      if (res.ok) {
        const data = await res.json();
        const items: { judgment: string; month: string }[] = (data.items ?? []).map((b: any) => ({ judgment: b.judgment ?? '', month: b.month ?? '' }));
        setBugChartItems(items);
      }
    } catch { /* */ }
  };

  const fetchAlerts = async () => {
    try {
      const res = await fetch('/api/test-center/alerts');
      if (!res.ok) return;
      const data = await res.json();
      const allAlerts = [...(data.design ?? []), ...(data.execution ?? [])];
      const map = new Map<string, { overdue: number; risk: number }>();
      for (const a of allAlerts) {
        const areaId = a.areaId;
        if (!areaId) continue;
        let slot = map.get(areaId);
        if (!slot) { slot = { overdue: 0, risk: 0 }; map.set(areaId, slot); }
        if (a.level === 'overdue') slot.overdue++;
        else if (a.level === 'today' || a.level === 'soon') slot.risk++;
      }
      setAreaAlerts(map);
    } catch {}
  };

  const fetchOverview = async (refresh = false) => {
    setOverviewLoading(true);
    setOverviewError(null);
    try {
      const [response] = await Promise.all([
        fetch(`/api/test-center/overview${refresh ? '?refresh=true' : ''}`),
        fetchBugChartData(refresh),
        fetchAlerts(),
      ]);
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.error || `${t('requestFailed')} (${response.status})`);
      }
      const data: { items: OverviewItem[] } = await response.json();
      const items = Array.isArray(data.items) ? data.items : [];
      const updatedAt = Date.now();
      setOverviewItems(items);
      setOverviewUpdatedAt(updatedAt);
      saveOverviewCache({ items, updatedAt });
    } catch (err) {
      setOverviewError((err as Error)?.message ?? t('overviewFetchFailed'));
    } finally {
      setOverviewLoading(false);
    }
  };

  useEffect(() => {
    // 首次进入：若 localStorage 已有缓存，直接用；否则才拉
    if (overviewUpdatedAt !== null) return;
    fetchOverview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 履歴：首次挂载时从后端拉取元数据列表
  const loadHistoryList = async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const items = await apiFetchHistory();
      setHtmlHistory(items);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    loadHistoryList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 履歴：懒加载某条记录的 HTML body（用于预览/打印/参考面板）
  const ensureHistoryBody = async (entryId: string) => {
    const target = htmlHistory.find((e) => e.id === entryId);
    if (!target || target.htmlContent !== undefined) return;
    try {
      const full = await apiFetchHistoryEntry(entryId);
      setHtmlHistory((prev) => prev.map((e) => (e.id === entryId ? { ...e, htmlContent: full.htmlContent ?? '' } : e)));
    } catch (err) {
      console.error('Failed to load history body:', err);
    }
  };

  // 履歴：把旧版本 localStorage 履历一次性上传到云端
  const handleMigrateLocalHistory = async () => {
    const legacy = loadLegacyLocalHistory();
    if (legacy.length === 0) {
      alert(t('migrateNothingToDo'));
      return;
    }
    setMigrating(true);
    try {
      for (const entry of legacy) {
        await apiCreateHistory({
          id: entry.id || newEntryId(),
          type: entry.type,
          areaId: entry.areaId,
          monthKey: entry.monthKey,
          title: entry.title,
          htmlContent: entry.htmlContent ?? '',
          savedAt: entry.savedAt || new Date().toISOString(),
        });
      }
      clearLegacyLocalHistory();
      setHasLegacyHistory(false);
      await loadHistoryList();
      alert(t('migrateSuccess'));
    } catch (err) {
      console.error('Migration failed:', err);
      alert(t('migrateFailed'));
    } finally {
      setMigrating(false);
    }
  };

  const availableYears = useMemo(() => {
    const years = new Set<number>();
    for (const item of overviewItems) {
      const key = toMonthKey(item.month);
      if (key) years.add(Number(key.slice(0, 4)));
    }
    years.add(new Date().getFullYear());
    return Array.from(years).sort((a, b) => b - a);
  }, [overviewItems]);

  const filteredOverview = useMemo(() => {
    return overviewItems.filter((item) => {
      const key = toMonthKey(item.month);
      if (!key) return false;
      const y = Number(key.slice(0, 4));
      const m = Number(key.slice(4, 6));
      if (y !== filterYear) return false;
      if (filterMonth !== 'all' && m !== filterMonth) return false;
      return true;
    });
  }, [overviewItems, filterYear, filterMonth]);

  const overviewKpi = useMemo(() => {
    const caseCount = filteredOverview.length;
    const bugTotal = filteredOverview.reduce((sum, item) => sum + parseNumber(item.bugCount), 0);
    const systemSet = new Set(filteredOverview.map((item) => item.areaId));
    const doneCount = filteredOverview.filter((item) => isCompletedStatus(item.status.trim())).length;
    const yearItems = overviewItems.filter((item) => {
      const key = toMonthKey(item.month);
      return key ? Number(key.slice(0, 4)) === filterYear : false;
    });
    const inProgressCount = yearItems.filter((item) => item.status.trim() === '進行中').length;
    const blockedCount = yearItems.filter((item) => item.status.trim() === 'ブロック').length;
    const doneRate = caseCount > 0 ? Math.round((doneCount / caseCount) * 100) : 0;
    return { caseCount, bugTotal, systemCount: systemSet.size, doneCount, inProgressCount, blockedCount, doneRate };
  }, [filteredOverview]);

  const kpiActuals = useMemo(() => {
    const now = new Date();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();
    const isFirst = curMonth >= 2 && curMonth <= 7;
    const halfMonths = new Set<string>();
    if (isFirst) {
      for (const m of [2, 3, 4, 5, 6, 7]) halfMonths.add(`${curYear}${String(m).padStart(2, '0')}`);
    } else {
      for (const m of [8, 9, 10, 11, 12]) halfMonths.add(`${curYear}${String(m).padStart(2, '0')}`);
      halfMonths.add(`${curYear + 1}01`);
    }
    let caseCount = 0, testSum = 0, ngSum = 0, unexpectedNgSum = 0, actualSum = 0, estimateSum = 0, japanNgSum = 0, tcNgSum = 0;
    for (const item of overviewItems) {
      const key = toMonthKey(item.month);
      if (!key || !halfMonths.has(key)) continue;
      caseCount++;
      testSum += parseNumber(item.testTotalCount);
      ngSum += parseNumber(item.bugCount);
      unexpectedNgSum += parseNumber(item.unexpectedNgCount ?? '');
      actualSum += parseNumber(item.actualTotal ?? '');
      estimateSum += parseNumber(item.estimateTotal ?? '');
      japanNgSum += parseNumber(item.japanNgCount ?? '');
      tcNgSum += parseNumber(item.tcNgCount ?? '');
    }
    const fmt = (v: number) => Number.isInteger(v) ? String(v) : v.toFixed(1);
    const leakDen = tcNgSum + japanNgSum;
    return new Map<string, string>([
      ['案件数(総)', String(caseCount)],
      ['総テスト件数', String(testSum)],
      ['総NG件数', String(ngSum)],
      ['NG率(総)', testSum > 0 ? (ngSum / testSum * 100).toFixed(1) + '%' : '-'],
      ['NG流出率(総)', leakDen > 0 ? (japanNgSum / leakDen * 100).toFixed(1) + '%' : '-'],
      ['想定外NG数(総)', String(unexpectedNgSum)],
      ['効率(総)', actualSum > 0 ? (testSum / actualSum).toFixed(2) : '-'],
      ['見積対実績差分', fmt(actualSum - estimateSum)],
    ]);
  }, [overviewItems]);

  const monthlyBugNgSeries = useMemo(() => {
    const bugBuckets = new Map<number, number>();
    const ngBuckets = new Map<number, number>();
    for (let m = 1; m <= 12; m++) { bugBuckets.set(m, 0); ngBuckets.set(m, 0); }
    for (const bug of bugChartItems) {
      if (bug.judgment === '確認OK') continue;
      const key = toMonthKey(bug.month);
      if (!key) continue;
      const y = Number(key.slice(0, 4));
      if (y !== filterYear) continue;
      const m = Number(key.slice(4, 6));
      bugBuckets.set(m, (bugBuckets.get(m) ?? 0) + 1);
    }
    for (const item of overviewItems) {
      const key = toMonthKey(item.month);
      if (!key) continue;
      const y = Number(key.slice(0, 4));
      if (y !== filterYear) continue;
      const m = Number(key.slice(4, 6));
      ngBuckets.set(m, (ngBuckets.get(m) ?? 0) + parseNumber(item.bugCount));
    }
    return Array.from({ length: 12 }, (_, i) => ({
      month: i + 1,
      bug: bugBuckets.get(i + 1) ?? 0,
      ng: ngBuckets.get(i + 1) ?? 0,
    }));
  }, [bugChartItems, overviewItems, filterYear]);

  const monthlyCaseSeries = useMemo(() => {
    const buckets = new Map<number, { total: number; done: number }>();
    for (let m = 1; m <= 12; m++) buckets.set(m, { total: 0, done: 0 });
    for (const item of overviewItems) {
      const key = toMonthKey(item.month);
      if (!key) continue;
      const y = Number(key.slice(0, 4));
      if (y !== filterYear) continue;
      const m = Number(key.slice(4, 6));
      const slot = buckets.get(m)!;
      slot.total += 1;
      if (isCompletedStatus(item.status.trim())) slot.done += 1;
    }
    return Array.from(buckets.entries()).map(([month, v]) => ({ month: `${month}月`, total: v.total, done: v.done }));
  }, [overviewItems, filterYear]);

  const statusDistribution = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of filteredOverview) {
      const status = (item.status || '未開始').trim() || '未開始';
      counts.set(status, (counts.get(status) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([status, count]) => ({ status, count }));
  }, [filteredOverview]);

  const areaStats = useMemo(() => {
    const map = new Map<AreaId, { caseCount: number; bugTotal: number; doneCount: number; series: number[]; bugSeries: number[] }>();
    for (const area of AREAS) {
      map.set(area.id, { caseCount: 0, bugTotal: 0, doneCount: 0, series: Array(12).fill(0), bugSeries: Array(12).fill(0) });
    }
    for (const item of overviewItems) {
      const key = toMonthKey(item.month);
      if (!key) continue;
      const y = Number(key.slice(0, 4));
      if (y !== filterYear) continue;
      const m = Number(key.slice(4, 6));
      const slot = map.get(item.areaId);
      if (!slot) continue;
      const bug = parseNumber(item.bugCount);
      if (filterMonth === 'all' || m === filterMonth) {
        slot.caseCount += 1;
        slot.bugTotal += bug;
        if (isCompletedStatus(item.status.trim())) slot.doneCount += 1;
      }
      slot.series[m - 1] += 1;
      slot.bugSeries[m - 1] += bug;
    }
    return map;
  }, [overviewItems, filterYear, filterMonth]);

  useEffect(() => {
    if (!isAreaSelected) return;
    setResultDraftMap((prev) => {
      const next = { ...prev };
      for (const item of currentItems) {
        if (!next[item.id]) {
          next[item.id] = {
            testTotalCount: item.testTotalCount || '',
            bugCount: item.bugCount || '',
            testBlockedCount: item.testBlockedCount || '',
            pendingConfirmCount: item.pendingConfirmCount || '',
            unexpectedNgCount: item.unexpectedNgCount || '',
            japanCaseCount: item.japanCaseCount || '',
            japanBugCount: item.japanBugCount || '',
          };
        }
      }
      return next;
    });
  }, [currentItems, isAreaSelected]);

  const selectedItems = useMemo(
    () => currentItems.filter((item) => checkedMap[item.id]),
    [checkedMap, currentItems]
  );
  const currentMonthKey = useMemo(() => {
    if (monthGroups.length > 0) {
      return activeMonthTab || monthGroups[0].month;
    }
    return targetMonthKeys[0];
  }, [activeMonthTab, monthGroups, targetMonthKeys]);

  // 履歴ボタンのバッジ件数：エリア + 月次で絞り込み（未選択時は全件）
  const historyBadgeCount = useMemo(() => {
    if (!selectedAreaId) return htmlHistory.length;
    return htmlHistory.filter(
      (e) => e.areaId === selectedAreaId && e.monthKey === currentMonthKey
    ).length;
  }, [htmlHistory, selectedAreaId, currentMonthKey]);

  const updateResultDraft = (itemId: string, key: keyof ResultDraft, value: string) => {
    setResultDraftMap((prev) => ({
      ...prev,
      [itemId]: {
        ...(prev[itemId] ?? {
          testTotalCount: '',
          bugCount: '',
          testBlockedCount: '',
          pendingConfirmCount: '',
          unexpectedNgCount: '',
          japanCaseCount: '',
          japanBugCount: '',
        }),
        [key]: value,
      },
    }));
    setResultSaveNoticeMap((prev) => {
      if (!prev[itemId]) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  };

  const getResultDraft = (item: ProgressItem): ResultDraft => ({
    testTotalCount: resultDraftMap[item.id]?.testTotalCount ?? item.testTotalCount ?? '',
    bugCount: resultDraftMap[item.id]?.bugCount ?? item.bugCount ?? '',
    testBlockedCount: resultDraftMap[item.id]?.testBlockedCount ?? item.testBlockedCount ?? '',
    pendingConfirmCount: resultDraftMap[item.id]?.pendingConfirmCount ?? item.pendingConfirmCount ?? '',
    unexpectedNgCount: resultDraftMap[item.id]?.unexpectedNgCount ?? item.unexpectedNgCount ?? '',
    japanCaseCount: resultDraftMap[item.id]?.japanCaseCount ?? item.japanCaseCount ?? '',
    japanBugCount: resultDraftMap[item.id]?.japanBugCount ?? item.japanBugCount ?? '',
  });

  const isResultReady = (item: ProgressItem): boolean => {
    const draft = getResultDraft(item);
    return (
      hasValue(draft.testTotalCount) &&
      hasValue(draft.bugCount) &&
      hasValue(draft.testBlockedCount) &&
      hasValue(draft.pendingConfirmCount)
    );
  };

  const handleSaveResultToNotion = async (item: ProgressItem) => {
    const draft = resultDraftMap[item.id] ?? {
      testTotalCount: item.testTotalCount || '',
      bugCount: item.bugCount || '',
      testBlockedCount: item.testBlockedCount || '',
      pendingConfirmCount: item.pendingConfirmCount || '',
      unexpectedNgCount: item.unexpectedNgCount || '',
      japanCaseCount: item.japanCaseCount || '',
      japanBugCount: item.japanBugCount || '',
    };

    setSavingResultMap((prev) => ({ ...prev, [item.id]: true }));
    setResultSaveNoticeMap((prev) => ({
      ...prev,
      [item.id]: { type: 'success', message: t('saving') },
    }));

    try {
      const response = await fetch('/api/test-center/results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: [
            {
              id: item.id,
              ...draft,
            },
          ],
        }),
      });
      const data = await response.json().catch(() => ({}));
      const result = Array.isArray(data.results) ? data.results[0] : null;
      if (!response.ok || !result?.success) {
        throw new Error(result?.error || data.error || t('saveToNotionFailed'));
      }

      setItems((prev) =>
        prev.map((row) =>
          row.id === item.id
            ? {
                ...row,
                ...draft,
              }
            : row
        )
      );
      setResultSaveNoticeMap((prev) => ({
        ...prev,
        [item.id]: { type: 'success', message: t('savedToNotion') },
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : t('saveToNotionFailed');
      setResultSaveNoticeMap((prev) => ({
        ...prev,
        [item.id]: { type: 'error', message },
      }));
    } finally {
      setSavingResultMap((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleCreatePlan = async () => {
    if (!selectedAreaId) return;
    if (selectedItems.length === 0) {
      setPlanError(t('planSelectRequired'));
      return;
    }

    setCreatingPlan(true);
    setPlanError(null);
    try {
      let template = templateHtml;
      if (!template) {
        const response = await fetch('/plan-template.html');
        if (!response.ok) throw new Error(t('templateReadFailed'));
        template = await response.text();
        setTemplateHtml(template);
      }

      const html = buildPlanHtml(template, selectedItems, currentMonthKey, selectedAreaId, envVersions);
      setPlanHtml(html);
      setPlanOpen(true);
    } catch (e) {
      const message = e instanceof Error ? e.message : t('planGenerateFailed');
      setPlanError(message);
    } finally {
      setCreatingPlan(false);
    }
  };

  const handleSavePdf = () => {
    if (!selectedAreaId) return;
    const iframe = planPreviewIframeRef.current;
    const liveRoot = iframe?.contentDocument?.documentElement;
    const htmlToPrint = liveRoot
      ? `<!DOCTYPE html>\n${liveRoot.outerHTML}`
      : planHtml;
    const newEntry: HtmlHistory = {
      id: newEntryId(),
      type: 'plan',
      areaId: selectedAreaId,
      monthKey: currentMonthKey,
      title: getPlanPdfFilename(currentMonthKey, selectedAreaId),
      htmlContent: htmlToPrint,
      savedAt: new Date().toISOString(),
    };
    setHtmlHistory((prev) => [newEntry, ...prev]);
    apiCreateHistory(newEntry).catch((err) => {
      console.error('Save plan history failed:', err);
      const msg = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE'
        ? t('historyTooLarge')
        : err instanceof Error ? err.message : 'Save failed';
      setPlanError(msg);
    });
    const previewWindow = window.open('', '_blank');
    if (!previewWindow) {
      setPlanError(t('popupBlocked'));
      return;
    }
    previewWindow.document.open();
    previewWindow.document.write(htmlToPrint);
    previewWindow.document.close();
    previewWindow.document.title = getPlanPdfFilename(currentMonthKey, selectedAreaId);
    previewWindow.focus();
    previewWindow.print();
  };

  const handleCreateReport = async () => {
    if (!selectedAreaId) return;
    if (selectedItems.length === 0) {
      setReportError(t('reportSelectRequired'));
      return;
    }

    setCreatingReport(true);
    setReportError(null);
    try {
      let template = reportTemplateHtml;
      if (!template) {
        const response = await fetch('/report-template.html');
        if (!response.ok) throw new Error(t('reportTemplateReadFailed'));
        template = await response.text();
        setReportTemplateHtml(template);
      }

      const completeStatuses = await fetchReportCompleteStatuses();
      const html = buildResultReportHtml(template, selectedItems, currentMonthKey, selectedAreaId, envVersions, completeStatuses);
      setReportHtml(html);
      setReportOpen(true);
    } catch (e) {
      const message = e instanceof Error ? e.message : t('reportGenerateFailed');
      setReportError(message);
    } finally {
      setCreatingReport(false);
    }
  };

  // 結果報告 + 関連バグ (選択案件ごとに by-case で取得し NG説明欄へ埋め込む)
  const handleCreateReportWithBugs = async () => {
    if (!selectedAreaId) return;
    if (selectedItems.length === 0) {
      setReportError(t('reportSelectRequired'));
      return;
    }
    setCreatingReportBugs(true);
    setReportError(null);
    try {
      let template = reportTemplateHtml;
      if (!template) {
        const response = await fetch('/report-template.html');
        if (!response.ok) throw new Error(t('reportTemplateReadFailed'));
        template = await response.text();
        setReportTemplateHtml(template);
      }
      const completeStatuses = await fetchReportCompleteStatuses();
      const completed = selectedItems.filter((it) => isReportCompleted(it.status, completeStatuses));
      const entries = await Promise.all(
        completed.map(async (it): Promise<[string, ReportBug[]]> => {
          try {
            const r = await fetch(`/api/test-center/bugs/by-case/${it.id}`);
            if (!r.ok) return [it.id, []];
            const d = await r.json();
            // 判定=確認OK かつ 状態=対応不要 のバグは報告に含めない
            const bugs = ((d.items ?? []) as ReportBug[]).filter(
              (b) => !(b.judgment === '確認OK' && b.status === '対応不要')
            );
            return [it.id, bugs];
          } catch {
            return [it.id, []];
          }
        })
      );
      const bugsByCase = new Map<string, ReportBug[]>(entries);
      // 各バグの子ページ(スクリーンショット等)を取得し、画像はbase64で埋め込む
      const bugIds = entries.flatMap(([, bugs]) => bugs.map((b) => b.id));
      let bugChildMap: Record<string, string> = {};
      if (bugIds.length > 0) {
        bugChildMap = await fetchBugChildrenMap(bugIds);
        await inlineChildImages(bugChildMap);
      }
      const html = buildResultReportHtml(template, selectedItems, currentMonthKey, selectedAreaId, envVersions, completeStatuses, bugsByCase, bugChildMap);
      setReportHtml(html);
      setReportOpen(true);
    } catch (e) {
      const message = e instanceof Error ? e.message : t('reportGenerateFailed');
      setReportError(message);
    } finally {
      setCreatingReportBugs(false);
    }
  };

  const handleSaveReportHtml = () => {
    if (!selectedAreaId) return;
    const iframe = reportPreviewIframeRef.current;
    const liveRoot = iframe?.contentDocument?.documentElement;
    const html = liveRoot ? `<!DOCTYPE html>\n${liveRoot.outerHTML}` : reportHtml;
    const filename = getReportPdfFilename(currentMonthKey, selectedAreaId).replace(/\.pdf$/, '.html');
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleSaveReportPdf = () => {
    if (!selectedAreaId) return;
    const iframe = reportPreviewIframeRef.current;
    const liveRoot = iframe?.contentDocument?.documentElement;
    const htmlToPrint = liveRoot
      ? `<!DOCTYPE html>\n${liveRoot.outerHTML}`
      : reportHtml;
    const newEntry: HtmlHistory = {
      id: newEntryId(),
      type: 'report',
      areaId: selectedAreaId,
      monthKey: currentMonthKey,
      title: getReportPdfFilename(currentMonthKey, selectedAreaId),
      htmlContent: htmlToPrint,
      savedAt: new Date().toISOString(),
    };
    setHtmlHistory((prev) => [newEntry, ...prev]);
    apiCreateHistory(newEntry).catch((err) => {
      console.error('Save report history failed:', err);
      const msg = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE'
        ? t('historyTooLarge')
        : err instanceof Error ? err.message : 'Save failed';
      setReportError(msg);
    });
    const previewWindow = window.open('', '_blank');
    if (!previewWindow) {
      setReportError(t('popupBlocked'));
      return;
    }
    previewWindow.document.open();
    previewWindow.document.write(htmlToPrint);
    previewWindow.document.close();
    previewWindow.document.title = getReportPdfFilename(currentMonthKey, selectedAreaId);
    previewWindow.focus();
    previewWindow.print();
  };

  const goToAreaList = () => {
    setSubRoute([]);
    setItems([]);
    setError(null);
    setActiveMonthTab('');
    setCheckedMap({});
    setPlanError(null);
    setReportError(null);
    setResultDraftMap({});
    setSavingResultMap({});
    setResultSaveNoticeMap({});
  };

  const breadcrumb = (
    <nav className="flex items-center gap-2 text-sm">
      <button
        type="button"
        onClick={onBack}
        className="text-neutral-500 hover:text-neutral-900 hover:underline transition-colors"
      >
        {t('home')}
      </button>
      <span className="text-neutral-400">{'>>'}</span>
      {selectedArea ? (
        <button
          type="button"
          onClick={goToAreaList}
          className="text-neutral-500 hover:text-neutral-900 hover:underline transition-colors"
        >
          TestCenter
        </button>
      ) : (
        <span className="text-neutral-900 font-medium">TestCenter</span>
      )}
      {selectedArea && (
        <>
          <span className="text-neutral-400">{'>>'}</span>
          <span className="text-neutral-900 font-medium">
            {selectedArea.title[lang].replace(/エリア$|区域$/, '')}
          </span>
        </>
      )}
    </nav>
  );

  if (caseStatsOpen) {
    return (
      <CaseStats
        lang={lang}
        onBack={() => setSubRoute([])}
        onHome={onBack}
        initialYear={filterYear}
        initialMonth={filterMonth}
      />
    );
  }

  if (bugListOpen) {
    return (
      <BugList
        lang={lang}
        onHome={onBack}
        onBack={() => { setSubRoute([]); setBugListInitialMonth(''); }}
        initialMonth={bugListInitialMonth}
      />
    );
  }

  if (ganttOpen) {
    return (
      <GanttView
        lang={lang}
        onBack={() => setSubRoute([])}
        onHome={onBack}
        fetchArea={async (id: AreaId, refresh?: boolean) => {
          const res = await fetch(`/api/test-center?area=${id}${refresh ? '&refresh=true' : ''}`);
          if (!res.ok) throw new Error('Failed to fetch');
          const data = (await res.json()) as ApiResponse;
          return data.items ?? [];
        }}
        filterYear={filterYear}
        initialMonth={typeof filterMonth === 'number' ? filterMonth : undefined}
      />
    );
  }

  return (
    <>
    <div className="space-y-6">
      {breadcrumb}

      <div className="flex items-stretch justify-between gap-4">
        <div className="flex flex-col justify-center">
          <h2 className="text-2xl font-bold text-neutral-900">
            {t('pageTitle')}
          </h2>
          <p className="text-neutral-500 mt-1">
            {selectedArea
                ? `${selectedArea.title[lang]} - ${t('progressList')}`
                : t('pageSubtitle')}
          </p>
        </div>
        {selectedAreaId && (
          <div className="bg-white border border-neutral-200 rounded-xl p-3 flex flex-col items-center justify-center gap-1.5 shrink-0 aspect-square">
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => { setAreaYear((y) => y - 1); setActiveMonthTab(''); }} className="p-0.5 rounded hover:bg-neutral-100 text-neutral-400 hover:text-neutral-600"><ArrowLeft size={12} /></button>
              <span className="text-xs font-bold text-neutral-700 w-10 text-center">{areaYear}</span>
              <button type="button" onClick={() => { setAreaYear((y) => y + 1); setActiveMonthTab(''); }} className="p-0.5 rounded hover:bg-neutral-100 text-neutral-400 hover:text-neutral-600"><ArrowRight size={12} /></button>
            </div>
            <div className="grid grid-cols-4 gap-1">
              {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => { setAreaMonth(m); setActiveMonthTab(''); }}
                  className={`w-6 h-6 rounded text-[11px] font-medium transition-colors ${
                    m === areaMonth
                      ? 'bg-neutral-900 text-white'
                      : 'text-neutral-500 hover:bg-neutral-100'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {selectedArea ? (
        <div className="space-y-4">
          {loading && (
            <div className="bg-white border border-neutral-200 rounded-xl p-8 flex items-center justify-center gap-2 text-neutral-500">
              <Loader2 size={18} className="animate-spin" />
              {t('loadingNotion')}
            </div>
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-red-600 flex items-center gap-2">
              <AlertCircle size={16} />
              <span className="text-sm">{error}</span>
            </div>
          )}

          {!loading && !error && items.length === 0 && (
            <div className="bg-white border border-neutral-200 rounded-xl p-8 text-sm text-neutral-500">
              {t('noMatchingData')}
            </div>
          )}

          {!loading && !error && items.length > 0 && (
            <div className="space-y-4">
              <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
                <div className="flex items-center gap-2">
                  <div className="bg-white border border-neutral-200 rounded-xl p-1 inline-flex gap-1">
                    {(['summary', 'detail', 'history'] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setAreaDetailView(v)}
                        className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                          areaDetailView === v
                            ? 'bg-neutral-900 text-white'
                            : 'text-neutral-500 hover:bg-neutral-100'
                        }`}
                      >
                        {v === 'summary' ? '概要' : v === 'detail' ? '詳細' : '履歴'}
                        {v === 'history' && historyBadgeCount > 0 && (
                          <span className="ml-1 inline-flex items-center justify-center rounded-full bg-white/20 text-[10px] font-bold w-4 h-4">
                            {historyBadgeCount > 9 ? '9+' : historyBadgeCount}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={reloadAreaData}
                    disabled={loading}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 text-sm text-neutral-600 hover:bg-neutral-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    title="Notionから最新データを再取得"
                  >
                    <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
                    {t('update')}
                  </button>
                  {areaUpdatedAtMap[selectedAreaId!] && (
                    <span className="text-[11px] text-neutral-400">{t('lastUpdated')} {formatUpdatedAt(areaUpdatedAtMap[selectedAreaId!])}</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCreatePlan}
                    disabled={creatingPlan || selectedItems.length === 0}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-neutral-900 text-white text-sm font-medium hover:bg-neutral-800 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors"
                  >
                    {creatingPlan ? <Loader2 size={16} className="animate-spin" /> : <FileText size={16} />}
                    {t('btnPlanDoc')}
                  </button>
                  <button
                    type="button"
                    onClick={handleCreateReport}
                    disabled={creatingReport || selectedItems.length === 0}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-500 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors"
                  >
                    {creatingReport ? <Loader2 size={16} className="animate-spin" /> : <FileText size={16} />}
                    {t('btnResultReport')}
                  </button>
                  <button
                    type="button"
                    onClick={handleCreateReportWithBugs}
                    disabled={creatingReportBugs || selectedItems.length === 0}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-rose-600 text-white text-sm font-medium hover:bg-rose-500 disabled:bg-neutral-200 disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors"
                  >
                    {creatingReportBugs ? <Loader2 size={16} className="animate-spin" /> : <FileText size={16} />}
                    {t('btnResultReportWithBug')}
                  </button>
                </div>
              </div>

              {planError && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-red-600 flex items-center gap-2">
                  <AlertCircle size={16} />
                  <span className="text-sm">{planError}</span>
                </div>
              )}

              {reportError && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-red-600 flex items-center gap-2">
                  <AlertCircle size={16} />
                  <span className="text-sm">{reportError}</span>
                </div>
              )}

              {areaDetailView === 'history' ? (
                <div className="space-y-3">
                  {selectedAreaId && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setHistoryShowAll((v) => !v)}
                        className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
                          historyShowAll
                            ? 'border-neutral-900 bg-neutral-900 text-white'
                            : 'border-neutral-300 text-neutral-600 hover:bg-neutral-50'
                        }`}
                      >
                        {historyShowAll ? t('btnAllAreasActive') : t('btnAllAreas')}
                      </button>
                      {hasLegacyHistory && (
                        <button
                          type="button"
                          onClick={handleMigrateLocalHistory}
                          disabled={migrating}
                          className="px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                        >
                          {migrating ? t('migrating') : t('migrateLocal')}
                        </button>
                      )}
                    </div>
                  )}
                  {historyLoading && htmlHistory.length === 0 ? (
                    <div className="bg-white border border-neutral-200 rounded-xl p-8 text-center text-neutral-400 text-sm">{t('historyLoading')}</div>
                  ) : historyError ? (
                    <div className="bg-white border border-neutral-200 rounded-xl p-8 text-center text-red-500 text-sm">{t('historyLoadError')}: {historyError}</div>
                  ) : filteredHistory.length === 0 ? (
                    <div className="bg-white border border-neutral-200 rounded-xl p-8 text-center text-neutral-400 text-sm">{htmlHistory.length === 0 ? t('historyEmpty') : t('historyAreaEmpty')}</div>
                  ) : (
                    filteredHistory.map((entry) => {
                      const entryArea = AREAS.find((a) => a.id === entry.areaId);
                      const entryAreaTitle = entryArea ? entryArea.title[lang] : entry.areaId;
                      return (
                        <div key={entry.id} className="bg-white border border-neutral-200 rounded-xl flex items-center gap-3 px-4 py-3 hover:bg-neutral-50">
                          <span className={`shrink-0 inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                            entry.type === 'plan'
                              ? 'bg-neutral-100 text-neutral-700 border border-neutral-300'
                              : 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                          }`}>
                            {entry.type === 'plan' ? t('historyTypePlan') : t('historyTypeReport')}
                          </span>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <p className="text-sm font-medium text-neutral-800 truncate">{entry.title}</p>
                              {historyShowAll && (
                                <span className="shrink-0 inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] bg-neutral-50 border border-neutral-200 text-neutral-500">
                                  {entryAreaTitle.replace(/エリア$|区域$/, '')}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-neutral-400 mt-0.5">
                              {new Date(entry.savedAt).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => { setHistoryPreviewId(entry.id); }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-neutral-200 text-xs text-neutral-600 hover:bg-neutral-100 transition-colors"
                            >
                              <Eye size={13} />
                              {t('btnPreview')}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setHtmlHistory((prev) => prev.filter((e) => e.id !== entry.id));
                                apiDeleteHistory(entry.id).catch((err) => console.error('Delete history failed:', err));
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-red-100 text-xs text-red-500 hover:bg-red-50 transition-colors"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : areaDetailView === 'summary' ? (<>
                <div className="bg-white border border-neutral-200 rounded-xl p-4">
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-center">
                    <div>
                      <p className="text-[11px] text-neutral-400 font-medium">案件数</p>
                      <p className="text-xl font-bold text-neutral-900">{currentItems.length}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-neutral-400 font-medium">テストケース数</p>
                      <p className="text-xl font-bold text-teal-600">{currentItems.reduce((s, i) => s + (parseFloat(i.testTotalCount) || 0), 0)}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-neutral-400 font-medium">NG総件数</p>
                      <p className="text-xl font-bold text-red-600">{currentItems.reduce((s, i) => s + (parseFloat(i.bugCount) || 0) + (parseFloat(i.unexpectedNgCount) || 0), 0)}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-neutral-400 font-medium">工数合計（見積/実績）</p>
                      <p className="text-xl font-bold text-neutral-900">
                        {currentItems.reduce((s, i) => s + (parseFloat(i.estimateTotal) || 0), 0).toFixed(1)}
                        <span className="text-neutral-300 mx-0.5">/</span>
                        {currentItems.reduce((s, i) => s + (parseFloat(i.actualTotal) || 0), 0).toFixed(1)}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-neutral-50 border-b border-neutral-200 text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">
                          <th className="px-3 py-2.5 text-left w-8">
                            <input
                              type="checkbox"
                              checked={currentItems.length > 0 && currentItems.every((i) => checkedMap[i.id])}
                              onChange={(e) => {
                                const next: Record<string, boolean> = {};
                                for (const i of currentItems) next[i.id] = e.target.checked;
                                setCheckedMap((prev) => ({ ...prev, ...next }));
                              }}
                              className="h-3.5 w-3.5 rounded border-neutral-300"
                            />
                          </th>
                          <th className="px-3 py-2.5 text-left">{t('fieldCaseName')}</th>
                          <th className="px-3 py-2.5 text-center">{t('fieldStatus')}</th>
                          <th className="px-3 py-2.5 text-center">予定期間</th>
                          <th className="px-3 py-2.5 text-center">実績期間</th>
                          <th className="px-3 py-2.5 text-right">{t('fieldEstTotal')}</th>
                          <th className="px-3 py-2.5 text-center">検証リリース予定日</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-neutral-100">
                        {currentItems.map((item) => {
                          const fmtDate = (d: string) => d ? d.replace(/^\d{4}-/, '').replace('-', '/') : '-';
                          const statusColor = isCompletedStatus(item.status.trim()) ? 'bg-emerald-50 text-emerald-700' : item.status.trim() === '進行中' ? 'bg-blue-50 text-blue-700' : item.status.trim() === 'ブロック' ? 'bg-red-50 text-red-700' : 'bg-neutral-100 text-neutral-500';
                          return (
                            <tr key={item.id} className="hover:bg-neutral-50/50">
                              <td className="px-3 py-2.5">
                                <input
                                  type="checkbox"
                                  checked={!!checkedMap[item.id]}
                                  onChange={(e) => setCheckedMap((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                                  className="h-3.5 w-3.5 rounded border-neutral-300"
                                />
                              </td>
                              <td className="px-3 py-2.5 text-sm text-neutral-900 break-all">
                                <span className="inline-flex items-center gap-1.5">
                                  {item.projectName || '-'}
                                  {noteCounts[item.id] && (
                                    <NoteBadges entityId={item.id} counts={noteCounts[item.id]} memberOptions={tcMemberOptions} onCountChange={loadNoteCounts} />
                                  )}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-center">
                                <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${statusColor}`}>{item.status || '-'}</span>
                              </td>
                              <td className="px-3 py-2.5 text-center text-xs text-neutral-500 whitespace-nowrap">
                                {fmtDate(item.tcStartDate)}〜{fmtDate(item.tcExecutionCompleteDate)}
                              </td>
                              <td className="px-3 py-2.5 text-center text-xs text-neutral-500 whitespace-nowrap">
                                {fmtDate(item.actualStartDate)}〜{fmtDate(item.actualExecutionCompleteDate)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono text-xs">{item.estimateTotal || '-'}</td>
                              <td className="px-3 py-2.5 text-center text-xs text-neutral-500 whitespace-nowrap">{item.verificationDate ? item.verificationDate.replace(/^\d{4}-/, '').replace('-', '/') : '-'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>) : (<>
                <div className="bg-white border border-neutral-200 rounded-xl p-4">
                  <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
                    {REMINDER_DEFS.map((def) => {
                      const count = detailReminders[def.key].length;
                      const active = detailReminder === def.key;
                      const valueCls = count === 0 ? 'text-neutral-300' : def.accent === 'red' ? 'text-red-600' : 'text-amber-600';
                      return (
                        <button
                          key={def.key}
                          type="button"
                          disabled={count === 0 && !active}
                          onClick={() => setDetailReminder(active ? null : def.key)}
                          aria-pressed={active}
                          aria-label={`${def.label} ${count}件で絞り込み`}
                          className={`rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-default ${
                            active ? 'border-neutral-900 bg-neutral-50 ring-1 ring-neutral-900' : 'border-neutral-200 enabled:hover:bg-neutral-50'
                          }`}
                        >
                          <p className="text-[11px] text-neutral-400 font-medium">{def.label}</p>
                          <p className={`text-xl font-bold ${valueCls}`}>{count}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>
                {detailItems.map((item) => {
                  const isExpanded = !!expandedInputsMap[item.id];
                  const draft = getResultDraft(item);
                  const inputCls = 'w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm text-neutral-700 focus:border-neutral-500 focus:outline-none';
                  const labelCls = 'text-[11px] tracking-wider uppercase text-neutral-400 font-semibold';
                  return (
                    <section key={item.id} className="bg-white border border-neutral-200 rounded-xl shadow-sm overflow-hidden">
                      <button
                        type="button"
                        onClick={() => toggleInputsExpand(item.id)}
                        className="w-full flex items-center justify-between gap-3 px-5 py-3.5 hover:bg-neutral-50 transition-colors text-left"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <input
                            type="checkbox"
                            checked={!!checkedMap[item.id]}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setCheckedMap((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                            className="h-4 w-4 rounded border-neutral-300"
                          />
                          <span className="text-sm font-semibold text-neutral-900 truncate">{item.projectName || '-'}</span>
                          {noteCounts[item.id] && (
                            <NoteBadges entityId={item.id} counts={noteCounts[item.id]} memberOptions={tcMemberOptions} onCountChange={loadNoteCounts} />
                          )}
                          <span className={`shrink-0 inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${isCompletedStatus(item.status.trim()) ? 'bg-emerald-50 text-emerald-700' : item.status.trim() === '進行中' ? 'bg-blue-50 text-blue-700' : item.status.trim() === 'ブロック' ? 'bg-red-50 text-red-700' : 'bg-neutral-100 text-neutral-500'}`}>{item.status || '-'}</span>
                        </div>
                        <ChevronDown size={16} className={`shrink-0 text-neutral-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                      </button>
                      {isExpanded && (
                        <div className="border-t border-neutral-100 px-5 py-4 space-y-4">
                          <CaseSchedule caseId={item.id} />

                          <CaseEffort caseId={item.id} />

                          <section className="bg-white border border-neutral-200 rounded-xl p-5 shadow-sm space-y-3">
                            <div className="flex items-center justify-between gap-3 flex-wrap">
                              <div className="flex items-center gap-2">
                                <FileText size={15} className="text-neutral-400" />
                                <h3 className="text-sm font-bold text-neutral-800">テスト結果</h3>
                                {resultSaveNoticeMap[item.id]?.type === 'success' && !savingResultMap[item.id] && (
                                  <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600">
                                    <Check size={12} /> {resultSaveNoticeMap[item.id].message}
                                  </span>
                                )}
                              </div>
                              {resultEditingId === item.id ? (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => { setResultEditingId(null); }}
                                    disabled={!!savingResultMap[item.id]}
                                    className="px-3 py-1.5 rounded-lg border border-neutral-300 text-sm text-neutral-600 hover:bg-neutral-50 disabled:opacity-50"
                                  >
                                    キャンセル
                                  </button>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      await handleSaveResultToNotion(item);
                                      setResultEditingId(null);
                                    }}
                                    disabled={!!savingResultMap[item.id]}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-neutral-900 text-white text-sm font-medium hover:bg-neutral-800 disabled:opacity-50"
                                  >
                                    {savingResultMap[item.id] ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                                    保存
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setResultEditingId(item.id)}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-300 text-sm text-neutral-700 hover:bg-neutral-50"
                                >
                                  <Pencil size={14} />
                                  編集
                                </button>
                              )}
                            </div>
                            {resultSaveNoticeMap[item.id]?.type === 'error' && (
                              <div className="bg-red-50 border border-red-200 rounded-lg p-2.5 text-red-600 text-sm flex items-start gap-2">
                                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                                {resultSaveNoticeMap[item.id].message}
                              </div>
                            )}
                            <div className="flex items-center gap-1.5 mb-1">
                              <FileText size={13} className="text-neutral-400" />
                              <span className="text-[11px] font-semibold text-neutral-500 uppercase tracking-wider">手動統計</span>
                            </div>
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                              {([
                                { key: 'testTotalCount' as const, label: t('fieldTestTotal') },
                                { key: 'bugCount' as const, label: t('fieldNgCount') },
                                { key: 'testBlockedCount' as const, label: t('fieldTestBlocked') },
                                { key: 'pendingConfirmCount' as const, label: t('fieldPendingCount') },
                                { key: 'unexpectedNgCount' as const, label: '想定外NG数' },
                                { key: 'japanCaseCount' as const, label: '日本側case数' },
                                { key: 'japanBugCount' as const, label: '日本側NG数' },
                              ] as const).map((col) => (
                                <div key={col.key} className="bg-neutral-50 rounded-lg px-3 py-2">
                                  <p className="text-neutral-400 text-[10px] font-medium mb-0.5">{col.label}</p>
                                  {resultEditingId === item.id ? (
                                    <input
                                      type="text"
                                      value={draft[col.key]}
                                      onChange={(e) => updateResultDraft(item.id, col.key, e.target.value)}
                                      className="w-full rounded border border-neutral-300 px-2 py-1 text-sm font-mono text-neutral-800 focus:border-neutral-500 focus:outline-none"
                                    />
                                  ) : (
                                    <span className={`font-mono text-neutral-700 ${draft[col.key] ? '' : 'text-neutral-300'}`}>
                                      {draft[col.key] || '-'}
                                    </span>
                                  )}
                                </div>
                              ))}
                            </div>
                            <div className="border-t border-neutral-100 pt-3">
                              <CaseTestcases caseId={item.id} embedded />
                            </div>
                          </section>

                          <div className="border-t border-neutral-100 pt-3">
                            <CaseBugList caseId={item.id} lang={lang} />
                          </div>
                        </div>
                      )}
                    </section>
                  );
                })}
              </>)}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-6">
          {/* 顶部筛选 */}
          <div className="flex flex-wrap items-center justify-end gap-3">
            <div className="flex items-center gap-2">
              <div className="relative">
                <select
                  value={filterYear}
                  onChange={(e) => setFilterYear(Number(e.target.value))}
                  className="appearance-none bg-white border border-neutral-200 rounded-lg pl-9 pr-8 py-1.5 text-sm font-medium text-neutral-700 focus:outline-none focus:border-neutral-400"
                >
                  {availableYears.map((y) => (
                    <option key={y} value={y}>{y}年</option>
                  ))}
                </select>
                <Calendar size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
                <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
              </div>
              <div className="relative">
                <select
                  value={filterMonth === 'all' ? 'all' : String(filterMonth)}
                  onChange={(e) => setFilterMonth(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                  className="appearance-none bg-white border border-neutral-200 rounded-lg px-3 pr-8 py-1.5 text-sm font-medium text-neutral-700 focus:outline-none focus:border-neutral-400"
                >
                  <option value="all">{t('filterAllMonth')}</option>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                    <option key={m} value={m}>{m}月</option>
                  ))}
                </select>
                <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
              </div>
            </div>
            <button
              type="button"
              onClick={() => fetchOverview(true)}
              disabled={overviewLoading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 bg-white text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              title={overviewUpdatedAt ? `${t('lastUpdated')}：${formatUpdatedAt(overviewUpdatedAt)}` : 'Notionから最新データを取得'}
            >
              <RefreshCw size={14} className={overviewLoading ? 'animate-spin' : ''} />
              {t('update')}
            </button>
            {overviewUpdatedAt && (
              <span className="text-[11px] text-neutral-400 leading-tight">
                {t('lastUpdated')}<br />{formatUpdatedAt(overviewUpdatedAt)}
              </span>
            )}
          </div>

          {/* KPI カード */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-neutral-200 rounded-xl p-4">
              <div className="h-0.5 w-8 rounded bg-neutral-800 mb-3" />
              <p className="text-xs text-neutral-500 font-medium">{t('kpiCaseCount')}</p>
              <p className="text-2xl font-bold text-neutral-900 mt-1">{overviewKpi.caseCount.toLocaleString()}</p>
              <p className="text-[11px] text-neutral-400 mt-1">{overviewKpi.systemCount}{t('kpiSystemSuffix')}</p>
            </div>
            <div className="bg-white border border-neutral-200 rounded-xl p-4">
              <div className="h-0.5 w-8 rounded bg-red-500 mb-3" />
              <p className="text-xs text-neutral-500 font-medium">{t('kpiBugTotal')}</p>
              <p className="text-2xl font-bold text-red-600 mt-1">{overviewKpi.bugTotal.toLocaleString()}</p>
              <p className="text-[11px] text-neutral-400 mt-1">{t('bugLabel')}</p>
            </div>
            <div className="bg-white border border-neutral-200 rounded-xl p-4">
              <div className="h-0.5 w-8 rounded bg-emerald-500 mb-3" />
              <p className="text-xs text-neutral-500 font-medium">完了率</p>
              <p className="text-2xl font-bold text-emerald-600 mt-1">{overviewKpi.doneRate}<span className="text-base font-semibold">%</span></p>
              <p className="text-[11px] text-neutral-400 mt-1">{overviewKpi.doneCount} / {overviewKpi.caseCount} 完了</p>
            </div>
            <div className="bg-white border border-neutral-200 rounded-xl p-4">
              <div className="h-0.5 w-8 rounded bg-blue-500 mb-3" />
              <p className="text-xs text-neutral-500 font-medium">進行中</p>
              <p className="text-2xl font-bold text-blue-600 mt-1">{overviewKpi.inProgressCount}</p>
              <p className="text-[11px] text-neutral-400 mt-1">{overviewKpi.blockedCount > 0 ? `ブロック ${overviewKpi.blockedCount}` : 'ブロックなし'}</p>
            </div>
          </div>

          {overviewError && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-red-600 flex items-center gap-2 text-sm">
              <AlertCircle size={16} />
              {overviewError}
            </div>
          )}

          {/* 案件進捗アラート。月次セレクタには従わない (過去月の遅延を隠さないため) */}
          <ProgressAlerts onSelectCase={jumpToCase} />

          {/* ダッシュボードカード */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <DashboardCard title={t('chartMonthlyBug')} iconColor="bg-neutral-900" actionHint="詳細" onClick={() => { setBugListInitialMonth(''); setSubRoute(['bugs']); }}>
              <div className="h-44">
                <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0}>
                  <BarChart data={monthlyBugNgSeries} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <XAxis dataKey="month" axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#94a3b8' }} />
                    <YAxis hide />
                    <Tooltip cursor={{ fill: 'rgba(15,23,42,0.04)' }} contentStyle={{ borderRadius: 8, fontSize: 12, border: '1px solid #e5e7eb' }} />
                    <Legend iconSize={8} wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="bug" name="BUG数" fill="#0f172a" radius={[4, 4, 0, 0]} maxBarSize={16} isAnimationActive={false} />
                    <Bar dataKey="ng" name="NG数" fill="#dc2626" radius={[4, 4, 0, 0]} maxBarSize={16} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </DashboardCard>

            <DashboardCard title="月別 案件数推移" iconColor="bg-blue-500" badge={`FY ${filterYear}`} onClick={() => setSubRoute(['gantt'])} actionHint="詳細">
              <div className="h-40 pt-1">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={monthlyCaseSeries} margin={{ top: 4, right: 8, left: -16, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" />
                    <XAxis dataKey="month" tick={{ fontSize: 10 }} stroke="#a3a3a3" />
                    <YAxis tick={{ fontSize: 10 }} stroke="#a3a3a3" allowDecimals={false} />
                    <Tooltip contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                    <Line type="monotone" dataKey="total" name="案件数" stroke="#3b82f6" strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
                    <Line type="monotone" dataKey="done" name="完了数" stroke="#10b981" strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </DashboardCard>

            <DashboardCard title="KPI 目標" iconColor="bg-indigo-500" badge={`FY ${filterYear}`} onClick={() => setSubRoute(['case-stats'])} actionHint="詳細">
              {(() => {
                const now = new Date();
                const m = now.getMonth() + 1;
                const isFirst = m >= 2 && m <= 7;
                const targets = isFirst ? kpiTargets.first : kpiTargets.second;
                const halfLabel = isFirst ? '上期' : '下期';
                if (targets.length === 0) {
                  return <p className="text-xs text-neutral-400 py-6 text-center">{t('noData')}</p>;
                }
                return (
                  <div className="space-y-1.5 pt-1">
                    <p className="text-[10px] font-semibold text-indigo-500 tracking-wider">{halfLabel}目標</p>
                    <div className="grid grid-cols-2 gap-2">
                      {targets.map((tgt) => {
                        const actual = kpiActuals.get(tgt.label);
                        return (
                          <div key={tgt.label} className="bg-indigo-50/60 rounded-lg px-2.5 py-2">
                            <p className="text-[10px] text-indigo-400 font-medium truncate" title={tgt.label}>{tgt.label}</p>
                            <p className="text-sm font-bold tabular-nums mt-0.5">
                              <span className="text-indigo-900">{tgt.value}</span>
                              {actual && <span className="text-neutral-400"> / </span>}
                              {actual && <span className="text-neutral-600">{actual}</span>}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </DashboardCard>
          </div>

          {/* エリアカード */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            {AREAS.map((area) => {
              const stats = areaStats.get(area.id);
              const caseCount = stats?.caseCount ?? 0;
              const bugTotal = stats?.bugTotal ?? 0;
              const doneCount = stats?.doneCount ?? 0;
              const doneRate = caseCount > 0 ? Math.round((doneCount / caseCount) * 100) : 0;
              const barColor = doneRate === 100 ? '#10b981' : doneRate >= 50 ? '#3b82f6' : '#f59e0b';
              const alerts = areaAlerts.get(area.id);
              return (
                <button
                  key={area.id}
                  type="button"
                  onClick={() => loadAreaData(area.id)}
                  className="bg-white border border-neutral-200 rounded-xl p-4 text-left hover:border-neutral-400 hover:shadow-sm transition-all space-y-2 relative"
                >
                  {(alerts?.overdue || alerts?.risk) ? (
                    <div className="absolute top-2 right-2 flex items-center gap-1">
                      {alerts.overdue > 0 && (
                        <span className="rounded-full bg-red-500 text-white text-[10px] font-bold px-1.5 py-0.5 tabular-nums" title={`${alerts.overdue}件 遅延`}>
                          {alerts.overdue}
                        </span>
                      )}
                      {alerts.risk > 0 && (
                        <span className="rounded-full bg-amber-400 text-white text-[10px] font-bold px-1.5 py-0.5 tabular-nums" title={`${alerts.risk}件 遅延リスク`}>
                          {alerts.risk}
                        </span>
                      )}
                    </div>
                  ) : null}
                  <div className="flex items-center gap-2">
                    <div className="w-7 h-7 rounded-lg bg-neutral-50 flex items-center justify-center flex-shrink-0">
                      {area.icon}
                    </div>
                    <h3 className="text-sm font-bold text-neutral-900 truncate">{area.title[lang]}</h3>
                  </div>
                  <div className="flex items-center gap-3 text-xs text-neutral-500">
                    <span>{t('caseLabel')} <span className="font-bold text-neutral-900">{caseCount}</span></span>
                    <span>{t('bugLabel')} <span className={`font-bold ${bugTotal > 0 ? 'text-red-600' : 'text-neutral-900'}`}>{bugTotal}</span></span>
                    <span className="ml-auto text-neutral-400">{doneRate}%</span>
                  </div>
                  <div className="h-1 bg-neutral-100 rounded-full overflow-hidden">
                    <div className="h-full rounded-full transition-all" style={{ width: `${doneRate}%`, backgroundColor: barColor }} />
                  </div>
                </button>
              );
            })}
          </div>

          {overviewLoading && overviewItems.length === 0 && (
            <div className="flex items-center justify-center gap-2 text-neutral-500 text-sm py-4">
              <Loader2 size={16} className="animate-spin" />
              {t('loadingOverview')}
            </div>
          )}
        </div>
      )}

      <div className="pt-4 border-t border-neutral-200">
        {breadcrumb}
      </div>
    </div>
    {planOpen && (
      <div className="fixed inset-0 z-50 bg-black/40 p-4 md:p-8">
        <div className="h-full max-w-7xl mx-auto bg-white rounded-xl border border-neutral-200 shadow-xl flex flex-col">
          <div className="px-4 py-3 border-b border-neutral-200 flex items-center justify-between">
            <h3 className="text-base font-semibold text-neutral-900">{t('btnPlanDoc')}</h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSavePdf}
                className="px-3 py-1.5 rounded-lg bg-neutral-900 text-white text-sm font-medium hover:bg-neutral-800"
              >
                {t('btnSavePdf')}
              </button>
              <button
                type="button"
                onClick={() => setPlanOpen(false)}
                className="px-3 py-1.5 rounded-lg border border-neutral-300 text-sm text-neutral-700 hover:bg-neutral-50"
              >
                {t('close')}
              </button>
            </div>
          </div>
          <div className="flex-1 min-h-0 flex flex-col">
            <iframe
              ref={planPreviewIframeRef}
              title="plan-preview"
              srcDoc={planHtml}
              className="w-full flex-1 min-h-[260px] bg-white border-0"
            />
          </div>
        </div>
      </div>
    )}
    {reportOpen && (
      <div className="fixed inset-0 z-50 bg-black/40 p-4 md:p-8">
        <div className="h-full max-w-[96rem] mx-auto bg-white rounded-xl border border-neutral-200 shadow-xl flex flex-col">
          <div className="px-4 py-3 border-b border-neutral-200 flex items-center justify-between">
            <h3 className="text-base font-semibold text-neutral-900">{t('reportEdit')}</h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSaveReportPdf}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-500"
              >
                {t('btnSaveReportPdf')}
              </button>
              <button
                type="button"
                onClick={handleSaveReportHtml}
                className="px-3 py-1.5 rounded-lg border border-indigo-300 text-indigo-700 text-sm font-medium hover:bg-indigo-50"
              >
                {t('btnSaveReportHtml')}
              </button>
              <button
                type="button"
                onClick={() => setReportOpen(false)}
                className="px-3 py-1.5 rounded-lg border border-neutral-300 text-sm text-neutral-700 hover:bg-neutral-50"
              >
                {t('close')}
              </button>
            </div>
          </div>
          <div className="flex-1 min-h-0 flex">
            {/* 左側：計画資料（参考） */}
            <div className="w-2/5 border-r border-neutral-200 flex flex-col min-w-0">
              <div className="px-3 py-1.5 bg-neutral-50 border-b border-neutral-200 flex items-center gap-2">
                <span className="text-xs font-medium text-neutral-500">{t('planRef')}</span>
                {latestPlanEntry && (
                  <span className="text-[10px] text-neutral-400 truncate">
                    {new Date(latestPlanEntry.savedAt).toLocaleString('ja-JP', {
                      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
                    })}
                  </span>
                )}
              </div>
              <div className="flex-1 min-h-0">
                {latestPlanEntry ? (
                  <iframe
                    title="plan-reference"
                    srcDoc={latestPlanEntry.htmlContent ?? ''}
                    className="w-full h-full bg-white border-0"
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center h-full gap-2 text-neutral-400">
                    <FileText size={28} className="opacity-30" />
                    <p className="text-sm">{t('noPlanHistory')}</p>
                    <p className="text-xs">{t('noPlanHistoryHint')}</p>
                  </div>
                )}
              </div>
            </div>
            {/* 右側：結果報告（編集・印刷対象） */}
            <div className="flex-1 flex flex-col min-w-0">
              <div className="px-3 py-1.5 bg-indigo-50 border-b border-indigo-100 flex items-center gap-2">
                <span className="text-xs font-medium text-indigo-600">{t('reportEdit')}</span>
                <span className="text-[10px] text-indigo-400">{t('reportEditHint')}</span>
              </div>
              <div className="flex-1 min-h-0">
                <iframe
                  ref={reportPreviewIframeRef}
                  title="report-preview"
                  srcDoc={reportHtml}
                  className="w-full h-full bg-white border-0"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    )}
    {historyOpen && (
      <div className="fixed inset-0 z-50 bg-black/40 p-4 md:p-8 flex items-start justify-center overflow-auto">
        <div className="w-full max-w-3xl bg-white rounded-xl border border-neutral-200 shadow-xl flex flex-col max-h-[90vh]">
          <div className="px-5 py-4 border-b border-neutral-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <History size={18} className="text-neutral-600" />
              <h3 className="text-base font-semibold text-neutral-900">{t('historyTitle')}</h3>
              {selectedAreaId && (
                <span className="text-xs text-neutral-400">
                  {historyShowAll
                    ? '（全エリア）'
                    : `（${selectedArea ? selectedArea.title[lang] : selectedAreaId}）`}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {hasLegacyHistory && (
                <button
                  type="button"
                  onClick={handleMigrateLocalHistory}
                  disabled={migrating}
                  className="px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                >
                  {migrating ? t('migrating') : t('migrateLocal')}
                </button>
              )}
              {selectedAreaId && (
                <button
                  type="button"
                  onClick={() => setHistoryShowAll((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
                    historyShowAll
                      ? 'border-neutral-900 bg-neutral-900 text-white'
                      : 'border-neutral-300 text-neutral-600 hover:bg-neutral-50'
                  }`}
                >
                  {historyShowAll ? t('btnAllAreasActive') : t('btnAllAreas')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                className="px-3 py-1.5 rounded-lg border border-neutral-300 text-sm text-neutral-700 hover:bg-neutral-50"
              >
                {t('close')}
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-4">
            {historyLoading && htmlHistory.length === 0 ? (
              <div className="text-center py-12 text-neutral-400 text-sm">
                {t('historyLoading')}
              </div>
            ) : historyError ? (
              <div className="text-center py-12 text-red-500 text-sm">
                {t('historyLoadError')}: {historyError}
              </div>
            ) : filteredHistory.length === 0 ? (
              <div className="text-center py-12 text-neutral-400 text-sm">
                {htmlHistory.length === 0
                  ? t('historyEmpty')
                  : t('historyAreaEmpty')}
              </div>
            ) : (
              <div className="space-y-2">
                {filteredHistory.map((entry) => {
                  const entryArea = AREAS.find((a) => a.id === entry.areaId);
                  const entryAreaTitle = entryArea ? entryArea.title[lang] : entry.areaId;
                  return (
                    <div
                      key={entry.id}
                      className="flex items-center gap-3 p-3 rounded-lg border border-neutral-200 hover:bg-neutral-50"
                    >
                      <span className={`shrink-0 inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        entry.type === 'plan'
                          ? 'bg-neutral-100 text-neutral-700 border border-neutral-300'
                          : 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                      }`}>
                        {entry.type === 'plan' ? t('historyTypePlan') : t('historyTypeReport')}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="text-sm font-medium text-neutral-800 truncate">{entry.title}</p>
                          {historyShowAll && (
                            <span className="shrink-0 inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] bg-neutral-50 border border-neutral-200 text-neutral-500">
                              {entryAreaTitle.replace(/エリア$|区域$/, '')}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-neutral-400 mt-0.5">
                          {new Date(entry.savedAt).toLocaleString('ja-JP', {
                            year: 'numeric', month: '2-digit', day: '2-digit',
                            hour: '2-digit', minute: '2-digit',
                          })}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => { setHistoryPreviewId(entry.id); setHistoryOpen(false); }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-neutral-200 text-xs text-neutral-600 hover:bg-neutral-100 transition-colors"
                        >
                          <Eye size={13} />
                          {t('btnPreview')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setHtmlHistory((prev) => prev.filter((e) => e.id !== entry.id));
                            apiDeleteHistory(entry.id).catch((err) => console.error('Delete history failed:', err));
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-red-100 text-xs text-red-500 hover:bg-red-50 transition-colors"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    )}
    {historyPreviewId && (() => {
      const entry = htmlHistory.find((e) => e.id === historyPreviewId);
      if (!entry) return null;
      return (
        <div className="fixed inset-0 z-[60] bg-black/40 p-4 md:p-8">
          <div className="h-full max-w-7xl mx-auto bg-white rounded-xl border border-neutral-200 shadow-xl flex flex-col">
            <div className="px-4 py-3 border-b border-neutral-200 flex items-center justify-between">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`shrink-0 inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                  entry.type === 'plan'
                    ? 'bg-neutral-100 text-neutral-700 border border-neutral-300'
                    : 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                }`}>
                  {entry.type === 'plan' ? t('historyTypePlan') : t('historyTypeReport')}
                </span>
                <p className="text-sm font-semibold text-neutral-800 truncate">{entry.title}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const liveRoot = historyPreviewIframeRef.current?.contentDocument?.documentElement;
                    const htmlToPrint = liveRoot
                      ? `<!DOCTYPE html>\n${liveRoot.outerHTML}`
                      : (entry.htmlContent ?? '');
                    const win = window.open('', '_blank');
                    if (win) {
                      win.document.open();
                      win.document.write(htmlToPrint);
                      win.document.close();
                      win.document.title = entry.title;
                      win.focus();
                      win.print();
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-neutral-900 text-white text-sm font-medium hover:bg-neutral-800"
                >
                  {t('btnReSavePdf')}
                </button>
                <button
                  type="button"
                  onClick={() => { setHistoryPreviewId(null); setAreaDetailView('history'); }}
                  className="px-3 py-1.5 rounded-lg border border-neutral-300 text-sm text-neutral-700 hover:bg-neutral-50"
                >
                  {t('btnBack')}
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-0">
              <iframe
                ref={historyPreviewIframeRef}
                title="history-preview"
                srcDoc={entry.htmlContent ?? ''}
                className="w-full h-full bg-white border-0"
              />
            </div>
          </div>
        </div>
      );
    })()}
    </>
  );
}
