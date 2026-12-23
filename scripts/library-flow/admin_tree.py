# 調書管理ツール（wreport_admin_base）のフロー（ツリー）定義。gen_flow.py から読み込む。
# 書き方は entry_tree.py と同じ（N=画面 / F=［機能］ / C=条件）。
# case の大分類は「共通」「調査機関名」「付帯サービス名」「商品【入口】」（旧申込画面）「開発確認用」。
#
# 管理業務タブ：画面 → ボタン → 画面 の遷移図（wreport_admin のソースから抽出。基準コミット 63e8fab）
#   ・ノートは「ソースの位置／表示条件」
#   ・色（tone）：画面＝黄 screen／ポップアップ＝白 popup／PDF・ファイル＝青・太枠 file／ボタン＝青 button／共通＝橙 common
#   ・同じ画面へ複数の場所から行ける場合は、ログインからの経路が最も短い場所（申込履歴側を優先）で1回だけ展開し、
#     ほかの場所には参照ノード（R）を置く
#   ・「戻る／閉じる」で元の画面へ戻るだけのボタン、入力項目、ページング、並び替えは描かない
#   ・ノード名＝ケースの中分類。画面は「〜画面」、ポップアップは「〜（ポップアップ）」、メニューは「メニュー」（link() で付ける）
#   ・ケースの割り当て（link()）。大分類・機能名は見ない（開発確認用と 商品【入口】 は除く）：
#       画面＝中分類がノード名のケース（子のボタンに当たる分を除く）
#       ボタン＝中分類が直近の画面のノード名 かつ 小分類がボタン名（完全一致）のケース。
#              ただしカテゴリ＝初期状態確認・画面項目確認 は画面に残す
#       検索結果一覧画面＝［検索開始］の後ろに自動で置く（B('検索開始', kids=[...]) の kids は一覧の行内ボタンとしてその下に入る）。中分類が元の画面 かつ 小分類＝検索結果一覧 のケース
from entry_tree import N, F, C, P, MENU, KANRI, S1, OLD, S2, S3, S4

V = 'inner_search.vm'  # よく使うソース名
EXCL = '【|開発確認用'  # 管理業務タブに入れない大分類（旧申込画面 の 商品【入口】、開発確認用）
SCREEN_ONLY = '初期状態確認|画面項目確認'  # ボタン名の小分類でも画面に残すカテゴリ
LIST = '検索結果一覧'  # 検索開始の後ろに「検索結果一覧画面」を置く。ケースは 中分類＝元の画面 かつ 小分類＝検索結果一覧


def S(label, note='', kids=(), tone='screen'):
    """画面。tone：screen＝画面（黄）／popup＝ポップアップ（白）／file＝PDF・ファイル（青・太枠）／common＝共通（橙）"""
    return N(label, kids=kids, note=note, keep=True, tone=tone)


def B(label, src, cond='', kids=()):
    """ボタン（青。ラベルはボタン名のみ）。src＝ソースの位置、cond＝表示条件"""
    return N(label, kids=kids, fn=True, note=src + (f'／条件：{cond}' if cond else ''), keep=True, tone='button')


def R(label):
    """別の場所で展開済みの画面への参照"""
    return N(label, ref=True, keep=True)


def popup(label, kids=()):
    return S(label, kids=kids, tone='popup')


def upload(target, src, cond, up, btn=None, start=True):
    """アップロード用ポップアップを開くボタン。ポップアップ内は［登録開始］［登録キャンセル］"""
    kids = ([B('登録開始', up)] if start else []) + [B('登録キャンセル', up)]
    return B(btn or f'{target} アップロードする／登録キャンセルする', src, cond,
             kids=[popup(f'{target} ファイル アップロード', kids)])


# ════ 管理業務 ════
K, M = '信用調書管理', 'inner_manager.vm'
EV, EVV = '評価詳細情報', 'inner_xml_Evaluate.vm'
UPD = 'updateFlg≥2 かつ updateBtn'


def eval_pdf(name, src):
    """評価画面の［PDF出力（利用者）］→ 調書評価書PDF"""
    return B('PDF出力（利用者）', src, kids=[S(name, tone='file')])


EVAL_UNI = S('評価詳細（統一format）', note='inner_new_Evaluate_user.vm（新しいウィンドウ）', kids=[
    B('中国語／日本語に切り替え', 'inner_new_Evaluate_user.vm:1216', '中国語・日本語の HTML が両方ある'),
    B('修正内容を保存', 'inner_new_Evaluate_user.vm:1225', '日本語表示'),
    eval_pdf('調書評価書PDF（統一format）', 'inner_new_Evaluate_user.vm:1838'),
])
EVAL_UNI2 = S('評価詳細（統一format2）', note='unified_format/inner_new_Evaluate_user.vm（新しいウィンドウ）', kids=[
    B('中国語／日本語に切り替え', 'unified_format/inner_new_Evaluate_user.vm:1156'),
    B('修正内容を保存', 'unified_format/inner_new_Evaluate_user.vm:1165', '日本語表示'),
    eval_pdf('調書評価書PDF（統一format2）', 'unified_format/inner_new_Evaluate_user.vm:1778'),
])
EVAL_PDFPAGE = S('評価詳細（PDFページ）', note='unified_format2/inner_new_Evaluate_user.vm（新しいウィンドウ）', kids=[
    B('修正内容を保存', 'unified_format2/inner_new_Evaluate_user.vm:1252'),
    eval_pdf('調書評価書PDF（PDFページ）', 'unified_format2/inner_new_Evaluate_user.vm:1865'),
])
EVAL_VBA = S('評価詳細（中国簡易ナビ）', note='vba/inner_new_Evaluate_user.vm（新しいウィンドウ）', kids=[
    B('中国語／日本語に切り替え', 'vba/inner_new_Evaluate_user.vm:1342'),
    B('☆ 星評価', 'vba/inner_new_DataDetail.vm:95'),
    B('修正内容を保存', 'vba/inner_new_Evaluate_user.vm:1351'),
    eval_pdf('調書評価書PDF（中国簡易ナビ）', 'vba/inner_new_Evaluate_user.vm:1958'),
])

EVALUATE = S(EV, note=f'{EVV}（新しいウィンドウ）', kids=[
    B('過去の調査案件', f'{EVV}:10202', '調査実施回数≥2', kids=[popup('過去調査案件一覧（評価詳細情報）', [
        B('受付番号', f'{EVV}:9302', kids=[R(K)]),
        B('調書要望', f'{EVV}:9310', 'その行に格付XMLがある', kids=[R(EV)]),
    ])]),
    B('不安情報(あり/なし)', f'{EVV}:10203', '0件のときは押せない', kids=[
        S('不安情報', note='disturbing_information.vm（新しいウィンドウ、表示のみ）')]),
    B('限度額算出', f'{EVV}:10264', 'serviceId 811〜883 かつ limitShowType==2 または hopeLimitflg=="1"'),
    B('添付資料', f'{EVV}:10325', kids=[popup('添付資料のアップロード一覧', [
        B('登録開始', f'{EVV}:12456'), B('ファイル名（ダウンロード）', f'{EVV}:12477'), B('削除', f'{EVV}:12481')])]),
    *[B(x, f'{EVV}:10804〜', '財務 11〜54／定性 JSBIZ 61〜610・CTC 71〜79') for x in ('評点の◀', '評点の▶')],
    *[B(x, f'{EVV}:12338〜12346', 'wfStatus × 担当者/承認者 × evaluateFlg≥2')
      for x in ('申請', '申請取消', '承認', '承認取消', '差し戻し')],
    B('保存', f'{EVV}:12405', 'ワークフローと同じ'),
    B('PDF出力（社内）', f'{EVV}:12411', 'DB に保存済みのデータがある'),
    B('PDF出力（利用者）', f'{EVV}:12415', 'DB に保存済みのデータがある', kids=[
        S('評価詳細（利用者）', note='inner_xml_Evaluate_user.vm', kids=[
            eval_pdf('調書評価書（PDF帳票）', 'inner_xml_Evaluate_user.vm:3370')])]),
])

KANRI_SCREEN = S(K, note=M, kids=[
    # 受付番号
    B('検索', f'{M}:5113'),
    B('申込内容詳細', f'{M}:5118', '申込番号がある', kids=[
        S('信用調書申込内容詳細情報', note='inner_detail.vm', kids=[
            B('申込会員連絡先の登録／更新', 'inner_detail.vm:571', UPD),
            B('与信指標の出力の登録／更新', 'inner_detail.vm:793', UPD),
            B('調査対象企業URL', 'inner_detail.vm:685', '外部サイトを新しいウィンドウで開く'),
        ])]),
    # 申込情報
    B('変動通知 内容詳細', f'{M}:5305', 'riskflg==1 かつ完了', kids=[
        S('モニタリング情報', note='inner_RiskContent.vm（新しいウィンドウ）', kids=[
            B('翻译', 'inner_RiskContent.vm:124', 'flag==1'),
            B('履歴出力', 'inner_RiskContent.vm:134', 'データがある')])]),
    B('変動通知 再開', f'{M}:5307', 'expirationFlg==1 かつ完了', kids=[popup('変更通知サービスを再開', [
        B('確認', f'{M}:6771'), B('中止', f'{M}:6772')])]),
    B('変動通知 有効期間変更', f'{M}:5310', 'extendFlg==1 かつ完了', kids=[popup('変更通知サービス有効期間変更', [
        B('確認', f'{M}:6816'), B('キャンセル', f'{M}:6817')])]),
    B('申込情報の更新', f'{M}:5446', 'updateFlg 2〜3 かつ updateBtn'),
    # 申込追加情報
    B('申込追加情報の登録／更新', f'{M}:5481', UPD),
    # 調書情報
    B('過去の調査案件', f'{M}:6063', '調査実施回数≥2', kids=[
        popup('過去調査案件一覧', kids=[
            B('受付番号', f'{M}:1403', kids=[R(K)]),
            B('調書要望', f'{M}:1411', 'その行に格付XMLがある', kids=[R(EV)]),
            B('紐付', f'{M}:1414', 'その行に格付XML・納品日あり、簡易ナビ以外、決算期が直近3年、本案件以外', kids=[
                popup('財務大数選択', [B('簡易財務', f'{M}:7296'), B('完全財務', f'{M}:7297')])]),
        ])]),
    B('格付sheet 調書データ詳細', f'{M}:6085', '格付XMLがある かつ evaluateFlg≥1', kids=[
        S('調書データ詳細情報表示', note='inner_xml_detail.vm（表示のみ）')]),
    B('格付sheet 調書要望', f'{M}:6088', '格付XMLがある かつ evaluateFlg≥1', kids=[R(EV)]),
    upload('格付sheet', f'{M}:6090', 'evaluateFlg≥2', f'{M}:6746'),
    B('格付sheet PDFページ', f'{M}:6095', '格付XMLがある', kids=[R('評価詳細（PDFページ）')]),
    B('格付sheet 格付XMLダウンロード', f'{M}:6100', '格付XMLがある'),
    upload('日本語格付XML', f'{M}:6120', 'evaluateFlg≥2', f'{M}:6865'),
    upload('英語格付XML', f'{M}:6130', 'evaluateFlg≥2（一部のサービスは不可）', f'{M}:6913'),
    B('中国簡易ナビ 情報取得', f'{M}:6139', 'serviceId 5／963 のときだけ処理する'),
    B('中国簡易ナビ 調書要望', f'{M}:6141', 'qcc.xml がある', kids=[EVAL_VBA]),
    upload('中国簡易ナビ', f'{M}:6143', 'cancelflg==1', f'{M}:6954', btn='中国簡易ナビ 登録済→登録キャンセル', start=False),
    upload('簡易版コンプラチェック', f'{M}:6161', 'complianceFlg==1 かつ evaluateFlg≥1', f'{M}:7002'),
    B('簡易版コンプラチェック 調書要望', f'{M}:6171', 'complianceFlg==1 かつファイルがある', kids=[
        S('コンプライアンスチェック報告',
          note='compliance_check/inner_compliance.vm（新しいウィンドウ）', kids=[
            B('中国語／日本語に切り替え', 'compliance_check/inner_compliance.vm:358'),
            B('修正内容を保存', 'compliance_check/inner_compliance.vm:363', '日本語表示')])]),
    B('統一format 調書要望', f'{M}:6185', 'xmlHtmlCompelte かつ evaluateFlg≥1', kids=[EVAL_UNI]),
    B('統一format アップロードする／登録キャンセルする', f'{M}:6187', 'evaluateFlg≥2', kids=[
        S('調書データ ファイル アップロード（統一format）', note='dialog/dialog_manager.vm（ポップアップ）', tone='popup', kids=[
            B('登録開始', 'dialog/dialog_manager.vm:114'),
            B('登録キャンセル', 'dialog/dialog_manager.vm:114'),
            B('登録開始（再アップロード）', 'dialog/dialog_manager.vm:112', '登録済み'),
            B('ダウンロード（日文xml／日文html／中文xml／中文html）', 'dialog/dialog_manager.vm:52,65,78,91'),
            B('差分ダウンロード', 'dialog/dialog_manager.vm:35', '日中の HTML に差分がある')])]),
    B('統一format2 調書要望', f'{M}:6203', 'xmlHtmlCompelte2 かつ evaluateFlg≥1', kids=[EVAL_UNI2]),
    B('統一format2 アップロードする／登録キャンセルする', f'{M}:6205', 'evaluateFlg≥2', kids=[
        S('調書データ ファイル アップロード（統一format2）', note='dialog/dialog_manager2.vm（ポップアップ）', tone='popup', kids=[
            B('登録開始', 'dialog/dialog_manager2.vm:118'),
            B('登録キャンセル', 'dialog/dialog_manager2.vm:118'),
            B('登録開始（再アップロード）', 'dialog/dialog_manager2.vm:116', '登録済み'),
            B('ダウンロード（日文xml／日文html／中文xml／中文html）',
              'dialog/dialog_manager2.vm:52,65,78,91（ダウンロード対象は要実機確認：id が統一format と重複）'),
            B('差分ダウンロード', 'dialog/dialog_manager2.vm:35', '差分がある')])]),
    B('調書情報のみの登録／更新', f'{M}:6227', UPD),
    B('承認状況 詳細', f'{M}:6337', kids=[popup('承認状況詳細')]),
    B('工場評価担当者と工場評価承認者の設定', f'{M}:6344'),
    # 課金情報
    B('基本調査料口銭、請求額を計算', f'{M}:6439', 'updateFlg≥2'),
    B('課金情報の登録/更新', f'{M}:6497', UPD),
    # PDF・通知
    B('PDF1登録状態(日) ファイル名（ダウンロード）', f'{M}:6511'),
    B('PDF2登録状態(中) ファイル名（ダウンロード）', f'{M}:6524'),
    B('PDF3登録状態(英) ファイル名（ダウンロード）', f'{M}:6537'),
    upload('信用調書ファイル1(日)', f'{M}:6514', 'updateFlg≥2', f'{M}:6663',
           btn='PDF1登録状態(日) アップロードする／登録キャンセルする'),
    upload('信用調書ファイル2(中)', f'{M}:6527', 'updateFlg≥2', f'{M}:7179',
           btn='PDF2登録状態(中) アップロードする／登録キャンセルする'),
    upload('信用調書ファイル3(英)', f'{M}:6540', 'updateFlg≥2', f'{M}:7226',
           btn='PDF3登録状態(英) アップロードする／登録キャンセルする'),
    B('アップロード通知 メールを送信する／再送信する', f'{M}:6547', 'updateFlg≥2'),
    B('アップロード通知（簡易版コンプラチェック） メールを送信する／再送信する', f'{M}:6557',
      'updateFlg≥2 かつ complianceFlg==1 かつ status==200'),
    # アップロードファイル
    B('アップロードファイル会員 ファイル名（ダウンロード）', f'{M}:6571'),
    B('アップロードファイル（ツール） ファイル名（ダウンロード）', f'{M}:6583'),
    upload('企業情報資料', f'{M}:6586', 'updateFlg≥2', f'{M}:7252', btn='アップロードファイル（ツール） 登録フォーム表示'),
    # 完了情報
    B('完了情報の登録／更新', f'{M}:6593', UPD),
    B('完了情報の削除', f'{M}:6595', 'updateFlg≥2 かつ deleteBtn（再鑑済み かつ完了）'),
    B('更新履歴', f'{M}:6602', '申込番号がある', kids=[
        S('信用調書管理更新履歴', note='inner_manager_history.vm', kids=[
            B('検索開始', 'inner_manager_history.vm:195'),
            B('CSV出力', 'inner_manager_history.vm:197')])]),
    B('再鑑完了', f'{M}:6605', 'updateFlg==3 かつ未再鑑 かつ checkBtn'),
    B('申込キャンセル', f'{M}:6611', 'updateFlg≥2 かつ cancelBtn（確認ダイアログあり）'),
])

SEARCH = S('信用調書申込履歴', note=V, kids=[
    B('会員検索', f'{V}:974', kids=[popup('会員検索', kids=[
        B('検索開始', f'{V}:1014', kids=[
            B('選択', f'{V}:187', kids=[R('信用調書申込履歴')])])])]),
    B('検索開始', f'{V}:1338', kids=[
        B('受付番号', f'{V}:1475', kids=[KANRI_SCREEN]),
        B('格付sheet なし', f'{V}:1488', '未登録 かつ evaluateFlg≥2', kids=[
            popup('評価XML ファイル アップロード', kids=[
                B('登録開始', f'{V}:1568')])]),
        B('詳細', f'{V}:1491', '登録済み かつ evaluateFlg≥1', kids=[EVALUATE]),
        B('PDF', f'{V}:1495', '登録済み かつ evaluateFlg≥1', kids=[EVAL_PDFPAGE]),
    ]),
    B('CSV出力', f'{V}:1337'),
    B('CSVインポート', f'{V}:1339', kids=[S('CSVインポート', note='inner_CSVImport.vm（共通メニューなし）', kids=[
        B('登録開始', 'inner_CSVImport.vm:120')])]),
    B('検索条件クリア', f'{V}:1340'),
    B('月次チェック項目', f'{V}:1527', 'kakinManageFlg≥2 かつ検索結果がある', kids=[
        S('月次チェック項目', note='inner_monthcheck.vm（共通メニューなし）', kids=[
            B('CSV出力', 'inner_monthcheck.vm:207', 'kakinManageFlg≥3'),
            B('一括登録', 'inner_monthcheck.vm:208', 'kakinManageFlg≥3', kids=[popup('一括登録：CSVアップロード', [
                B('登録開始', 'inner_monthcheck.vm:226')])])])]),
])

HL = 'inner_hope_limit_manage.vm'
HOPE_LIMIT = S('限度額設定', note=HL, kids=[
    B('会員検索', f'{HL}:141', kids=[popup('会員検索（限度額設定）', [B('検索開始', f'{HL}:303', kids=[B('選択', f'{HL}:242')])])]),
    B('設定 変更', f'{HL}:158', '会員を選択済み', kids=[popup('限度額設定 確認', [B('はい', f'{HL}:265'), B('いいえ', f'{HL}:266')])]),
    B('設定を変更する', f'{HL}:212', '現在設定＝カスタマイズ与信限度額設定', kids=[
        S('限度額設定（数値設定画面）', note='inner_hope_limit_setting.vm（共通メニューなし）', kids=[
            *[B(x, 'inner_hope_limit_setting.vm:333〜355', '承認フローの権限')
              for x in ('申请', '申請取消', '承認', '承認取消', '差し戻し')]])]),
])

ST, SC = 'inner_staff.vm', 'inner_staff_create.vm'
STAFF = S('スタッフ管理', note=ST, kids=[
    B('新規作成', f'{ST}:125', 'staffManageFlg==3', kids=[S('スタッフ新規作成', note=SC, kids=[
        B('登録', f'{SC}:413', kids=[R('スタッフ情報詳細')])])]),
    B('検索開始', f'{ST}:126', kids=[
        B('ログインID', f'{ST}:181', '削除されていない行', kids=[S('スタッフ情報詳細', note=SC, kids=[
            B('変更', f'{SC}:413', 'staffManageFlg==3', kids=[S('スタッフ情報変更', note=SC, kids=[
                B('更新', f'{SC}:413', kids=[R('スタッフ情報詳細')])])])])]),
        B('削除', f'{ST}:189', 'staffManageFlg==3 かつ削除されていない行（確認ダイアログなし）'),
        B('恢復', f'{ST}:191', 'staffManageFlg==3 かつ削除済みの行'),
        B('パスワード再発行', f'{ST}:196', 'staffManageFlg==3 かつ削除されていない行', kids=[
            S('パスワード再発行', note='inner_staff_password.vm', kids=[
                B('発行', 'inner_staff_password.vm:115', kids=[R('スタッフ管理')])])]),
    ]),
    B('検索条件クリア', f'{ST}:127'),
    B('CSV出力', f'{ST}:204', 'staffManageFlg==3 かつ検索結果がある'),
])


def db_info(label, src, srcs, detail, update):
    """DB管理の企業情報一覧（検索開始／クリア／CSV出力／データ更新／企業名称）"""
    return S(label, note=src, kids=[
        B('検索開始', srcs[0], kids=[B('企業名称', srcs[5], '新しいウィンドウ', kids=[S(detail, note='表示のみ')])]),
        B('検索条件クリア', srcs[1]), B('CSV出力', srcs[2], 'データがある'),
        B('データ更新', srcs[3], 'dbManageFlg==1', kids=[S(update, kids=[B('登録開始', srcs[4])])]),
    ])


# ［ページ移動］は1つのボタンで、遷移先は「現在設定」の選択で変わる
DB = S('DB管理画面', note='inner_db_manage.vm', kids=[B('ページ移動', 'inner_db_manage.vm:62', '現在設定で遷移先が変わる', kids=[
    db_info('中国日系企業DB-企業情報', 'inner_company_jp_info.vm',
            [f'inner_company_jp_info.vm:{n}' for n in (318, 322, 317, 320)] + ['inner_companyJpInfo_CSVImport.vm:155',
                                                                             'inner_company_jp_info.vm:371'],
            '中国日系企業DB（企業情報詳細）', '中国日系企業DB（データ更新）'),
    db_info('中国企業不安情報-企業情報', 'inner_restless_info.vm',
            [f'inner_restless_info.vm:{n}' for n in (76, 80, 75, 78)] + ['inner_restless_csvImport.vm:166',
                                                                       'inner_restless_info.vm:136'],
            '中国企業不安情報（企業情報詳細）', '中国企業不安情報（データ更新）'),
])])

ME = 'inner_menu.vm'
ADMIN = S('ログイン画面', note='inner_login.vm', kids=[
    B('ログイン', 'inner_login.vm:265', kids=[
        SEARCH,
        S('メニュー', note=f'{ME}（各画面上部の iframe）', tone='common', kids=[
            B('限度額設定', f'{ME}:295', kids=[HOPE_LIMIT]),
            B('信用調書管理', f'{ME}:296', kids=[R(K)]),
            B('信用調書申込履歴', f'{ME}:297', kids=[R('信用調書申込履歴')]),
            B('再鑑待ち一覧', f'{ME}:298', kids=[S('信用調書管理再鑑待ち一覧', note='inner_confirmation_list.vm', kids=[
                B('表示', 'inner_confirmation_list.vm:116'),
                B('受付番号', 'inner_confirmation_list.vm:156', kids=[R(K)])])]),
            B('スタッフ管理', f'{ME}:301', 'staffManageFlg>1', kids=[STAFF]),
            B('DB管理', f'{ME}:304', kids=[DB]),
            B('ログアウト', f'{ME}:308', kids=[R('ログイン画面')]),
        ]),
    ]),
])

ADMIN_COMMON = S('全画面共通', tone='common', kids=[S(x, tone='common', kids=[S(y, tone='common') for y in ys]) for x, ys in [
    ('ログイン画面への切替画面（/report/innerJumpLogin.html）', []),
    ('未ログイン時の制御（全画面共通）', []),
    ('エラー画面', ['エラー画面（404エラー）', 'エラー画面（500エラー）', 'エラー画面（セッションタイムアウト）', 'エラー画面（変動通知完了エラー）']),
    ('ダウンロードエラー画面', ['ダウンロードエラー画面（/report/J_downloadError.html）', 'ダウンロードエラー画面（/report/downloadDetailError.html）']),
    ('調書PDF（共通ヘッダ・フッタ）', []),
    ('テスト用入口画面', [f'テスト用入口画面（/report/index{n}.html）' for n in (22, 33, 34)]),
]])


def name(label, tone):
    """ノード名＝中分類。画面は「〜画面」（既に「画面」を含むものはそのまま）、ポップアップは「〜（ポップアップ）」"""
    if tone == 'screen' and '画面' not in label:
        return label + '画面'
    if tone == 'popup' and not label.endswith('（ポップアップ）'):
        return label + '（ポップアップ）'
    return label


def link(n, screen=None):
    """ノード名を付け直し、ケースの条件を付ける（ファイル冒頭のルール）。ref は画面への参照なので画面名に揃える"""
    if n.get('ref'):
        n['label'] = name(n['label'], 'screen')
    elif n.get('list'):  # 検索結果一覧画面：中分類は元の画面のまま、小分類＝検索結果一覧
        n['own'] = [C(中=screen, 小=LIST, 大n=EXCL)]
    elif n['fn']:
        n['own'] = [C(中=screen, 小=n['label'], 大n=EXCL, カn=SCREEN_ONLY)] if screen else []
        if n['label'] == '検索開始' and screen:  # 検索後の一覧を画面として描く
            n['kids'] = [dict(S(LIST + '画面', kids=n['kids']), list=True)]  # 検索開始の kids＝一覧の行内ボタン
    else:
        n['label'] = screen = name(n['label'], n['tone'])
        n['own'] = [C(中=screen, 大n=EXCL)]
    for k in n['kids']:
        link(k, screen)
    # 件数は「自分の条件 − 直下の子の条件」で数えるため、一覧の中のボタンの条件を一覧・［検索開始］にも持たせる
    # （持たせないと、元の画面が一覧の中のケースを差し引けず二重に数える）
    if n.get('list'):
        n['own'] += [r for k in n['kids'] for r in k['own']]
    elif n['fn'] and n['kids'] and n['kids'][0].get('list'):
        n['own'] += n['kids'][0]['own']
    return n


link(ADMIN)
link(ADMIN_COMMON)

# ════ 旧申込画面（利用者向け。利用者端と同じ 商品【入口】） ════
def chain(prod, ent, s1_kids=()):
    p, ce = P(prod, ent), P('共通', ent)
    s4 = N(S4, own=[C(大=p, 中=S4)], com=[C(大=ce, 中=S4)])
    s3 = N(S3, own=[C(大=p, 中=S3)], com=[C(大=ce, 中=S3)], kids=[s4])
    s2 = lambda: N(S2, own=[C(大=p, 中=S2)], com=[C(大=ce, 中=S2)], kids=[s3])
    return [N(S1, own=[C(大=p, 中=S1)], com=[C(大=ce, 中=S1)], kids=list(s1_kids) + [s2()]),
            N('旧の申込画面（以前の入力フォーム）', own=[C(大=p, 中=OLD)], com=[C(大=ce, 中=OLD)], kids=[s2()])]


def product(label, prod, ent, detail=(), s1_kids=()):
    return N(label, own=[C(大=P(prod, ent), 中=MENU)], kids=chain(prod, ent, s1_kids) + list(detail))


LMC = P('共通', '利墨')
OLD_LM = N('利墨 連携ログイン', own=[C(大=LMC, 中='連携ログイン')], kids=[
    N('トップページ', own=[C(大=LMC, 中=MENU)], kids=[
        product('１．中国企業信用調査サービス', '中国企業信用調査サービス', '利墨'),
        product('２．中国企業簡易情報ナビ', '中国企業簡易情報ナビ', '利墨'),
        product('３．中国企業コンプラチェックレポート', '中国企業コンプラチェックレポート', '利墨'),
        product('４．海外信用調書', '海外信用調書', '利墨'),
        N(KANRI, own=[C(大s='【利墨】', 中=KANRI)]),
        N('中国企業攻めモン', own=[C(大=P('中国企業攻めモン', '利墨'), 中=MENU)], kids=[
            N('企業検索', own=[C(大s='【利墨】', 中='中国企業攻めモン')], kids=[
                N('企業詳細', own=[C(大=P('中国企業攻めモン', '利墨'), 中='中国企業攻めモン（企業詳細）')])])]),
    ]),
    N('外部連携からの申込内容確認への直接遷移', own=[C(大=P('中国企業信用調査サービス', '利墨'), 中='お申し込み内容の確認（外部直接遷移）')]),
])

RMC = P('共通', 'RM')
DT = lambda prod, chus, com=(): [N('その他詳細', own=[C(大=P(prod, 'RM'), 中=c) for c in chus], com=list(com))]
OLD_RM = N('RM会員 トップページ', own=[C(大=RMC, 中=MENU)], kids=[
    product('RM中国企業情報ナビ', 'RM中国企業情報ナビ', 'RM',
            detail=DT('RM中国企業情報ナビ', ['RM中国企業情報ナビ その他詳細'], com=[C(大=RMC, 中='RM中国企業情報ナビ その他詳細')])),
    product('RM中国簡易情報ナビ（簡易ナビ）', 'RM中国簡易情報ナビ（簡易ナビ）', 'RM'),
    product('リスモン AI与信管理PDF', 'リスモン AI与信管理PDF', 'RM', detail=DT('リスモン AI与信管理PDF', ['リスモン AI与信管理PDF その他詳細'])),
    product('信用交換所（クリフ社） 海外信用調書', '信用交換所（クリフ社） 海外信用調書', 'RM',
            detail=DT('信用交換所（クリフ社） 海外信用調書', ['信用交換所（クリフ社） 海外信用調書 その他詳細'])),
    product('信用交換所（ACP社） 海外信用調書', '信用交換所（ACP社） 海外信用調書', 'RM'),
    product('SDI', 'SDI', 'RM', detail=DT('SDI', ['SDI その他詳細', 'SDI中国企業詳細調査サービスについて', 'SDI海外企業詳細調査サービスについて'])),
    N(KANRI, own=[C(大=RMC, 中=KANRI)]),
    N('海外（中国）企業一覧', own=[C(大=RMC, 中='海外（中国）企業一覧')]),
    N('PDF表示ヘルプ画面（PDFが表示されない場合）', own=[C(大=RMC, 中='PDF表示ヘルプ画面（PDFが表示されない場合）')]),
    N('エラー画面（RM会員）', own=[C(大=RMC, 中='エラー画面')]),
])

FC, FP = P('共通', 'FNA'), P('中国企業信用調査サービス', 'FNA')
OLD_FNA = N('FNA トップページ', own=[C(大=FC, 中=MENU)], kids=[
    N(S1, own=[C(大=FP, 中=S1)], kids=[
        N(S2, own=[C(大=FP, 中=S2)], kids=[N(S3, own=[C(大=FP, 中=S3)], kids=[N(S4, own=[C(大=FP, 中=S4)])])])],
      note='FNA の商品は 中国企業信用調査サービス のみのため、商品ノードを置かない'),
    N(KANRI, own=[C(大=FC, 中=KANRI)]),
])

TABS = [('管理業務', [ADMIN, ADMIN_COMMON]), ('旧申込画面', [OLD_LM, OLD_RM, OLD_FNA])]
HEAD = ['# 調書管理ツール（wreport_admin_base）フロー', '',
        '- 管理業務＝画面 → ［機能］（ボタン）→ 画面 の遷移図。※＝ソースの位置／表示条件。',
        '- 同じ画面へ複数の場所から行ける場合は1か所だけで展開し、ほかは「⇢参照」を置く（件数 0）。',
        '- ノード名＝中分類。ケースは大分類・機能名を見ずに割り当てる（開発確認用・商品【入口】は除く）。',
        '  画面＝中分類がノード名、［機能］＝その画面で小分類がボタン名と完全一致（カテゴリ＝初期状態確認・画面項目確認は画面に残す）。',
        '- 旧申込画面＝利用者側プロファイル（report-mvc.xml）で動く旧版の申込画面。大分類は利用者端と同じ 商品【入口】。', '']
