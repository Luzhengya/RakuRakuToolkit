/**
 * テストセンター 各システム詳細画面のリマインド判定。
 * 判定条件は案件管理 (CaseManagement.tsx の ReminderPanel) と同じ。対象範囲 (月) は呼び出し側で絞る。
 */

export type ReminderKey =
  | 'over'
  | 'lateStart'
  | 'unplanned'
  | 'noEstimate'
  | 'noActual'
  | 'noTestResult'
  | 'hasBug';

export const REMINDER_DEFS: { key: ReminderKey; label: string; accent: 'red' | 'amber' }[] = [
  { key: 'over', label: '期限超過', accent: 'red' },
  { key: 'lateStart', label: '開始遅れ', accent: 'red' },
  { key: 'unplanned', label: '未計画', accent: 'amber' },
  { key: 'noEstimate', label: '見積未記入', accent: 'amber' },
  { key: 'noActual', label: '実績未記入', accent: 'amber' },
  { key: 'noTestResult', label: 'テスト結果未記入', accent: 'amber' },
  { key: 'hasBug', label: '不具合あり', accent: 'red' },
];

export type ReminderCase = {
  id: string;
  status: string;
  tcStartDate: string;
  tcDesignCompleteDate: string;
  tcExecutionCompleteDate: string;
  actualStartDate: string;
  actualDesignCompleteDate: string;
  actualExecutionCompleteDate: string;
  designEstimate: string;
  implementationEstimate: string;
  executionEstimate: string;
  reviewEstimate: string;
  designActual: string;
  implActual: string;
  execActual: string;
  reviewActual: string;
  testTotalCount: string;
  bugCount: string;
  testBlockedCount: string;
  pendingConfirmCount: string;
  unexpectedNgCount: string;
};

const DEFAULT_STATUS = '未開始';
const STOPPED_STATUS = '停止中';
const DESIGN_STATUS = '設計書作成中';
const DEADLINE_EXCLUDED_STATUSES = new Set([STOPPED_STATUS, '追加テスト', '再テスト']);
const NOT_STARTED_STATUSES = new Set([DEFAULT_STATUS, 'スケジュール確認中']);
const RESULT_REQUIRED_STATUSES = new Set(['予定通り完了', '遅延完了']);
// 空なら未記入 (0 は記入済み)
const ESTIMATE_KEYS = ['designEstimate', 'implementationEstimate', 'executionEstimate', 'reviewEstimate'] as const;
const ACTUAL_KEYS = ['designActual', 'implActual', 'execActual', 'reviewActual'] as const;
const ACTUAL_DATE_KEYS = ['actualStartDate', 'actualExecutionCompleteDate'] as const;
const TEST_RESULT_KEYS = ['testTotalCount', 'bugCount', 'testBlockedCount', 'pendingConfirmCount', 'unexpectedNgCount'] as const;

const isBlank = (v: string | undefined) => !(v ?? '').trim();
const ymd = (v: string | undefined) => (v ?? '').trim().slice(0, 10);
const num = (v: string | undefined) => parseFloat(v ?? '') || 0;

/** 設計書 → 実施の順に、実績完了日が空の里程標の予定日を返す。実施完了済みなら null */
function pendingDue(c: ReminderCase): string | null {
  if (ymd(c.actualExecutionCompleteDate)) return null;
  if (ymd(c.tcDesignCompleteDate) && !ymd(c.actualDesignCompleteDate)) return ymd(c.tcDesignCompleteDate);
  return ymd(c.tcExecutionCompleteDate) || null;
}

/**
 * リマインド種別ごとの該当案件IDを返す。
 * completeStatuses が空のときは状態グループ依存の判定 (期限超過〜見積未記入) を行わない (全件が誤って対象になるため)。
 */
export function classifyReminders(
  cases: ReminderCase[],
  completeStatuses: Set<string>,
  todayYmd: string,
): Record<ReminderKey, string[]> {
  const result: Record<ReminderKey, string[]> = {
    over: [], lateStart: [], unplanned: [], noEstimate: [], noActual: [], noTestResult: [], hasBug: [],
  };
  const groupsReady = completeStatuses.size > 0;
  for (const c of cases) {
    const s = (c.status ?? '').trim() || DEFAULT_STATUS;
    const open = groupsReady && !completeStatuses.has(s) && s !== STOPPED_STATUS;
    const due = open && !DEADLINE_EXCLUDED_STATUSES.has(s) ? pendingDue(c) : null;
    if (due && due < todayYmd) result.over.push(c.id);
    const start = ymd(c.tcStartDate);
    if (open && NOT_STARTED_STATUSES.has(s) && start && start < todayYmd) result.lateStart.push(c.id);
    if (open && (isBlank(c.tcStartDate) || isBlank(c.tcExecutionCompleteDate) || (s === DESIGN_STATUS && isBlank(c.tcDesignCompleteDate)))) {
      result.unplanned.push(c.id);
    }
    if (open && ESTIMATE_KEYS.some((k) => isBlank(c[k]))) result.noEstimate.push(c.id);
    if (RESULT_REQUIRED_STATUSES.has(s)) {
      if (
        ACTUAL_KEYS.some((k) => isBlank(c[k])) ||
        ACTUAL_DATE_KEYS.some((k) => isBlank(c[k])) ||
        (!isBlank(c.tcDesignCompleteDate) && isBlank(c.actualDesignCompleteDate))
      ) result.noActual.push(c.id);
      if (TEST_RESULT_KEYS.some((k) => isBlank(c[k]))) result.noTestResult.push(c.id);
    }
    // NG総件数と同じ口径 (NG数＋想定外NG数)
    if (num(c.bugCount) + num(c.unexpectedNgCount) > 0) result.hasBug.push(c.id);
  }
  return result;
}
