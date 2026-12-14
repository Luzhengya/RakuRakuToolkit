// カテゴリの選択 (ケーステンプレートの一覧からのみ選ぶ)。新規・コピー作成・編集で共用。
// 一覧に無い既存値 (旧データ) は編集時に消えないよう「(旧値)」として残す。変更すれば一覧の値になる。
import { TC_CATEGORY_OPTIONS } from './testcaseFields';

export default function CategorySelect({ value, onChange, className }: {
  value: string;
  onChange: (v: string) => void;
  className?: string;
}) {
  const legacy = value && !(TC_CATEGORY_OPTIONS as readonly string[]).includes(value);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={className}>
      <option value="">-</option>
      {legacy && <option value={value}>{value}（旧値）</option>}
      {TC_CATEGORY_OPTIONS.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}
