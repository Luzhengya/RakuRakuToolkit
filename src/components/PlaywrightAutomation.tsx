// 品質管理 > Playwright自動化。プロジェクトの進捗・リンクと、実行実績（手動工数との比較）を表示する（閲覧のみ。入力は Notion）
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CheckCircle2, ExternalLink, Loader2 } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { CARD, CardHeader, ErrorAlert, ROW_FOCUS, TABLE_HEAD_ROW, clickableRowProps } from './shared/ui';
import PlaywrightCaseList from './PlaywrightCaseList';

interface Project {
  id: string;
  url: string;
  name: string;
  stage: string;
  total: number | null;
  done: number | null;
  checkItems: string[];
  nextStep: string;
  codeUrl: string;
  usageUrl: string;
  creationUrl: string;
  /** ケース一覧（Notion の子ページ）があるか。あればカードから明細を開ける */
  hasCases: boolean;
}

interface Run {
  id: string;
  url: string;
  title: string;
  project: string;
  cmdb: string;
  month: string; // YYYY-MM
  runDate: string;
  count: number | null;
  manualHours: number | null;
  singleHours: number | null;
  multiHours: number | null;
  workers: number | null;
  runner: string;
  note: string;
}

type Period = 'month' | 'all';

const ALL = '全体';
const now = new Date();
const CURRENT_MONTH = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

/** 自動化時間（h）：マルチの実測があればマルチ、無ければシングル */
const autoHoursOf = (r: Run) => r.multiHours ?? r.singleHours;

interface Effect { count: number; manualHours: number; autoHours: number }

/** 件数は全実行の合計。工数・時間は「手動工数と自動化時間の両方がある実行」だけを合計し、合計どうしで比率を出す */
function effectOf(runs: Run[]): Effect {
  const e: Effect = { count: 0, manualHours: 0, autoHours: 0 };
  for (const r of runs) {
    e.count += r.count ?? 0;
    const auto = autoHoursOf(r);
    if (r.manualHours == null || auto == null) continue;
    e.manualHours += r.manualHours;
    e.autoHours += auto;
  }
  return e;
}

const reductionOf = (e: Effect) => (e.manualHours > 0 ? (e.manualHours - e.autoHours) / e.manualHours : null);
const multipleOf = (e: Effect) => (e.autoHours > 0 && e.manualHours > 0 ? e.manualHours / e.autoHours : null);

const fmtNum = (n: number | null, digits = 0) => (n == null ? '—' : n.toLocaleString('ja-JP', { maximumFractionDigits: digits }));
const fmtHours = (h: number) => `${fmtNum(Math.round(h * 10) / 10, 1)} h`;
/** h 表示（明細用。小数2桁まで） */
const fmtH = (h: number | null) => (h == null ? '—' : `${fmtNum(h, 2)} h`);
const fmtPct =(r: number | null) => (r == null ? '—' : `${(r * 100).toFixed(1)}%`);
const fmtTimes = (r: number | null) => (r == null ? '—' : `${r.toFixed(1)} 倍`);
const fmtMonth = (m: string) => (m ? m.replace('-', '/') : '—');
const isUrl = (s: string) => /^https?:\/\//i.test(s);
const openUrl = (url: string) => { if (url) window.open(url, '_blank', 'noopener,noreferrer'); };

function Box({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  return (
    <div className={`${CARD} overflow-hidden`}>
      <CardHeader title={title} sub={sub} />
      <div className="overflow-x-auto">{children}</div>
    </div>
  );
}

function StatCard({ label, value, sub, strong }: { label: string; value: string; sub?: string; strong?: boolean }) {
  return (
    <div className={`border rounded-xl p-3 flex flex-col ${strong ? 'bg-emerald-50 border-emerald-200' : 'bg-white border-neutral-200'}`}>
      <div className="text-xs text-neutral-500">{label}</div>
      <div className={`flex-1 flex items-center justify-center text-2xl font-bold py-1 ${strong ? 'text-emerald-700' : 'text-neutral-800'}`}>{value}</div>
      <div className="h-4 text-[11px] text-neutral-400 text-center">{sub}</div>
    </div>
  );
}

function LinkButton({ label, url }: { label: string; url: string }) {
  return isUrl(url) ? (
    <a href={url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-900 hover:underline">
      {label}<ExternalLink size={11} />
    </a>
  ) : (
    <span title="URL 未設定" className="text-xs text-neutral-300 cursor-not-allowed">{label}</span>
  );
}

function ProjectCard({ p, onOpen }: { p: Project; onOpen?: () => void }) {
  const rate = p.total && p.done != null ? Math.min(p.done / p.total, 1) : null;
  return (
    <div
      className={`${CARD} flex flex-col ${onOpen ? `cursor-pointer hover:border-neutral-400 ${ROW_FOCUS}` : ''}`}
      {...(onOpen ? { ...clickableRowProps(onOpen), title: 'クリックでケースごとの自動化状況を表示' } : {})}
    >
      <div className="px-4 pt-4 flex items-center gap-2">
        <h3 className="text-sm font-bold text-neutral-800">{p.name}</h3>
        {p.stage && <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700">{p.stage}</span>}
        {onOpen && <span className="ml-auto text-[11px] text-neutral-400">ケース一覧 ›</span>}
      </div>
      <div className="px-4 py-3 flex-1 space-y-3">
        {rate != null && (
          <div className="flex items-end gap-3">
            <div className="text-2xl font-bold text-emerald-700 leading-none">{fmtPct(rate)}</div>
            <div className="flex-1 pb-1">
              <div className="text-[11px] text-neutral-400 text-right mb-1">自動化率 {fmtNum(p.done)} / {fmtNum(p.total)} 件</div>
              <div className="h-1.5 rounded-full bg-neutral-100 overflow-hidden">
                <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${rate * 100}%` }} />
              </div>
            </div>
          </div>
        )}
        {p.checkItems.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {p.checkItems.map((item, i) => (
              <span key={i} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800">
                <CheckCircle2 size={11} className="text-emerald-600 shrink-0" />{item}
              </span>
            ))}
          </div>
        )}
        {p.nextStep && (
          <div className="text-xs text-neutral-600"><span className="text-neutral-400">次のステップ：</span><span className="whitespace-pre-wrap">{p.nextStep}</span></div>
        )}
      </div>
      <div className="px-4 py-2.5 border-t border-neutral-100 flex items-center gap-4">
        <LinkButton label="コード" url={p.codeUrl} />
        <LinkButton label="利用手順" url={p.usageUrl} />
        <LinkButton label="作成手順" url={p.creationUrl} />
      </div>
    </div>
  );
}

const selectCls = 'border border-neutral-300 rounded-md px-2 py-1 text-xs bg-white';

export default function PlaywrightAutomation({ reloadKey }: { reloadKey: number }) {
  const [data, setData] = useState<{ projects: Project[]; runs: Run[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>('month');
  const [month, setMonth] = useState(CURRENT_MONTH);
  const [project, setProject] = useState(ALL);
  // ケース一覧を開いているプロジェクト
  const [caseProject, setCaseProject] = useState<Project | null>(null);

  useEffect(() => {
    setError(null);
    fetch(`/api/quality/playwright${reloadKey > 0 ? '?refresh=1' : ''}`)
      .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((d) => setData(d))
      .catch(() => setError('読み込みに失敗しました'));
  }, [reloadKey]);

  const runs = data?.runs ?? [];
  const projectNames = useMemo(
    () => [...new Set([...(data?.projects ?? []).map((p) => p.name), ...runs.map((r) => r.project).filter(Boolean)])].sort(),
    [data, runs],
  );
  const months = useMemo(() => [...new Set([CURRENT_MONTH, ...runs.map((r) => r.month).filter(Boolean)])].sort().reverse(), [runs]);

  const byProject = useMemo(() => (project === ALL ? runs : runs.filter((r) => r.project === project)), [runs, project]);
  const scoped = useMemo(() => (period === 'all' ? byProject : byProject.filter((r) => r.month === month)), [byProject, period, month]);
  const effect = useMemo(() => effectOf(scoped), [scoped]);

  // 月次推移は期間・プロジェクトの切替に関係なく全実行で集計する
  const monthly = useMemo(() => {
    const ms = [...new Set(runs.map((r) => r.month).filter(Boolean))].sort();
    return ms.map((m) => {
      const e = effectOf(runs.filter((r) => r.month === m));
      return { month: fmtMonth(m), e, manual: Math.round(e.manualHours * 10) / 10, auto: Math.round(e.autoHours * 10) / 10 };
    });
  }, [runs]);

  const threadRows = useMemo(() => scoped.filter((r) => r.singleHours != null && r.multiHours != null && r.multiHours > 0), [scoped]);

  if (!data) {
    return error ? <ErrorAlert message={error} /> : (
      <div className="flex items-center justify-center py-20 text-neutral-400"><Loader2 size={20} className="animate-spin mr-2" />読み込み中...</div>
    );
  }

  if (caseProject) {
    return <PlaywrightCaseList projectId={caseProject.id} projectName={caseProject.name} reloadKey={reloadKey} onBack={() => setCaseProject(null)} />;
  }

  const scopeLabel = `${period === 'all' ? '累計' : fmtMonth(month)}・${project}`;

  return (
    <div className="space-y-4">
      {/* 月次推移 */}
      <Box title="月次推移">
        <div className="h-56 p-3 overflow-hidden">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={monthly} barGap={2} barCategoryGap="12%" margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" vertical={false} />
              <XAxis dataKey="month" tick={{ fontSize: 11 }} stroke="#a3a3a3" />
              <YAxis tick={{ fontSize: 10 }} stroke="#a3a3a3" />
              <Tooltip cursor={{ fill: 'rgba(15,23,42,0.04)' }} contentStyle={{ borderRadius: 8, fontSize: 12, border: '1px solid #e5e7eb' }} formatter={(v) => `${v} h`} />
              <Legend iconSize={8} wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="manual" name="手動工数" fill="#94a3b8" radius={[4, 4, 0, 0]} maxBarSize={56} isAnimationActive={false} />
              <Bar dataKey="auto" name="自動化時間" fill="#059669" radius={[4, 4, 0, 0]} maxBarSize={56} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <table className="w-full text-xs border-t border-neutral-100">
          <thead>
            <tr className={TABLE_HEAD_ROW}>
              <th className="text-left px-3 py-2 font-medium">対象月</th>
              <th className="text-right px-3 py-2 font-medium">実行件数</th>
              <th className="text-right px-3 py-2 font-medium">手動工数</th>
              <th className="text-right px-3 py-2 font-medium">自動化時間</th>
              <th className="text-right px-3 py-2 font-medium">削減率</th>
              <th className="text-right px-3 py-2 font-medium">倍率</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-50">
            {[...monthly].reverse().map((m) => (
              <tr key={m.month}>
                <td className="px-3 py-2 text-neutral-700">{m.month}</td>
                <td className="text-right px-3 py-2">{fmtNum(m.e.count)}</td>
                <td className="text-right px-3 py-2">{fmtHours(m.e.manualHours)}</td>
                <td className="text-right px-3 py-2">{fmtHours(m.e.autoHours)}</td>
                <td className="text-right px-3 py-2 font-bold text-emerald-700">{fmtPct(reductionOf(m.e))}</td>
                <td className="text-right px-3 py-2 font-bold text-emerald-700">{fmtTimes(multipleOf(m.e))}</td>
              </tr>
            ))}
            {monthly.length === 0 && <tr><td colSpan={6} className="text-center py-8 text-neutral-400">データなし</td></tr>}
          </tbody>
        </table>
      </Box>

      {/* プロジェクト */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {data.projects.map((p) => <ProjectCard key={p.id} p={p} onOpen={p.hasCases ? () => setCaseProject(p) : undefined} />)}
        {data.projects.length === 0 && <div className={`${CARD} p-6 text-center text-sm text-neutral-400 md:col-span-2`}>プロジェクトが登録されていません</div>}
      </div>

      {/* ここから下は 月次／累計・プロジェクトの切替に連動 */}
      <div className="rounded-xl border border-neutral-200 bg-neutral-50/60 p-3 space-y-4">
        {/* 効果サマリー */}
        <div className={`${CARD} p-4 space-y-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-neutral-800 mr-2">実際の効果</h3>
            <div className="inline-flex rounded-md border border-neutral-300 overflow-hidden text-xs">
              {(['month', 'all'] as const).map((p) => (
                <button key={p} type="button" onClick={() => setPeriod(p)} className={`px-3 py-1 ${period === p ? 'bg-neutral-900 text-white' : 'bg-white text-neutral-600 hover:bg-neutral-50'}`}>
                  {p === 'month' ? '月次' : '累計'}
                </button>
              ))}
            </div>
            {period === 'month' && (
              <select aria-label="対象月" value={month} onChange={(e) => setMonth(e.target.value)} className={selectCls}>
                {months.map((m) => <option key={m} value={m}>{fmtMonth(m)}</option>)}
              </select>
            )}
            <select aria-label="プロジェクト" value={project} onChange={(e) => setProject(e.target.value)} className={selectCls}>
              {[ALL, ...projectNames].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <span className="ml-auto text-xs text-neutral-400">{scopeLabel}：実行 {scoped.length} 回</span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <StatCard label="実行件数" value={fmtNum(effect.count)} sub="件" />
            <StatCard label="手動工数" value={fmtHours(effect.manualHours)} sub="以前の手動テスト" />
            <StatCard label="自動化時間" value={fmtHours(effect.autoHours)} sub="マルチ優先" />
            <StatCard strong label="工数削減率" value={fmtPct(reductionOf(effect))} sub="(手動 − 自動) ÷ 手動" />
            <StatCard strong label="効率倍率" value={fmtTimes(multipleOf(effect))} sub="手動 ÷ 自動" />
          </div>
        </div>

        {/* シングル vs マルチ */}
        <Box title={`シングル vs マルチ（${scopeLabel}）`}>
          <table className="w-full text-xs">
            <thead>
              <tr className={TABLE_HEAD_ROW}>
                <th className="text-left px-3 py-2 font-medium">案件名</th>
                <th className="text-left px-3 py-2 font-medium w-28">プロジェクト</th>
                <th className="text-right px-3 py-2 font-medium w-20">実行件数</th>
                <th className="text-right px-3 py-2 font-medium w-20">workers</th>
                <th className="text-right px-3 py-2 font-medium w-24">シングル</th>
                <th className="text-right px-3 py-2 font-medium w-24">マルチ</th>
                <th className="text-right px-3 py-2 font-medium w-20">高速化</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-50">
              {threadRows.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 text-neutral-800">{r.title || '—'}</td>
                  <td className="px-3 py-2 text-neutral-600">{r.project || '—'}</td>
                  <td className="text-right px-3 py-2">{fmtNum(r.count)}</td>
                  <td className="text-right px-3 py-2">{fmtNum(r.workers)}</td>
                  <td className="text-right px-3 py-2">{fmtH(r.singleHours)}</td>
                  <td className="text-right px-3 py-2">{fmtH(r.multiHours)}</td>
                  <td className="text-right px-3 py-2 font-bold text-emerald-700">{fmtTimes(r.singleHours! / r.multiHours!)}</td>
                </tr>
              ))}
              {threadRows.length === 0 && <tr><td colSpan={7} className="text-center py-8 text-neutral-400">データなし</td></tr>}
            </tbody>
          </table>
        </Box>

        {/* 実行明細 */}
        <Box title={`実行明細（${scopeLabel}・${scoped.length} 回）`}>
          <table className="w-full text-xs">
            <thead>
              <tr className={TABLE_HEAD_ROW}>
                <th className="text-left px-3 py-2 font-medium w-20">対象月</th>
                <th className="text-left px-3 py-2 font-medium">案件名</th>
                <th className="text-left px-3 py-2 font-medium w-28">プロジェクト</th>
                <th className="text-left px-3 py-2 font-medium w-44">実行日</th>
                <th className="text-right px-3 py-2 font-medium w-20">実行件数</th>
                <th className="text-right px-3 py-2 font-medium w-20">手動</th>
                <th className="text-right px-3 py-2 font-medium w-20">自動化</th>
                <th className="text-left px-3 py-2 font-medium w-20">実行者</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-50">
              {scoped.map((r) => {
                const auto = autoHoursOf(r);
                return (
                  <tr key={r.id} {...clickableRowProps(() => openUrl(r.url))} className={`cursor-pointer hover:bg-neutral-50 ${ROW_FOCUS}`}>
                    <td className="px-3 py-2 text-neutral-500">{fmtMonth(r.month)}</td>
                    <td className="px-3 py-2 text-neutral-800">{r.title || '—'}</td>
                    <td className="px-3 py-2 text-neutral-600">{r.project || '—'}</td>
                    <td className="px-3 py-2 text-neutral-500">{r.runDate || '—'}</td>
                    <td className="text-right px-3 py-2">{fmtNum(r.count)}</td>
                    <td className="text-right px-3 py-2">{r.manualHours == null ? '—' : `${fmtNum(r.manualHours, 1)} h`}</td>
                    <td className="text-right px-3 py-2">{fmtH(auto)}</td>
                    <td className="px-3 py-2 text-neutral-600">{r.runner || '—'}</td>
                  </tr>
                );
              })}
              {scoped.length === 0 && <tr><td colSpan={8} className="text-center py-8 text-neutral-400">データなし</td></tr>}
            </tbody>
          </table>
        </Box>
      </div>
    </div>
  );
}
