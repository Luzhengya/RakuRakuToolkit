import { Fragment, type ReactNode } from 'react';
import { ArrowDown, CornerLeftUp } from 'lucide-react';

// AI資料の先頭に出す作業フロー（テストケース作成〜フィードバック）。内容は固定

type Actor = 'human' | 'ai' | 'both';

const TONE: Record<Actor, string> = {
  human: 'bg-amber-50 border-amber-300',
  ai: 'bg-blue-50 border-blue-300',
  both: 'bg-white border-neutral-300',
};
const LEGEND: [Actor, string][] = [['human', '人の作業'], ['ai', 'AI（スキル）の作業'], ['both', '共通']];

function Step({ no, actor, children }: { no?: number; actor: Actor; children: ReactNode }) {
  return (
    <div className={`w-full rounded-lg border px-3 py-2 text-xs text-neutral-800 text-center break-words ${TONE[actor]}`}>
      {no != null && <span className="font-bold mr-1.5">{no}.</span>}
      {children}
    </div>
  );
}

function Down({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-1 py-1 text-[11px] text-neutral-500">
      <ArrowDown size={14} className="text-neutral-400" />{label}
    </div>
  );
}

const Skill = ({ name }: { name: string }) => <code className="font-mono font-bold text-blue-700">{name}</code>;

export default function AiWorkflow() {
  const before: ReactNode[] = [
    <Step no={1} actor="both">案件受領</Step>,
    <Step no={2} actor="human">資料を指定の作業ディレクトリに整理</Step>,
    // 3 は人と AI が同時に進める
    <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-lg border border-dashed border-neutral-300 p-2">
      <div className="sm:col-span-2 text-center text-[11px] text-neutral-500"><span className="font-bold mr-1.5">3.</span>同時に実施</div>
      <Step actor="human">案件内容を確認</Step>
      <Step actor="ai"><Skill name="testcenter-testcase-builder-new" /> を実行してテストケースを作成</Step>
    </div>,
    <Step no={4} actor="human">AIの成果物をレビューして修正</Step>,
  ];
  return (
    <div className="p-4">
      <div className="flex flex-wrap justify-center gap-4 mb-3 text-[11px] text-neutral-500">
        {LEGEND.map(([actor, label]) => (
          <span key={actor} className="inline-flex items-center gap-1.5">
            <span className={`w-3 h-3 rounded-sm border ${TONE[actor]}`} />{label}
          </span>
        ))}
      </div>
      <div className="max-w-xl mx-auto">
        {before.map((step, i) => <Fragment key={i}>{step}<Down /></Fragment>)}
        {/* 5・6 は高リスクが解消されるまで繰り返す */}
        <div className="flex items-stretch rounded-lg border border-dashed border-red-300 p-2 gap-2">
          <div className="flex-1 min-w-0">
            <Step no={5} actor="ai"><Skill name="testcenter-testcase-reviewer-new" /> を実行して最終成果物をレビュー</Step>
            <Down />
            <Step no={6} actor="human">指摘を修正</Step>
          </div>
          <div className="w-24 shrink-0 flex flex-col items-center justify-center gap-1 border-l border-red-200 pl-2 text-[11px] text-red-600 text-center">
            <CornerLeftUp size={16} />高リスクが解消されるまで再レビュー
          </div>
        </div>
        <Down label="高リスク解消" />
        <Step no={7} actor="human">テスト開始</Step>
        <Down />
        <Step no={8} actor="both">データを集計してフィードバック</Step>
      </div>
    </div>
  );
}
