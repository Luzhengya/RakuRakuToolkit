# 調書管理ツール 管理業務タブ：ケースの中分類・小分類とフロー図のノード名の不一致一覧（ケース修正用）。
# gen_flow.py が temp/case_gap_wreport_admin_base.md として出力する。
# ルールは admin_tree.py の冒頭を参照（ノード名＝中分類、ボタン＝小分類と完全一致）
import collections
import admin_tree as A

# 改名前の中分類 → ノード名（「画面」「（ポップアップ）」を付けるだけで済まないもの）
RENAMED = {
    'ログイン': 'ログイン画面',
    '会員検索（ダイアログ）': '会員検索（ポップアップ）',
    '信用調書管理（過去の調査案件一覧）': '過去調査案件一覧（ポップアップ）',
    '評価XML ファイル アップロード（ダイアログ）': '評価XML ファイル アップロード（ポップアップ）',
}

screens, buttons = [], collections.defaultdict(list)


def walk(n, screen=None):
    if n.get('ref'):
        return
    if n['fn']:
        buttons[screen].append(n['label'])
    else:
        screen = n['label']
        screens.append(screen)
    for k in n['kids']:
        walk(k, screen)


walk(A.ADMIN)
walk(A.ADMIN_COMMON)


def to_node(chu):
    for x in (chu, RENAMED.get(chu), chu + '画面', chu + '（ポップアップ）'):
        if x in screens:
            return x
    return None


def write(rows, path):
    """rows = [(件数, {大,中,小,機,カ})]"""
    rows = [(c, r) for c, r in rows if r['大'] != '開発確認用' and '【' not in r['大']]
    chu_cnt = collections.Counter()
    sho = collections.defaultdict(collections.Counter)  # ノード名 → 小分類（ボタンに当たらないもの）
    for c, r in rows:
        node = to_node(r['中'])
        if r['中'] != node:
            chu_cnt[(r['中'], node)] += c
        if node and r['小'] not in buttons[node]:
            sho[node][r['小']] += c

    out = ['# 調書管理ツール 管理業務：ケースとフロー図の不一致一覧（ケース修正用）', '',
           f'- 対象：大分類が 開発確認用・商品【入口】 以外のケース {sum(c for c, _ in rows)} 件',
           '- ルール：中分類＝図の画面名。小分類が その画面のボタン名と完全一致すればボタン、それ以外は画面に付く', '',
           '## 1. 中分類の修正（図の画面名と違うもの）', '',
           '| 現在の中分類 | 図の画面名（修正後） | 件数 |', '|---|---|---|']
    for (chu, node), c in sorted(chu_cnt.items(), key=lambda x: (x[0][1] is None, -x[1])):
        out.append(f'| {chu or "（空）"} | {node or "**該当なし（要確認）**"} | {c} |')

    out += ['', '## 2. 画面ごとのボタン名と、ボタンに当たらない小分類', '',
            '- 「候補」＝小分類とボタン名の一方がもう一方を含むもの（同じボタンの表記ゆれの可能性）。',
            '- 候補なしの小分類は、入力項目・表示項目なら画面に付くので修正不要。ボタンのつもりなら小分類をボタン名に揃える。', '']
    for s in screens:
        if not buttons[s] and not sho[s]:
            continue
        out.append(f'### {s}')
        out.append('- ボタン：' + ('、'.join(f'［{b}］' for b in buttons[s]) or '（なし）'))
        if sho[s]:
            out += ['', '| 小分類 | 件数 | 候補 |', '|---|---|---|']
            for x, c in sorted(sho[s].items(), key=lambda kv: -kv[1]):
                cand = [b for b in buttons[s] if x and (x in b or b in x)]
                out.append(f'| {x or "（空）"} | {c} | {"、".join(cand)} |')
        out.append('')

    open(path, 'w', encoding='utf-8', newline='\n').write('\n'.join(out))
