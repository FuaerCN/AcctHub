// 每个词条同时提供五种语言，顺序固定为简体、繁体、英语、日语、韩语。
export function deskWords(lang: string) {
  const index = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang);
  const w = (...words: [string, string, string, string, string]) => words[index] ?? words[2];
  return {
    title: w('经营工作台', '營運工作臺', 'Merchant desk', '店舗ダッシュボード', '판매자 대시보드'),
    today: w('今日', '今日', 'Today', '本日', '오늘'),
    trend: w(
      '近七日入账趋势',
      '近七日入帳趨勢',
      '7-day journal trend',
      '直近7日の計上推移',
      '최근 7일 전표 추이'
    ),
    sales: w('销售净额', '銷售淨額', 'Net sales', '純売上', '순매출'),
    profit: w('账面贡献', '帳面貢獻', 'Recorded contribution', '帳簿上の貢献額', '장부상 기여액'),
    orders: w('新订单', '新訂單', 'New orders', '新規注文', '신규 주문'),
    cost: w('成本及费用', '成本及費用', 'Costs and expenses', '費用と原価', '원가 및 비용'),
    commission: w('净分佣', '淨分佣', 'Net commission', '純手数料', '순수수료'),
    fees: w(
      '按 UTC 入账日计算，含等级收入，扣除已入账成本、营销费用与分佣。未入账渠道费及税费不计。',
      '按 UTC 入帳日計算，含等級收入，扣除已入帳成本、行銷費用與分佣。未入帳通路費及稅費不計。',
      'UTC posting dates. Includes tier income less recorded costs, incentives and commissions. Unrecorded fees and taxes are excluded.',
      'UTC 計上日基準。会員収益から記帳済みの原価・販促費・手数料も調整します。未記帳の決済費や税金は含みません。',
      'UTC 전표 기준. 등급 수입을 포함하고 장부상 원가, 판촉 비용과 수수료를 차감합니다. 미기장 수수료와 세금은 제외됩니다.'
    ),
    wallets: w('客户钱包负债', '客戶錢包負債', 'Wallet liability', '顧客残高債務', '고객 지갑 부채'),
    unearned: w('未履约预收', '未履約預收', 'Unearned revenue', '未履行前受金', '미이행 선수금'),
    stock: w('可用库存成本', '可用庫存成本', 'Available stock cost', '販売可能在庫原価', '가용 재고 원가'),
    setup: w('开店检查', '開店檢查', 'Launch checklist', '開店チェック', '개점 점검'),
    steps: [
      w(
        '在站点设置中填写品牌',
        '在站點設定中填寫品牌',
        'Set a brand in site settings',
        'サイト設定でブランドを入力',
        '사이트 설정에서 브랜드 입력'
      ),
      w(
        '创建商品与规格',
        '建立商品與規格',
        'Create a product and SKU',
        '商品と規格を登録',
        '상품 및 옵션 생성'
      ),
      w(
        '补货并上架可售商品',
        '補貨並上架可售商品',
        'Stock and publish a sellable item',
        '在庫を補充して商品を公開',
        '재고를 채우고 상품 공개'
      ),
      w(
        '记录外部收款商户或链上实收（可选，仍需实测）',
        '記錄外部收款商戶或鏈上實收（可選，仍須實測）',
        'Record a merchant or on-chain receipt (optional, test separately)',
        '加盟店またはオンチェーン入金を記録（任意・別途テスト）',
        '가맹점 또는 온체인 입금 기록 (선택, 별도 검증 필요)'
      ),
      w(
        '验证第一笔领取，模拟交易仅在演示环境进行',
        '驗證第一筆領取，模擬交易僅在示範環境進行',
        'Verify a first delivery. Simulate only in a demo environment.',
        '最初の受取を確認。模擬決済はデモ環境のみ。',
        '첫 수령 확인. 모의 결제는 데모 환경에서만 실행하세요.'
      ),
      w(
        '完成首次账本巡检',
        '完成首次帳本巡檢',
        'Complete the first ledger check',
        '初回の帳簿検査を完了',
        '첫 원장 점검 완료'
      ),
      w('确认允许新交易', '確認允許新交易', 'Allow new transactions', '新規取引を許可', '신규 거래 허용'),
    ],
    issues: w('异常与待办', '異常與待辦', 'Exceptions and tasks', '例外・要対応', '예외 및 할 일'),
    all: w('全部', '全部', 'All', 'すべて', '전체'),
    high: w('优先处理', '優先處理', 'Priority', '優先', '우선 처리'),
    attempts: w('处理尝试', '處理嘗試', 'Attempts', '試行回数', '처리 시도'),
    history: w('处理历史', '處理歷史', 'Action history', '対応履歴', '처리 내역'),
    note: w(
      '内部备注（勿填凭据）',
      '內部備註（勿填憑證）',
      'Private note (no credentials)',
      '内部メモ（認証情報は入力禁止）',
      '내부 메모 (인증 정보 입력 금지)'
    ),
    reminder: w(
      '处理记录不会改变交易。业务恢复后待办自动退出。',
      '處理紀錄不會變更交易。業務恢復後待辦自動退出。',
      'Notes do not change transactions. Tasks clear when the underlying issue clears.',
      '記録は取引を変更しません。原因が解消されると一覧から消えます。',
      '메모는 거래를 변경하지 않습니다. 원인이 해결되면 목록에서 사라집니다.'
    ),
    take: w('接手', '接手', 'Take ownership', '担当する', '담당'),
    escalate: w('升级处理', '升級處理', 'Escalate', '上位対応', '상위 보고'),
    review: w('记录复核', '記錄複核', 'Log review', '確認を記録', '검토 기록'),
    financeLink: w('前往财务', '前往財務', 'Go to finance', '会計へ', '재무로 이동'),
    supportLink: w('前往售后', '前往售後', 'Go to support', 'サポートへ', '지원으로 이동'),
    receipt: w('收款记录号', '收款紀錄號', 'Receipt ID', '入金 ID', '입금 ID'),
    people: w('客户档案', '客戶檔案', 'Customers', '顧客情報', '고객 정보'),
    analysis: w('成交与利润', '成交與利潤', 'Conversion & profit', '成約と利益', '전환 및 수익'),
    search: w(
      '邮箱、客户编号或标签',
      '信箱、客戶編號或標籤',
      'Email, customer ID or tag',
      'メール、顧客 ID、タグ',
      '이메일, 고객 ID, 태그'
    ),
    tag: w('客户标签', '客戶標籤', 'Customer tag', '顧客タグ', '고객 태그'),
    spent: w('已履约实付', '已履約實付', 'Net delivered spend', '引渡済み支払額', '이행 완료 실결제액'),
    refunds: w('退款订单', '退款訂單', 'Refunded orders', '返金注文', '환불 주문'),
    referrals: w('邀请人数', '邀請人數', 'Referrals', '招待人数', '초대 수'),
    seats: w('有效席位', '有效席位', 'Active seats', '有効席数', '활성 좌석'),
    suspended: w('已停用', '已停用', 'Suspended', '停止中', '사용 중지'),
    recent: w('最近 20 笔订单', '最近 20 筆訂單', 'Last 20 orders', '直近20件の注文', '최근 주문 20건'),
    lookup: w('订单资金明细', '訂單資金明細', 'Order funds', '注文資金明細', '주문 자금 내역'),
    orderId: w('订单编号', '訂單編號', 'Order ID', '注文 ID', '주문 ID'),
    price: w('券后金额', '券後金額', 'After coupons', 'クーポン適用後', '쿠폰 적용 후'),
    coupon: w('优惠券减免', '優惠券減免', 'Coupon savings', 'クーポン値引き', '쿠폰 할인액'),
    external: w('外部实付', '外部實付', 'External payment', '外部決済', '외부 결제'),
    wallet: w('钱包实付', '錢包實付', 'Wallet payment', '残高払い', '지갑 결제'),
    returns: w('渠道退款', '通路退款', 'Channel refund', '決済経路の返金', '채널 환불'),
    contribution: w('订单贡献', '訂單貢獻', 'Order contribution', '注文貢献額', '주문 기여액'),
    entries: w(
      '最近 100 条凭证（借方 → 贷方）',
      '最近 100 條憑證（借方 → 貸方）',
      'Last 100 entries (debit → credit)',
      '直近100件の仕訳（借方 → 貸方）',
      '최근 전표 100건 (차변 → 대변)'
    ),
    snapshot: w('商品成本快照', '商品成本快照', 'Item cost snapshot', '購入時原価', '주문 시 원가'),
    kinds: {
      funding: w(
        '待定退款去向 · 按收款号核对原路退款',
        '待定退款去向 · 按收款號核對原路退款',
        'Refund destination pending · check receipt',
        '返金先未確定・入金 ID で確認',
        '환불 경로 미정 · 입금 번호로 확인'
      ),
      payment: w('支付待核对', '付款待核對', 'Check payment', '支払い確認', '결제 확인'),
      chain: w(
        '链上入账待核验',
        '鏈上入帳待核驗',
        'Verify on-chain receipt',
        'オンチェーン入金確認',
        '온체인 입금 검증'
      ),
      refund: w(
        '渠道退款待跟进',
        '通路退款待跟進',
        'Review channel refund',
        '決済経路の返金確認',
        '채널 환불 검토'
      ),
      supply: w(
        '采购结果不明 · 查原单',
        '採購結果不明 · 查原單',
        'Procurement · check original request',
        '仕入れ・元の依頼を確認',
        '매입 · 원요청 확인'
      ),
      fulfillment: w('订单待审核', '訂單待審核', 'Review order', '注文審査', '주문 검토'),
      support: w('售后待回复', '售後待回覆', 'Support reply due', '要返信', '지원 답변 필요'),
      inventory: w(
        '上架商品缺货',
        '上架商品缺貨',
        'Published item sold out',
        '公開商品が在庫切れ',
        '공개 상품 품절'
      ),
      finance: w('账本巡检异常', '帳本巡檢異常', 'Ledger discrepancy', '帳簿差異', '원장 불일치'),
      statement: w('渠道日结差异', '通路日結差異', 'Statement mismatch', '日次照合差異', '일 마감 불일치'),
      mail: w('邮件未送达', '郵件未送達', 'Mail undelivered', 'メール未達', '이메일 미전송'),
      hook: w('回调未送达', '回呼未送達', 'Webhook failed', '通知未達', '웹훅 실패'),
      job: w('任务异常', '工作異常', 'Job failed', 'ジョブ異常', '작업 오류'),
    },
  };
}
