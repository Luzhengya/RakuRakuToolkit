// TestCase 画面からケースを1件追加する (ライブラリに無い、今回の案件で新しく必要になったケース)。
// ケース番号は案件の「CMDB番号-連番」でサーバーが採番する。
// source を渡すとコピー作成 (既存ケースの内容を初期値にする。結果系・関連NO は引き継がない)。
import { useState } from 'react';
import { AlertCircle, Loader2, Save, X } from 'lucide-react';
import CasePicker, { type CaseCandidate } from './CasePicker';
import CategorySelect from './CategorySelect';
import { TC_CATEGORY_OPTIONS, type TcRow } from './testcaseFields';
import { ui } from './shared/uiClasses';
import { useEscapeKey } from '../hooks/useEscapeKey';

const LONG_FIELDS = ['テスト内容', '前提条件', 'ステップ', '予期結果', '備考'] as const;
// 並びは詳細ダイアログと揃える (カテゴリは分類の前、機能名は最後)
const SHORT_FIELDS = ['カテゴリ', '大分類', '中分類', '小分類', '要件名', 'ポイント', '優先級', '機能名'] as const;
const REQUIRED = new Set<string>(['テスト内容', '予期結果']);

// コピー元から初期値を作る。カテゴリが一覧に無い値 (旧データ) なら空にして選び直してもらう
function initialForm(source?: TcRow): Record<string, string> {
  if (!source) return {};
  const form: Record<string, string> = {};
  for (const f of [...LONG_FIELDS, ...SHORT_FIELDS]) form[f] = source[f] ?? '';
  if (!(TC_CATEGORY_OPTIONS as readonly string[]).includes(form['カテゴリ'])) form['カテゴリ'] = '';
  return form;
}

export default function NewTestcaseDialog({ initialSystem, source, onClose, onCreated }: {
  initialSystem: string;
  /** コピー元のケース。指定時はコピー作成 */
  source?: TcRow;
  onClose: () => void;
  onCreated: (r: { caseNo: string; system: string; year: number }) => void;
}) {
  const [target, setTarget] = useState<CaseCandidate | null>(null);
  const [form, setForm] = useState<Record<string, string>>(() => initialForm(source));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (k: string, v: string) => setForm((p) => ({ ...p, [k]: v }));
  // Esc で閉じるのは何も入力していないときだけ (入力中に閉じると内容が消えるため)
  // コピー作成は初めから内容があるので Esc では閉じない
  const dirty = !!source || !!target || Object.values(form).some((v) => v.trim());
  useEscapeKey(onClose, !dirty && !saving);

  const missing: string[] = [];
  if (!target) missing.push('案件');
  for (const f of REQUIRED) if (!(form[f] ?? '').trim()) missing.push(f);
  const canSave = missing.length === 0 && !!target?.cmdbNo && !saving;

  const save = async () => {
    if (!canSave || !target) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/testcase/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ caseId: target.id, fields: form }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error || '作成に失敗しました');
      onCreated(body as { caseNo: string; system: string; year: number });
    } catch (e) {
      setError(e instanceof Error ? e.message : '作成に失敗しました');
      setSaving(false);
    }
  };

  const inputCls = `${ui.input} w-full`;
  const label = (f: string) => (
    <span className="text-xs font-bold text-neutral-700">{f} {REQUIRED.has(f) && <span className="text-red-500">*</span>}</span>
  );

  return (
    <div className={ui.dialogOverlay}>
      <div className={`${ui.dialogPanel} max-w-5xl`}>
        <div className={ui.dialogHeader}>
          <h3 className={ui.dialogTitle}>{source ? `ケースコピー作成（コピー元 NO.${source['ケース番号'] || '-'}）` : 'ケース新規作成'}</h3>
          <div className="flex items-center gap-2">
            <span className="text-xs text-neutral-500"><span className="text-red-500">*</span> は必須</span>
            <button
              type="button"
              onClick={save}
              disabled={!canSave}
              title={missing.length ? `未入力の必須項目: ${missing.join('、')}` : ''}
              className={ui.btnPrimary}
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              保存
            </button>
            <button type="button" onClick={onClose} disabled={saving} title="閉じる" aria-label="閉じる" className={ui.dialogClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        {error && (
          <div className={`mx-5 mt-3 shrink-0 ${ui.errorBox}`}>
            <AlertCircle size={15} />{error}
          </div>
        )}

        <div className={`${ui.dialogBody} grid grid-cols-1 lg:grid-cols-3 gap-5`}>
          <div className="lg:col-span-2 space-y-4">
            {LONG_FIELDS.map((f) => (
              <label key={f} className="block space-y-1">
                {label(f)}
                <textarea value={form[f] ?? ''} onChange={(e) => set(f, e.target.value)} rows={3} className={inputCls} />
              </label>
            ))}
          </div>
          <div className="space-y-3">
            <div className="border border-neutral-200 rounded-lg p-3 space-y-2">
              <span className="text-xs font-bold text-neutral-700">案件 <span className="text-red-500">*</span></span>
              <CasePicker
                value={target?.id ?? ''}
                onChange={setTarget}
                initialSystem={initialSystem}
                initialCmdbNo={source?.['CMDB番号']}
              />
            </div>
            {SHORT_FIELDS.map((f) => (
              <label key={f} className="block space-y-1">
                {label(f)}
                {f === 'カテゴリ'
                  ? <CategorySelect value={form[f] ?? ''} onChange={(v) => set(f, v)} className={inputCls} />
                  : <input type="text" value={form[f] ?? ''} onChange={(e) => set(f, e.target.value)} className={inputCls} />}
              </label>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
