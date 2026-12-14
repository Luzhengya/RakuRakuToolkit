// 品質管理 > Playwright自動化 > ケース一覧。確認一覧表の全ケースについて自動化の有無を表示する（閲覧のみ）。
// データは Notion のプロジェクト行の子ページ「自動化ケース一覧」（scripts/playwright-cases/import_cases.mjs で取り込む）
import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Breadcrumb, CARD, CardHeader, ErrorAlert, TABLE_HEAD_ROW } from './shared/ui';

type Auto = 'done' | 'todo' | 'na';
// JSON の行配列の並び（import_cases.mjs の COLUMNS と同じ）
type RawRow = [no: string, major: string, screen: string, target: string, expected: string, url: string, auto: Auto, note: string];
interface CasesData { project: string; source: string; generatedAt: string; sheets: { name: string; rows: RawRow[] }[] }
interface CaseRow { sheet: string; no: string; major: string; screen: string; target: string; expected: string; url: string; auto: Auto; note: string }
interface Stat { total: number; done: number; todo: number; na: number }

const ALL = '全て';
const AUTO_LABEL: Record<Auto, string> = { done: '自動化済み', todo: '未自動化', na: '対象外' };
const AUTO_BADGE: Record<Auto, string> = {
  done: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  todo: 'bg-amber-50 text-amber-700 border-amber-200',
  na: 'bg-neutral-100 text-neutral-500 border-neutral-200',
};
const selectCls = 'border border-neutral-300 rounded-md px-2 py-1 text-xs bg-white';

function statOf(rows: CaseRow[]): Stat {
  const s: Stat = { total: rows.length, done: 0, todo: 0, na: 0 };
  for (const r of rows) s[r.auto]++;
  return s;
}
/** 自動化率は対象外を除いて計算する */
const rateOf = (s: Stat) => (s.total - s.na > 0 ? s.done / (s.total - s.na) : null);
const fmtPct = (r: number | null) => (r == null ? '—' : `${(r * 100).toFixed(1)}%`);
const fmtNum = (n: number) => n.toLocaleString('ja-JP');

function Bar({ rate }: { rate: number | null }) {
  return (
    <div className="h-1.5 rounded-full bg-neutral-100 overflow-hidden">
      <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${(rate ?? 0) * 100}%` }} />
    </div>
  );
}

function StatBox({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`border rounded-xl p-3 ${strong ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-neutral-200'}`}>
      <div className="text-xs text-neutral-500">{label}</div>
      <div className={`text-2xl font-bold text-center py-1 ${strong ? 'text-emerald-700' : 'text-neutral-800'}`}>{value}</div>
    </div>
  );
}

export default function PlaywrightCaseList({ projectId, projectName, reloadKey, onBack }: {
  projectId: string;
  projectName: string;
  reloadKey: number;
  onBack: () => void;
}) {
  const [data, setData] = useState<CasesData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(ALL);
  const [major, setMajor] = useState(ALL);
  const [auto, setAuto] = useState<Auto | typeof ALL>(ALL);
  const [keyword, setKeyword] = useState('');

  useEffect(() => {
    setError(null);
    fetch(`/api/quality/playwright/cases/${encodeURIComponent(projectId)}${reloadKey > 0 ? '?refresh=1' : ''}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || '読み込みに失敗しました');
        return r.json() as Promise<CasesData>;
      })
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : '読み込みに失敗しました'));
  }, [projectId, reloadKey]);

  const rows = useMemo<CaseRow[]>(() => (data?.sheets ?? []).flatMap((s) => s.rows.map(
    ([no, mj, screen, target, expected, url, a, note]) => ({ sheet: s.name, no, major: mj, screen, target, expected, url, auto: a, note }),
  )), [data]);
  const sheetRows = useMemo(() => (sheet === ALL ? rows : rows.filter((r) => r.sheet === sheet)), [rows, sheet]);
  // 大機能ごとの集計（出てきた順）
  const majors = useMemo(() => {
    const m = new Map<string, CaseRow[]>();
    for (const r of sheetRows) {
      const k = r.major || '（大機能なし）';
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    return [...m].map(([name, rs]) => ({ name, stat: statOf(rs) }));
  }, [sheetRows]);
  const filtered = useMemo(() => {
    const kws = keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return sheetRows.filter((r) =>
      (major === ALL || (r.major || '（大機能なし）') === major)
      && (auto === ALL || r.auto === auto)
      && kws.every((k) => [r.no, r.major, r.screen, r.target, r.expected, r.url, r.note].some((v) => v.toLowerCase().includes(k))));
  }, [sheetRows, major, auto, keyword]);

  const total = statOf(sheetRows);
  const changeSheet = (s: string) => { setSheet(s); setMajor(ALL); };

  return (
    <div className="space-y-4">
      <Breadcrumb className="" items={[{ label: 'Playwright自動化', onClick: onBack }, { label: `${projectName} ケース一覧` }]} />

      {!data ? (error ? <ErrorAlert message={error} /> : (
        <div className="flex items-center justify-center py-20 text-neutral-400"><Loader2 size={20} className="animate-spin mr-2" />読み込み中...</div>
      )) : (<>
        {/* シート切替 */}
        <div className="flex flex-wrap gap-1.5">
          {[ALL, ...data.sheets.map((s) => s.name)].map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => changeSheet(s)}
              className={`px-3 py-1 rounded-full border text-xs ${sheet === s ? 'bg-neutral-900 text-white border-neutral-900' : 'bg-white text-neutral-600 border-neutral-300 hover:bg-neutral-50'}`}
            >
              {s}（{fmtNum(s === ALL ? rows.length : data.sheets.find((x) => x.name === s)!.rows.length)}）
            </button>
          ))}
        </div>

        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <StatBox label="自動化率" value={fmtPct(rateOf(total))} strong />
          <StatBox label="全ケース" value={fmtNum(total.total)} />
          <StatBox label="自動化済み" value={fmtNum(total.done)} />
          <StatBox label="未自動化" value={fmtNum(total.todo)} />
          <StatBox label="対象外" value={fmtNum(total.na)} />
        </div>

        {/* 大機能別 */}
        <div className={`${CARD} overflow-hidden`}>
          <CardHeader title="大機能別" sub="行をクリックすると下の一覧を絞り込みます" />
          <div className="overflow-x-auto max-h-80">
            <table className="w-full text-sm">
              <thead className="sticky top-0">
                <tr className={TABLE_HEAD_ROW}>
                  <th className="text-left px-3 py-2 font-medium">大機能</th>
                  <th className="text-right px-3 py-2 font-medium w-20">全ケース</th>
                  <th className="text-right px-3 py-2 font-medium w-24">自動化済み</th>
                  <th className="text-right px-3 py-2 font-medium w-20">未自動化</th>
                  <th className="text-right px-3 py-2 font-medium w-20">対象外</th>
                  <th className="text-left px-3 py-2 font-medium w-48">自動化率</th>
                </tr>
              </thead>
              <tbody>
                {majors.map(({ name, stat }) => (
                  <tr
                    key={name}
                    onClick={() => setMajor(major === name ? ALL : name)}
                    className={`border-b border-neutral-100 cursor-pointer ${major === name ? 'bg-emerald-50/60' : 'hover:bg-neutral-50'}`}
                  >
                    <td className="px-3 py-2 text-neutral-800">{name}</td>
                    <td className="text-right px-3 py-2">{fmtNum(stat.total)}</td>
                    <td className="text-right px-3 py-2">{fmtNum(stat.done)}</td>
                    <td className={`text-right px-3 py-2 ${stat.todo > 0 ? 'text-amber-700 font-semibold' : ''}`}>{fmtNum(stat.todo)}</td>
                    <td className="text-right px-3 py-2 text-neutral-500">{fmtNum(stat.na)}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <span className="w-14 text-right tabular-nums">{fmtPct(rateOf(stat))}</span>
                        <div className="flex-1"><Bar rate={rateOf(stat)} /></div>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* ケース一覧 */}
        <div className={`${CARD} overflow-hidden`}>
          <CardHeader
            title={`ケース一覧（${fmtNum(filtered.length)} 件）`}
            actions={(
              <div className="flex flex-wrap items-center gap-2">
                <select aria-label="大機能" value={major} onChange={(e) => setMajor(e.target.value)} className={selectCls}>
                  {[ALL, ...majors.map((m) => m.name)].map((m) => <option key={m} value={m}>{m === ALL ? '大機能：全て' : m}</option>)}
                </select>
                <select aria-label="自動化" value={auto} onChange={(e) => setAuto(e.target.value as Auto | typeof ALL)} className={selectCls}>
                  <option value={ALL}>自動化：全て</option>
                  {(Object.keys(AUTO_LABEL) as Auto[]).map((a) => <option key={a} value={a}>{AUTO_LABEL[a]}</option>)}
                </select>
                <input
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  placeholder="キーワード（空白区切りで AND）"
                  className={`${selectCls} w-56`}
                />
              </div>
            )}
          />
          <div className="overflow-auto max-h-[70vh]">
            <table className="w-full text-sm">
              <thead className="sticky top-0">
                <tr className={TABLE_HEAD_ROW}>
                  {sheet === ALL && <th className="text-left px-3 py-2 font-medium whitespace-nowrap">シート</th>}
                  <th className="text-right px-3 py-2 font-medium w-14">NO</th>
                  <th className="text-left px-3 py-2 font-medium whitespace-nowrap">大機能</th>
                  <th className="text-left px-3 py-2 font-medium whitespace-nowrap">画面</th>
                  <th className="text-left px-3 py-2 font-medium min-w-60">ボタン・リンク・メニュー</th>
                  <th className="text-left px-3 py-2 font-medium min-w-72">実際結果</th>
                  <th className="text-center px-3 py-2 font-medium whitespace-nowrap">自動化</th>
                  <th className="text-left px-3 py-2 font-medium min-w-40">備考</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r, i) => (
                  <tr key={`${r.sheet}-${r.no}-${i}`} className="border-b border-neutral-100 align-top">
                    {sheet === ALL && <td className="px-3 py-2 text-xs text-neutral-500 whitespace-nowrap">{r.sheet}</td>}
                    <td className="text-right px-3 py-2 tabular-nums">{r.no}</td>
                    <td className="px-3 py-2 text-xs text-neutral-600">{r.major}</td>
                    <td className="px-3 py-2 text-xs text-neutral-600">{r.screen}</td>
                    <td className="px-3 py-2 text-neutral-800 break-words">{r.target}</td>
                    <td className="px-3 py-2 text-xs text-neutral-600 break-all">{r.expected}</td>
                    <td className="px-3 py-2 text-center">
                      <span className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-bold ${AUTO_BADGE[r.auto]}`}>{AUTO_LABEL[r.auto]}</span>
                    </td>
                    <td className="px-3 py-2 text-xs text-neutral-500 whitespace-pre-wrap">{r.note}</td>
                  </tr>
                ))}
                {filtered.length === 0 && <tr><td colSpan={8} className="text-center py-8 text-neutral-400">該当するケースがありません</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      </>)}
    </div>
  );
}
