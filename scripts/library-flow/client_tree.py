# 利用者システム（wreport_base）のフロー（ツリー）定義。画面 → ボタン → 画面 の遷移図（admin_tree.py と同じ書き方）。
# 抽出元：report_client/WEB/report_front_end_new/src（基準コミット aed3581。router/index.js・router/exj/index.js で有効なルートだけ）
#   ・ノートは「ソースの位置／表示条件」。色（tone）・S / B / R / popup / name の決まりは admin_tree.py と同じ（入口＝entry 橙）
#   ・入口（利墨／RM会員／FNA／非会員）ごとに1本の木。入口の中で同じ画面は1回だけ展開し、ほかは参照（R）を置く
#   ・「戻る／閉じる」だけのボタン、入力項目、ページング、並び替え、欄の開閉は描かない
#   ・ノード名＝ケースの中分類。商品ごとの申込画面（Step1・以前の入力フォーム）は同じ名前で、大分類（商品【入口】）で分ける
#   ・ケースの割り当て（link()）：
#       画面＝中分類がノード名 かつ 大分類が【入口】で終わる。prod= を付けた画面は 大分類＝商品【入口】
#       ボタン＝その画面と同じ大分類の条件 かつ 小分類がボタン名（カテゴリ＝初期状態確認・画面項目確認 は画面に残す）
#       検索結果一覧画面＝［検索開始］の後ろに自動で置く（admin_tree.py と同じ）
#       共通タブ＝大分類が 共通
from entry_tree import C, P
from admin_tree import S, B, R, name, popup, LIST, SCREEN_ONLY

S1 = 'お申し込み（調査対象先入力およびレポート種類決定）'
OLD = 'お申し込み（以前の入力フォーム）'
S2 = 'お申し込み（貴社連絡先の入力）'
S3 = 'お申し込み内容の確認'
S4 = 'お申し込み完了'
TOP = '信用調査サービスメニュー'
KANRI = '信用調書管理ファイル'
PDFHELP = 'PDF表示ヘルプ画面（PDFが表示されない場合）'
APPLY = '申　　　込'  # 画面の文字どおり（「申」と「込」の間は全角空白3つ）
DL1, DL2 = 'ダウンロ—ド', 'ダウンロ—ド2'  # 画面の文字どおり（「ー」ではなく「—」）
CONFIRM_TOP = '確認ダイアログの［OK］で TOP へ戻る'
SEMON, SEMON_JP, FUAN = '中国企業攻めモン', '中国日系企業攻めモン', '中国企業不安情報'


def PS(label, prod, note='', kids=(), tone='screen'):
    """大分類が 商品【入口】 の画面（商品ごとの Step1・以前の入力フォーム）"""
    return dict(S(label, note, kids, tone), prod=prod)


def search_popup(src, btn, sel, det):
    """企業検索（ポップアップ）。一覧の［選択］は行のアイコン・文字のどちらでも選べる"""
    return dict(popup('企業検索', [B('検索開始', f'{src}:{btn}', kids=[
        B('選択', f'{src}:{sel}', '選んだ企業を申込画面へ反映して閉じる'),
        B('詳細', f'{src}:{det}', kids=[popup('詳細情報')]),
    ])]), note=src)


def upload_popup(src, start, cancel):
    return dict(popup('企業情報資料：ファイルアップロード', [
        B('登録開始', f'{src}:{start}', '未登録'), B('登録キャンセル', f'{src}:{cancel}', '登録済み')]), note=src)


UPL, PROMPT = '企業情報資料：ファイルアップロード（ポップアップ）', '確認事項（ポップアップ）'


def Rp(label):
    """ポップアップへの参照（R は画面名に揃えるため、ポップアップはこちらを使う）"""
    return dict(R(label), pop=True)


def header(kids=(), note=''):
    return S('共通ヘッダ', note=note, kids=kids, tone='common')


def error_screen(note):
    return S('エラー画面', note=f'{note}。文言・レイアウトなど入口で変わらない確認は 共通 タブ', tone='common')


def lang_logout():
    return [
        B('多语言', 'RsCommonHeader.vue:54', kids=[B('中文', 'RsCommonHeader.vue:57'), B('日本语', 'RsCommonHeader.vue:58')]),
        B('ログアウト', 'RsCommonHeader.vue:64', 'グループウェアのログアウト画面へ。ほかのタブはエラー画面になる'),
    ]

# ════ 利墨 ════
A, NAVI, COMP, KAIGAI = '中国企業信用調査サービス', '中国企業簡易情報ナビ', '中国企業コンプラチェックレポート', '海外信用調書'
T, SI = 'TopPageView.vue', 'SearchIndex.vue'
PERM = '申込権限あり（permission≠00）'

LM_S4 = S(S4, note='/step4・apply/Step4View.vue（A・B・C・D 共用）', kids=[
    B('信用調書管理ファイル', 'Step4View.vue:49', kids=[R(KANRI)]),
    B('中国日系企業攻めモン', 'Step4View.vue:59', kids=[R(f'{SEMON_JP}（企業検索）')]),
    B('信用調査新規申込', 'Step4View.vue:69', '直前に申し込んだ商品の Step1 へ', kids=[R(S1)]),
])
LM_S3 = S(S3, note='/step3・apply/Step3View.vue（A・B・C・D 共用）', kids=[
    B('企業情報資料 ファイル名（ダウンロード）', 'Step3View.vue:130', 'ファイルを登録済み'),
    B('キャンセル', 'Step3View.vue:311', CONFIRM_TOP, kids=[R(TOP)]),
    B(APPLY, 'Step3View.vue:314', '確認ダイアログの［OK］で確定', kids=[LM_S4]),
])
LM_S2 = S(S2, note='/step2・apply/Step2View.vue（A・B・C・D 共用）', kids=[
    B('入力項目クリア', 'Step2View.vue:25'),
    B('会員名を請求先として設定する', 'Step2View.vue:110'),
    B('キャンセル', 'Step2View.vue:155', CONFIRM_TOP, kids=[R(TOP)]),
    B('次の画面へ進む', 'Step2View.vue:158', kids=[LM_S3]),
])


def lm_step1(src, prod, route, ln, first=False, sample=None, note=''):
    """利墨 Step1（企業検索あり）。ln＝企業検索・以前の入力フォーム・登録フォーム・キャンセル・確認事項・次へ の行"""
    old = src.replace('.vue', 'history.vue')
    o = {'StepA1.vue': (148, 459, 465), 'StepB1.vue': (126, 256, 262), 'StepC1.vue': (148, 410, 416)}[src]
    nxt = LM_S2 if first else R(S2)
    return PS(S1, prod, note=f'{route}・apply/{src}{note}', kids=[
        B('企業検索', f'{src}:{ln[0]}', kids=[search_popup(src, 576, 586, 621) if first else Rp('企業検索（ポップアップ）')]),
        B('以前の入力フォームで入力', f'{src}:{ln[1]}', kids=[
            PS(OLD, prod, note=f'{route}history・apply/{old}（確認事項は出ない）', kids=[
                B('登録フォーム表示', f'{old}:{o[0]}', kids=[Rp(UPL)]),
                B('キャンセル', f'{old}:{o[1]}', CONFIRM_TOP, kids=[R(TOP)]),
                B('次の画面へ進む', f'{old}:{o[2]}', kids=[R(S2)])])]),
        B('登録フォーム表示', f'{src}:{ln[2]}', kids=[upload_popup(src, 658, 654) if first else Rp(UPL)]),
    ] + ([B('サンプル', f'{src}:{sample}', '簡易版コンプラチェックの行。PDF をダウンロード')] if sample else []) + [
        B('キャンセル', f'{src}:{ln[3]}', CONFIRM_TOP, kids=[R(TOP)]),
    ] + ([] if prod == COMP else [  # コンプラチェックレポートは確認事項の判定が止めてあり、ボタンが出ない
        B('確認事項', f'{src}:{ln[4]}', '設立3年以内、分公司・個人事業主等の企業（プランの条件あり）', kids=[
            dict(popup('確認事項', [B('OK', f'{src}:688', '同意チェックあり')]), note=src, exc=KAIGAI) if first else Rp(PROMPT)]),
    ]) + [
        B('次の画面へ進む', f'{src}:{ln[5]}', '' if prod == COMP else '確認事項に同意していなければ確認事項を表示', kids=[nxt]),
    ])


LM_A = lm_step1('StepA1.vue', A, '/stepA1', (51, 56, 192, 536, 541, 544), first=True, sample=339)
LM_B = lm_step1('StepB1.vue', NAVI, '/stepB1', (38, 42, 176, 327, 332, 335), sample=207)
LM_C = lm_step1('StepC1.vue', COMP, '/stepC1', (51, 56, 192, 488, 493, 496), note='（StepA1 とほぼ同じ）')
D1 = 'StepD1new.vue'
LM_D = PS(S1, KAIGAI, note=f'/stepD1new・apply/{D1}（手入力だけ。企業検索・以前の入力フォームは無い）', kids=[
    B('登録フォーム表示', f'{D1}:128', kids=[Rp(UPL)]),
    B('キャンセル', f'{D1}:316', CONFIRM_TOP, kids=[R(TOP)]),
    B('確認事項', f'{D1}:321', '常に表示', kids=[
        PS('確認事項', KAIGAI, note=f'{D1}（文言は固定で、ほかの商品と違う）', tone='popup', kids=[
            B('OK', f'{D1}:403', '同意チェックあり。入力に誤りが無ければ次の画面へ進む', kids=[R(S2)])])]),
    B('次の画面へ進む', f'{D1}:324', '確認事項に同意していなければ確認事項を表示', kids=[R(S2)]),
])

MST = S('お申し込み完了（変動通知）', note='/monitorStep2・monitorViews/MonitorStep2.vue（申込・再開 共用）', kids=[
    B('信用調書管理ファイル', 'MonitorStep2.vue:39', kids=[R(KANRI)]),
    B('中国企業攻めモン', 'MonitorStep2.vue:49', '表示名と違い 中国日系企業攻めモン へ移る', kids=[R(f'{SEMON_JP}（企業検索）')]),
    B('信用調査新規申込', 'MonitorStep2.vue:59', kids=[R(S1)]),
])
MC = 'MonitorConfirmView.vue'
MCONF = S('信用調書管理ファイル（変動通知情報）', note=f'/monitorConfirm・monitorViews/{MC}', kids=[
    B('検索条件クリア', f'{MC}:41'),
    B('検索開始', f'{MC}:56'),
    B('前の企業', f'{MC}:67', '前の企業がある'),
    B('次の企業', f'{MC}:95', '次の企業がある'),
    B('履歴ダウンロード', f'{MC}:88', kids=[dict(popup('履歴ダウンロード', [B('PDF', f'{MC}:223'), B('CSV', f'{MC}:229')]), note=MC)]),
])


def fuan():
    ri, rd = 'restlessInfo.vue', 'restlessDetail.vue'
    return S(f'{FUAN}（検索）', note=f'/restlessInfo・apply/{ri}', kids=[
        B('入力項目クリア', f'{ri}:40'),
        B('検索開始', f'{ri}:174', kids=[B('企業名称', f'{ri}:238', kids=[
            S(f'{FUAN}（詳細）', note=f'/restlessDetail・apply/{rd}', kids=[
                B(x, f'{rd}:{n}', '新しいタブで開く', kids=[R(S1)]) for x, n in ((A, 52), (NAVI, 55), (COMP, 58))])])]),
    ])


def remind_popup(src='register_remind/ControlView.vue'):
    return dict(popup('メール配信 OFF の確認', [B('はい', f'{src}:15')]), note=src)


MON = '中国企業信用調査サービス・中国企業簡易情報ナビ で、統一社会信用コードあり'
LM_KANRI = S(KANRI, note=f'/searchIndex?J_applyflg=false・{SI}（RM会員 と同じ部品。表示項目が違う）', kids=[
    B('検索条件クリア', f'{SI}:46'),
    B('履歴一括出力', f'{SI}:152', '遷移元が gw の会員'),
    B('ファイル一括出力', f'{SI}:163', '遷移元が gw の会員'),
    B('検索開始', f'{SI}:147,171', kids=[
        B('再申込', f'{SI}:247', '申込権限あり。新しいタブで開く', kids=[R(S1)]),
        B('日本語版', f'{SI}:265', '日本語版の調書あり。ダウンロード'),
        B('中国語版', f'{SI}:272', '中国語版の調書あり。ダウンロード'),
        B('英語版', f'{SI}:279', '英語版の調書あり。ダウンロード'),
        B('簡易版コンプラチェック', f'{SI}:285', '簡易版コンプラチェックの結果あり', kids=[
            S('簡易版コンプラチェック', note='/complianceView・apply/complianceView.vue（新しいタブ。表示のみ）')]),
        B('変動通知申込', f'{SI}:327', f'未申込。{MON}', kids=[
            S('お申し込み内容の確認（変動通知申込）', note='/monitorApply・monitorViews/MonitorApplyView.vue', kids=[
                B(APPLY, 'MonitorApplyView.vue:96', '有効な変動通知が無い', kids=[MST])])]),
        B('再開', f'{SI}:320', f'変動通知の期限切れ。{MON}', kids=[
            S('お申し込み内容の確認（変動通知再開）', note='/monitorReactivate・monitorViews/MonitorReactivateView.vue（申込とほぼ同じ）', kids=[
                B(APPLY, 'MonitorReactivateView.vue:96', '期限切れの変動通知だけがある', kids=[R('お申し込み完了（変動通知）')])])]),
        B('変動通知確認', f'{SI}:337', '有効な変動通知あり', kids=[MCONF]),
        B('過去変動通知確認', f'{SI}:341', '期限切れの変動通知だけがある', kids=[R('信用調書管理ファイル（変動通知情報）')]),
        B('不安情報確認', f'{SI}:345', '不安情報あり。新しいタブで、その企業を検索した状態で開く', kids=[R(f'{FUAN}（検索）')]),
        B('メール配信', f'{SI}:351', '切替スイッチ。海外は出ない', kids=[remind_popup()]),
    ]),
])

RJ = 'retrieveJp.vue'
LM_JP = S(f'{SEMON_JP}（企業検索）', note=f'/retrieveJp・apply/{RJ}', kids=[
    B('入力項目クリア', f'{RJ}:39'),
    B('検索開始', f'{RJ}:180', kids=[
        B('企業名称', f'{RJ}:229', '閲覧できる件数まで', kids=[
            S(f'{SEMON_JP}（企業詳細）', note='/retrieveJpDetail・apply/retrieveJpDetail.vue（表示のみ）')])]),
])

LM_TOP = S(TOP, note=f'/・apply/{T}', kids=[
    B('信用調書管理ファイル', f'{T}:15', kids=[LM_KANRI]),
    B('中国日系企業攻めモン', f'{T}:25', kids=[LM_JP]),
    B('中国企業不安情報', f'{T}:35', kids=[fuan()]),
    B('日本企業情報RMナビ', f'{T}:45', '別システムを新しいタブで開く'),
    B(f'{A} 申込', f'{T}:91', PERM, kids=[LM_A]),
    B('Aプラン サンプル', f'{T}:127', 'PDF をダウンロード'),
    B('Bプラン サンプル', f'{T}:171', 'PDF をダウンロード'),
    B(f'{NAVI} 申込', f'{T}:259', PERM, kids=[LM_B]),
    B(f'{NAVI} サンプル', f'{T}:250', 'PDF をダウンロード'),
    B('一括申込依頼書（中国企業信用調査）', f'{T}:274', 'Excel をダウンロード'),
    B('一括申込依頼書（中国企業簡易情報ナビ）', f'{T}:289', 'Excel をダウンロード'),
    B(f'{COMP} 申込', f'{T}:361', PERM, kids=[LM_C]),
    B(f'{COMP} サンプル', f'{T}:352', 'PDF をダウンロード'),
    B(f'{KAIGAI} 申込', f'{T}:429', PERM, kids=[LM_D]),
    B(f'{KAIGAI} サンプル', f'{T}:420', 'PDF をダウンロード'),
])

LM = S('利墨連携ログイン画面', note='/jump?encryptStr=…・jumps/jump.vue（画面は出ず、自動で次の画面へ移る）', tone='entry', kids=[
    LM_TOP,
    header(note='headers/RsCommonHeader.vue（全画面）', kids=[
        B('通知設定', 'RsCommonHeader.vue:49', 'ユーザーのアイコンのメニュー。利墨だけ', kids=[
            dict(popup('通知設定', [B('变更', 'RsCommonHeader.vue:103', '申込権限あり')]), note='RsCommonHeader.vue')]),
    ] + lang_logout()),
    error_screen('連携ログインの失敗、ダウンロード失敗後に戻る TOP など、利墨の入口で確認する分'),
    # 以下は画面のボタンではなく、メール・グループウェアのリンク（jump.vue の start=）
    B('申込受付完了・調査完了メールのリンク', 'jump.vue:118', 'start=AcceptanceCompleted／PDFCompleted', kids=[R(KANRI)]),
    B('変動通知メールのリンク', 'jump.vue:112', 'start=ChangeNotificationRisk／Acceptance-Resumption', kids=[R('信用調書管理ファイル（変動通知情報）')]),
    B('リマインダーメールのリンク', 'jump.vue:120', 'start=Reminder。A・B の申込だけ', kids=[R(S1)]),
    B('グループウェアのリンク（申込）', 'jump.vue:159', 'start=stepA1／stepB1／stepC1／stepD1', kids=[R(S1)]),
    B('グループウェアのリンク（変動通知確認）', 'jump.vue:188', 'start=gwMonitorConfirm', kids=[R('信用調書管理ファイル（変動通知情報）')]),
    B('グループウェアのリンク（中国企業不安情報）', 'jump.vue:157', 'start=RestlessPage', kids=[R(f'{FUAN}（検索）')]),
    B('グループウェアのリンク（中国日系企業攻めモン）', 'jump.vue:190', 'start=companyDB', kids=[R(f'{SEMON_JP}（企業検索）')]),
    B('グループウェアのリンク（中国日系企業攻めモン 企業詳細）', 'jump.vue:193', 'start=retrieveJpDetail', kids=[R(f'{SEMON_JP}（企業詳細）')]),
])
LM_DIRECT = S('申込内容確認への直接遷移画面', note='/jumpToStep3・jumps/jumpToStep3.vue（外部システムの申込画面から。画面は出ず、自動で移る）',
              tone='entry', kids=[R(S3)])


# ════ RM会員・非会員 共通の部品 ════
RNAVI, RSIMPLE, RCOMP = 'RM中国企業情報ナビ', 'RM中国簡易情報ナビ（簡易ナビ）', 'RM中国企業コンプラチェックレポート'
CRIF, ACP = '信用交換所（クリフ社） 海外信用調書', '信用交換所（ACP社） 海外信用調書'
DETAIL = 'RM中国企業情報ナビ その他詳細'
PERM_RM = '申込権限あり（permission＝01）'
ADOBE = 'Adobe Reader バナー'  # 画像だけのリンク（名前は画像の内容から付けた）


def semon(route, src, ln, detail_note):
    """中国企業攻めモン。RM会員（apply/retrieve.vue）と 非会員（applyExj/Retrieve.vue）は別の部品だがほぼ同じ"""
    return S(f'{SEMON}（企業検索）', note=f'{route}・{src}', kids=[
        B('入力項目クリア', f'{src}:{ln[0]}'),
        B('CSV出力', f'{src}:{ln[1]}', '確認ダイアログあり。無料件数の範囲内'),
        B('検索開始', f'{src}:{ln[2]}', kids=[
            B('こちら', f'{src}:{ln[3]}', 'CSV の加工手順の PDF をダウンロード'),
            B('企業名称', f'{src}:{ln[4]}', kids=[S(f'{SEMON}（企業詳細）', note=detail_note)])]),
    ])


# ════ RM会員 ════
J, JS, JH, RMV, RMH = 'J_toppage.vue', 'step1JSBIZ.vue', 'step1JSBIZhistory.vue', 'step1RM.vue', 'step1RMhisroty.vue'
RM_S4 = S(S4, note='/J_step4・J_apply/J_step4.vue（RM会員の全商品 共用）', kids=[
    B('信用調書管理ファイル', 'J_step4.vue:52', kids=[R(KANRI)]),
    B('中国企業攻めモン', 'J_step4.vue:62', kids=[R(f'{SEMON}（企業検索）')]),
])
RM_S3 = S(S3, note='/J_step3・J_apply/J_step3.vue（RM会員の全商品 共用）', kids=[
    B('企業情報資料 ファイル名（ダウンロード）', 'J_step3.vue:139', 'ファイルを登録済み'),
    B('キャンセル', 'J_step3.vue:257', CONFIRM_TOP, kids=[R(TOP)]),
    B(APPLY, 'J_step3.vue:260', '確認ダイアログの［OK］で確定', kids=[RM_S4]),
])
RM_S2 = S(S2, note='/J_step2・J_apply/J_step2.vue（RM会員の全商品 共用）', kids=[
    B('入力項目クリア', 'J_step2.vue:25'),
    B('キャンセル', 'J_step2.vue:133', CONFIRM_TOP, kids=[R(TOP)]),
    B('次の画面へ進む', 'J_step2.vue:136', '「個人情報の取扱い」に同意していること', kids=[RM_S3]),
])
TITLE_RM = '画面上部の表示は「RM中国企業情報ナビ」'
RM_JSBIZ = PS(S1, RNAVI, note=f'/step1JSBIZ・J_apply/{JS}（{TITLE_RM}）', kids=[
    B('企業検索', f'{JS}:39', kids=[search_popup(JS, 159, 171, 205)]),
    B('以前の入力フォームで入力', f'{JS}:44', kids=[
        PS(OLD, RNAVI, note=f'/step1JSBIZhistory・J_apply/{JH}（{TITLE_RM}）', kids=[
            B('登録フォーム表示', f'{JH}:122', kids=[Rp(UPL)]),
            B('キャンセル', f'{JH}:351', CONFIRM_TOP, kids=[R(TOP)]),
            B('次の画面へ進む', f'{JH}:354', kids=[R(S2)])])]),
    B('登録フォーム表示', f'{JS}:429', kids=[upload_popup(JS, 814, 810)]),
    B('キャンセル', f'{JS}:755', CONFIRM_TOP, kids=[R(TOP)]),
    B('確認事項', f'{JS}:760', '設立3年以内、分公司・個人事業主等の企業（コンプラチェック以外）', kids=[
        dict(popup('確認事項', [B('OK', f'{JS}:844', '同意チェックあり')]), note=JS)]),
    B('次の画面へ進む', f'{JS}:763', '確認事項に同意していなければ確認事項を表示', kids=[RM_S2]),
])
RM_COMP = PS(S1, RCOMP, note=f'/step1JSBIZ（{RNAVI} と同じ画面。レポート種類で コンプラチェック を選ぶ。ボタンは {RNAVI} の方を参照）')
RM_SIMPLE = PS(S1, RSIMPLE, note=f'/step1RM・J_apply/{RMV}（確認事項は出ない）', kids=[
    B('企業検索', f'{RMV}:40', kids=[Rp('企業検索（ポップアップ）')]),
    B('以前の入力フォームで入力', f'{RMV}:45', kids=[
        PS(OLD, RSIMPLE, note=f'/step1RMhistory・J_apply/{RMH}', kids=[
            B('登録フォーム表示', f'{RMH}:122', kids=[Rp(UPL)]),
            B('キャンセル', f'{RMH}:150', CONFIRM_TOP, kids=[R(TOP)]),
            B('次の画面へ進む', f'{RMH}:153', kids=[R(S2)])])]),
    B('登録フォーム表示', f'{RMV}:463', kids=[Rp(UPL)]),
    B('キャンセル', f'{RMV}:494', CONFIRM_TOP, kids=[R(TOP)]),
    B('次の画面へ進む', f'{RMV}:502', kids=[R(S2)]),
])


def rm_kaigai(prod, src, route, title, ln, faq=None):
    return PS(S1, prod, note=f'{route}・J_apply/{src}（画面上部の表示は「{title}」。企業検索・以前の入力フォームは無い）', kids=[
        B('登録フォーム表示', f'{src}:{ln[0]}', kids=[Rp(UPL)]),
    ] + ([B('FAQ', f'{src}:{faq}', '外部サイトを新しいタブで開く')] if faq else []) + [
        B('キャンセル', f'{src}:{ln[1]}', CONFIRM_TOP, kids=[R(TOP)]),
        B('次の画面へ進む', f'{src}:{ln[2]}', kids=[R(S2)]),
    ])


RM_CE = rm_kaigai(CRIF, 'step1CE.vue', '/step1CE', '信用交換所　海外信用調書(クリフ社)', (121, 484, 487), faq=459)
RM_ACP = rm_kaigai(ACP, 'step1ACP.vue', '/step1ACP', '信用交換所　海外信用調書(ACP社)', (122, 278, 281))

RM_KANRI = S(KANRI, note=f'/searchIndex?J_applyflg=true・{SI}（利墨 と同じ部品。一括出力・変動通知・不安情報・簡易版コンプラチェックは出ない）', kids=[
    B('検索条件クリア', f'{SI}:46'),
    B('検索開始', f'{SI}:171', kids=[
        B('再申込', f'{SI}:247', '申込権限あり、SDI・リスモン AI与信管理PDF 以外。新しいタブで開く', kids=[R(S1)]),
        B(DL1, f'{SI}:265', '日本語版の調書あり'),
        B(DL2, f'{SI}:272', '2つ目の調書あり'),
        B('メール配信', f'{SI}:302', f'切替スイッチ。{RNAVI}・簡易ナビ だけ', kids=[remind_popup()]),
    ]),
])
JD, CD = 'JSBIZ_do.vue', 'CE_do.vue'
RM_DETAIL = S(DETAIL, note=f'/JSBIZ_do・J_apply/{JD}（新しいタブ）', kids=[
    B('信用調書サンプル（詳細財務オプションなし）', f'{JD}:30'),
    B('信用調書サンプル（詳細財務オプションあり）', f'{JD}:31'),
    B('現地調査報告書サンプル', f'{JD}:32'),
    B('コンプラチェックサンプル', f'{JD}:33'),
    B(ADOBE, f'{JD}:122', '外部サイトを開く'),
    B('こちら', f'{JD}:130', kids=[R(PDFHELP)]),
])
RM_CE_DETAIL = S(f'{CRIF} その他詳細', note=f'/CE_do・J_apply/{CD}（新しいタブ）', kids=[
    B('FAQ', f'{CD}:44', '外部サイトを新しいタブで開く'),
    B(ADOBE, f'{CD}:142', '外部サイトを開く'),
    B('こちら', f'{CD}:150', kids=[R(PDFHELP)]),
])
RM_TOP = S(TOP, note=f'/J_toppage・J_apply/{J}', kids=[
    B('信用調書管理ファイル', f'{J}:6', kids=[RM_KANRI]),
    B('中国企業攻めモン', f'{J}:14', kids=[semon('/retrieve', 'apply/retrieve.vue', (40, 216, 211, 238, 301), '/retrieveDetail・apply/retrieveDetail.vue（表示のみ）')]),
    B(f'{RNAVI} 申込', f'{J}:142', PERM_RM, kids=[RM_JSBIZ]),
    B('その他詳細', f'{J}:134', kids=[RM_DETAIL]),
    B('信用調書サンプル（詳細財務オプションなし）', f'{J}:137', 'PDF をダウンロード'),
    B('信用調書サンプル（詳細財務オプションあり）', f'{J}:138', 'PDF をダウンロード'),
    B('現地調査報告書サンプル', f'{J}:139', 'PDF をダウンロード'),
    B(f'{RSIMPLE} 申込', f'{J}:171', PERM_RM, kids=[RM_SIMPLE]),
    B(f'{RSIMPLE} 中国', f'{J}:168', 'サンプル PDF をダウンロード'),
    B(f'{RCOMP} 申込', f'{J}:200', PERM_RM, kids=[RM_COMP]),
    B('コンプラチェックサンプル', f'{J}:197', 'PDF をダウンロード'),
    B(f'{CRIF} 申込', f'{J}:246', PERM_RM, kids=[RM_CE]),
    B('詳細はこちら', f'{J}:231', kids=[RM_CE_DETAIL]),
    B(f'{CRIF} レポート', f'{J}:237', 'サンプル PDF をダウンロード'),
    B('FAQ', f'{J}:239', '外部サイトを新しいタブで開く'),
    B(f'{ACP} 申込', f'{J}:277', PERM_RM, kids=[RM_ACP]),
    B(f'{ACP} 世界共通', f'{J}:274', 'サンプル PDF をダウンロード'),
])
RM = S('RM会員連携ログイン画面', note='/jumpJ?uid=…&hashKey=…（spot なし・0）・jumps/jumpJ.vue（画面は出ず、自動で次の画面へ移る）', tone='entry', kids=[
    RM_TOP,
    header(note='headers/RsCommonHeader.vue（ロゴ・挨拶文・電話番号だけ。言語切替・ログアウト・通知設定は出ない）'),
    error_screen('連携ログインの失敗（J_error.vue）、ダウンロード失敗後に戻る TOP など、RM会員の入口で確認する分'),
    B('信用調書管理ファイルへの連携リンク', 'jumpJ.vue:77', 'start=managefile', kids=[R(KANRI)]),
    B('リマインダーメールのリンク', 'jumpJ.vue:101', 'start=RMReminder。新しいタブで開く', kids=[R(S1)]),
])

# ════ FNA ════
FT, F1, F2, F3, F4, FS = 'FnaTopPageView.vue', 'Step1FnaView.vue', 'Step2FnaView.vue', 'Step3FnaView.vue', 'Step4FnaView.vue', 'SearchIndexFna.vue'
FTOP = 'リスモン信用調査サービス（TOP）'
FN_S4 = S(S4, note=f'/step4Fna・fna/{F4}', kids=[
    B('信用調書管理ファイル', f'{F4}:29', kids=[R(KANRI)]),
    B('信用調査新規申込', f'{F4}:39', kids=[R(S1)]),
])
FN_S3 = S(S3, note=f'/step3Fna・fna/{F3}', kids=[
    B('企業情報資料 ファイル名（ダウンロード）', f'{F3}:78', 'ファイルを登録済み'),
    B('キャンセル', f'{F3}:153', CONFIRM_TOP, kids=[R(FTOP)]),
    B('次の画面へ進む', f'{F3}:156', '押すと申込が確定する（確認ダイアログなし）', kids=[FN_S4]),
])
FN_S2 = S(S2, note=f'/step2Fna・fna/{F2}', kids=[
    B('入力項目クリア', f'{F2}:25'),
    B('キャンセル', f'{F2}:79', CONFIRM_TOP, kids=[R(FTOP)]),
    B('次の画面へ進む', f'{F2}:82', kids=[FN_S3]),
])
FN_S1 = PS(S1, A, note=f'/step1Fna・fna/{F1}（企業検索・以前の入力フォーム・確認事項は無い）', kids=[
    B('登録フォーム表示', f'{F1}:87', kids=[upload_popup(F1, 298, 294)]),
    B('キャンセル', f'{F1}:228', CONFIRM_TOP, kids=[R(FTOP)]),
    B('次の画面へ進む', f'{F1}:231', kids=[FN_S2]),
])
FN_KANRI = S(KANRI, note=f'/SearchIndexFna・fna/{FS}', kids=[
    B('入力項目クリア', f'{FS}:47'),
    B('検索開始', f'{FS}:92', kids=[
        B('日本語版', f'{FS}:174', '日本語版の調書あり。ダウンロード'),
        B('中国語版', f'{FS}:181', '中国語版の調書あり。ダウンロード'),
        B('英語版', f'{FS}:187', '英語版の調書あり。ダウンロード')]),
])
FNA = S('FNA連携ログイン画面', note='/jumpFna?encryptStr=…・jumps/jumpFna.vue、/jump（会員データが11項目のとき）・jumps/jump.vue（画面は出ず、自動で次の画面へ移る）',
        tone='entry', kids=[
    S(FTOP, note=f'/index_FNA・fna/{FT}', kids=[
        B('信用調書管理ファイル', f'{FT}:16', kids=[FN_KANRI]),
        B('申込', f'{FT}:59', PERM, kids=[FN_S1]),
        B('Aプラン サンプル', f'{FT}:94', 'PDF をダウンロード'),
        B('Bプラン サンプル', f'{FT}:137', 'PDF をダウンロード'),
        B('企業簡易調査 サンプル', f'{FT}:169', 'PDF をダウンロード'),
    ]),
    header(note='headers/RsCommonHeader.vue（全画面。通知設定は出ない）', kids=lang_logout()),
    error_screen('連携ログインの失敗など、FNA の入口で確認する分'),
    B('申込受付完了・調査完了メールのリンク', 'jump.vue:92', 'start=AcceptanceCompleted／PDFCompleted', kids=[R(KANRI)]),
])

# ════ 非会員（applyExj） ════
XT, XS, XC, XP, XF, X4 = 'applyExj/TopPage.vue', 'applyExj/SearchIndex.vue', 'apply/CompanySearch.vue', 'apply/CompanyPrompt.vue', 'apply/FileImportDialog.vue', 'applyExj/Step4.vue'
XJ, XR, XJH, XRH, XC1 = 'JSBIZ_Step1.vue', 'RM_Step1.vue', 'JSBIZ_Step1_History.vue', 'RM_Step1_History.vue', 'Step1Container.vue'
XD = 'ExjServiceDetail.vue'
EX_S4 = S(S4, note=f'/exj/step4・{X4}', kids=[
    B('信用調書管理ファイル', f'{X4}:51', kids=[R(KANRI)]),
    B('中国企業攻めモン', f'{X4}:61', kids=[R(f'{SEMON}（企業検索）')]),
])
EX_S3 = S(S3, note='/exj/step3・applyExj/Step3.vue（中身は商品で Step3_JSBIZ.vue／Step3_RM.vue に分かれる）', kids=[
    B('企業情報資料 ファイル名（ダウンロード）', 'Step3_JSBIZ.vue:80／Step3_RM.vue:78', 'ファイルを登録済み'),
    B('キャンセル', 'applyExj/Step3.vue:71', CONFIRM_TOP, kids=[R(TOP)]),
    B(APPLY, 'applyExj/Step3.vue:72', '確認ダイアログの［OK］で確定', kids=[EX_S4]),
])
EX_S2 = S(S2, note='/exj/step2・applyExj/Step2.vue', kids=[
    B('入力項目クリア', 'applyExj/Step2.vue:24'),
    B('キャンセル', 'applyExj/Step2.vue:113', CONFIRM_TOP, kids=[R(TOP)]),
    B('次の画面へ進む', 'applyExj/Step2.vue:114', '「個人情報の取扱い」に同意していること', kids=[EX_S3]),
])


def ex_old(prod, src, route):
    return PS(OLD, prod, note=f'{route}・applyExj/step1/{src}', kids=[
        B('登録フォーム表示', f'{XF}:3', kids=[Rp(UPL)]),
        B('キャンセル', f'{XC1}:15', CONFIRM_TOP, kids=[R(TOP)]),
        B('次の画面へ進む', f'{XC1}:19', kids=[R(S2)])])


EX_JSBIZ = PS(S1, RNAVI, note=f'/exj/step1_jsbiz・applyExj/step1/{XJ}', kids=[
    B('企業検索', f'{XC}:16', kids=[search_popup(XC, 46, 56, 89)]),
    B('以前の入力フォームで入力', f'{XJ}:5', kids=[ex_old(RNAVI, XJH, '/exj/step1_jsbiz_history')]),
    B('登録フォーム表示', f'{XF}:3', kids=[upload_popup(XF, 44, 43)]),
    B('キャンセル', f'{XC1}:15', CONFIRM_TOP, kids=[R(TOP)]),
    B('確認事項', f'{XP}:3', '設立3年以内、分公司・個人事業主等の企業（コンプラチェック以外）', kids=[
        dict(popup('確認事項', [B('OK', f'{XP}:30', '同意チェックあり')]), note=XP)]),
    B('次の画面へ進む', f'{XC1}:19', '確認事項に同意していなければ確認事項を表示', kids=[EX_S2]),
])
EX_COMP = PS(S1, RCOMP, note=f'/exj/step1_jsbiz（{RNAVI} と同じ画面。レポート種類で コンプラチェック を選ぶ。ボタンは {RNAVI} の方を参照）')
EX_RM = PS(S1, RSIMPLE, note=f'/exj/step1_rm・applyExj/step1/{XR}（確認事項は無い）', kids=[
    B('企業検索', f'{XC}:16', kids=[Rp('企業検索（ポップアップ）')]),
    B('以前の入力フォームで入力', f'{XR}:6', kids=[ex_old(RSIMPLE, XRH, '/exj/step1_rm_history')]),
    B('登録フォーム表示', f'{XF}:3', kids=[Rp(UPL)]),
    B('キャンセル', f'{XC1}:15', CONFIRM_TOP, kids=[R(TOP)]),
    B('次の画面へ進む', f'{XC1}:19', kids=[R(S2)]),
])
EX_KANRI = S(KANRI, note=f'/exj/searchIndex・{XS}（一括出力は遷移元が gw の会員だけのため出ない）', kids=[
    B('検索条件クリア', f'{XS}:29'),
    B('検索開始', f'{XS}:113', kids=[
        B('再申込', f'{XS}:183', '申込権限あり。新しいタブで開く', kids=[R(S1)]),
        B(DL1, f'{XS}:196', '日本語版の調書あり'),
        B(DL2, f'{XS}:202', '2つ目の調書あり'),
        B('メール配信', f'{XS}:216', '切替スイッチ', kids=[remind_popup()]),
    ]),
])
EX_DETAIL = S(DETAIL, note=f'/exj/serviceDetail・detailViews/{XD}（新しいタブ）', kids=[
    B('信用調書サンプル（詳細財務オプションなし）', f'{XD}:10'),
    B('信用調書サンプル（詳細財務オプションあり）', f'{XD}:11'),
    B('コンプラチェックサンプル', f'{XD}:13'),
    B(ADOBE, 'ServiceDetailInfo.vue:105', '外部サイトを開く'),
    B('こちら', f'{XD}:15', kids=[R(PDFHELP)]),
])
EXJ = S('非会員連携ログイン画面', note='/jumpJ?uid=…&hashKey=…&spot=1・jumps/jumpJ.vue（画面は出ず、自動で次の画面へ移る）', tone='entry', kids=[
    S(TOP, note=f'/exj/topPage・{XT}', kids=[
        B('信用調書管理ファイル', f'{XT}:6', kids=[EX_KANRI]),
        B('中国企業攻めモン', f'{XT}:14', kids=[semon('/exj/retrieve', 'applyExj/Retrieve.vue', (37, 188, 183, 210, 274), '/exj/retrieveDetail・applyExj/RetrieveDetail.vue（表示のみ）')]),
        B(f'{RNAVI} 申込', f'{XT}:74', PERM_RM, kids=[EX_JSBIZ]),
        B('その他詳細', f'{XT}:67', kids=[EX_DETAIL]),
        B('信用調書サンプル（詳細財務オプションなし）', f'{XT}:70', 'PDF をダウンロード'),
        B('信用調書サンプル（詳細財務オプションあり）', f'{XT}:71', 'PDF をダウンロード'),
        B(f'{RSIMPLE} 申込', f'{XT}:99', PERM_RM, kids=[EX_RM]),
        B(f'{RSIMPLE} 中国', f'{XT}:96', 'サンプル PDF をダウンロード'),
        B(f'{RCOMP} 申込', f'{XT}:125', PERM_RM, kids=[EX_COMP]),
        B('コンプラチェックサンプル', f'{XT}:122', 'PDF をダウンロード'),
    ]),
    header(note='ExjIndexView.vue 内のヘッダ（ロゴ・挨拶文・電話番号だけ。RM会員 とは別の部品）'),
    error_screen('連携ログインの失敗（J_error.vue）、ダウンロード失敗後に戻る TOP など、非会員の入口で確認する分'),
    B('信用調書管理ファイルへの連携リンク', 'jumpJ.vue:178', 'start=managefile', kids=[R(KANRI)]),
    B('リマインダーメールのリンク', 'jumpJ.vue:190', 'start=EXJReminder。新しいタブで開く', kids=[R(S1)]),
])

# ════ 共通（全入口で同じもの。大分類＝共通） ════
COMMON = S('全画面共通', note='全入口で同じ動き（ログイン状態の保持、画面を移ったときのスクロール位置 など）', tone='common', kids=[
    S('エラー画面', note='ダウンロード失敗・システムエラー・セッション切れ・連携ログイン失敗', tone='common', kids=[
        S('エラー画面（システムエラー）', note='/error・error/error.vue（既定の表示）', tone='common'),
        S('エラー画面（セッションタイムアウト）', note='/error?flag=tokenError。ほかのタブのログアウトでも出る', tone='common'),
        S('エラー画面（ダウンロードエラー）', note='/error?flag=downloadErr。5秒後に入口の TOP へ戻る（詳細画面からは閉じる）', tone='common'),
        S('エラー画面（連携ログインエラー）', note='/J_error・error/J_error.vue（RM会員・非会員のログイン失敗、変動通知の再開エラー）', tone='common'),
    ]),
    S('404画面', note='存在しない URL・error/404View.vue', tone='common'),
    S(PDFHELP, note='/Pdf_info（RM会員）、/exj/pdfInfo（非会員）・J_apply/Pdf_info.vue', tone='common', kids=[
        B(ADOBE, 'Pdf_info.vue:18', '外部サイトを開く')]),
    S('共通フッタ', note='footers/CommonFooter.vue（著作権表示だけ）', tone='common'),
])


def link(n, base, ent=None, dai=None, screen=None):
    """ノード名を付け直し、ケースの条件を付ける（ファイル冒頭のルール）。
    base＝入口全体の大分類の条件、ent＝入口名（商品【入口】を作る）、dai＝いまの画面の大分類の条件"""
    if n.get('ref'):
        n['label'] = n['label'] if n.get('pop') else name(n['label'], 'screen')
    elif n.get('list'):
        n['own'] = [C(中=screen, 小=LIST, **dai)]
    elif n['fn']:
        n['own'] = [C(中=screen, 小=n['label'], カn=SCREEN_ONLY, **dai)]
        if n['label'] == '検索開始':
            n['kids'] = [dict(S(LIST + '画面', kids=n['kids']), list=True)]
    else:
        n['label'] = screen = name(n['label'], n['tone'])
        dai = dict(大=P(n['prod'], ent)) if n.get('prod') else dict(base, **({'大n': n['exc']} if n.get('exc') else {}))
        n['own'] = [C(中=screen, **dai)]
    for k in n['kids']:
        link(k, base, ent, dai, screen)
    if n.get('list'):
        n['own'] += [r for k in n['kids'] for r in k['own']]
    elif n['fn'] and n['kids'] and n['kids'][0].get('list'):
        n['own'] += n['kids'][0]['own']
    return n


def entry(ent, *roots):
    return [link(r, dict(大s=f'【{ent}】'), ent) for r in roots]


TABS = [
    ('利墨', entry('利墨', LM, LM_DIRECT)),
    ('RM会員', entry('RM', RM)),
    ('FNA', entry('FNA', FNA)),
    ('非会員', entry('非会員', EXJ)),
    ('共通', [link(COMMON, dict(大='共通'))]),
]
HEAD = ['# 利用者システム（wreport_base）フロー', '',
        '- 入口（利墨／RM会員／FNA／非会員）ごとの 画面 → ［機能］（ボタン）→ 画面 の遷移図。※＝ソースの位置／表示条件。',
        '- 同じ画面へ複数の場所から行ける場合は入口の中で1か所だけ展開し、ほかは「⇢参照」を置く（件数 0）。',
        '- ノード名＝中分類。商品ごとの申込画面（Step1・以前の入力フォーム）は同じ名前で、大分類（商品【入口】）で分ける。',
        '  画面＝中分類がノード名 かつ 大分類が【入口】（または 商品【入口】）、［機能］＝その画面で小分類がボタン名と完全一致。',
        '- 共通タブ＝大分類が 共通（全入口で同じもの）。', '']
