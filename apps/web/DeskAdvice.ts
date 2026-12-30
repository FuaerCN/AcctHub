export function advice(lang: string) {
  const i = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang);
  const w = (...values: [string, string, string, string, string]) => values[i] ?? values[2];
  return {
    amount: w('涉及金额', '涉及金額', 'Amount involved', '対象金額', '관련 금액'),
    unknown: w('未确定', '未確定', 'Undetermined', '未確定', '미확정'),
    verify: w(
      '结果待核实，先查原单，勿重复扣款或发货。',
      '結果待核實，先查原單，勿重複扣款或發貨。',
      'Verify the original transaction before charging or delivering again.',
      '元の取引を確認し、二重決済や再発送を避けてください。',
      '원거래를 확인하고 중복 결제 및 배송을 피하세요.'
    ),
    manual: w('需人工核对', '需人工核對', 'Manual review', '要確認', '담당자 확인 필요'),
    guide: w('处理建议', '處理建議', 'Next step', '推奨対応', '권장 조치'),
    supply: w('查看库存', '查看庫存', 'Inventory', '在庫へ', '재고 보기'),
    upstream: w('核对采购', '核對採購', 'Review purchases', '仕入確認', '매입 확인'),
    fulfillment: w('审核交付', '審核交付', 'Review delivery', '引き渡し審査', '배송 검토'),
    hooks: w('查看回调', '查看回呼', 'Webhooks', 'Webhook 管理', '웹훅 보기'),
    retry: w(
      '确认接收端支持幂等，重新投递这条回调？',
      '確認接收端支援冪等，重新投遞此回呼？',
      'After checking recipient deduplication, retry this webhook?',
      '受信側の重複排除を確認し再送しますか？',
      '수신 측 중복 방지를 확인하고 다시 전송할까요?'
    ),
    steps: {
      funding: w(
        '订单已退款，外部实收待确认去向。按收款号核对原路退款。',
        '訂單已退款，外部實收待確認去向。按收款號核對原路退款。',
        'Order refunded. Check the receipt before routing the external payment.',
        '注文は返金済み。入金 ID で外部決済の返金先を確認。',
        '주문 환불 완료. 영수증으로 외부 결제 환불 경로를 확인하세요.'
      ),
      unallocated: w(
        '到账未匹配有效订单。核对重复或晚到款，避免重复发货。',
        '到帳未匹配有效訂單。核對重複或遲到款，避免重複交付。',
        'No matching active order. Check for late or duplicate payment before delivery.',
        '有効な注文なし。遅延・重複入金を確認し、二重提供を防止。',
        '유효 주문이 없습니다. 지연·중복 입금을 확인하고 이중 배송을 방지하세요.'
      ),
      payment: w(
        '渠道状态需复核。核对 Stripe 原单与入账记录。',
        '通路狀態需複核。核對 Stripe 原單與入帳紀錄。',
        'Review the Stripe payment against the ledger.',
        'Stripe の決済と帳簿を照合。',
        'Stripe 원거래와 원장을 대조하세요.'
      ),
      alipay: w(
        '支付宝已超过五分钟未确认。按原单查询后核账。',
        '支付寶已超過五分鐘未確認。按原單查詢後核帳。',
        'Alipay unconfirmed for five minutes. Look up the original payment.',
        '支付宝が5分以上未確定。元の取引を照合。',
        '알리페이 5분 이상 미확정. 원거래를 조회하세요.'
      ),
      chain: w(
        '需人工核验链、地址、金额与确认数。',
        '需人工核驗鏈、地址、金額與確認數。',
        'Manually verify chain, address, amount and confirmations.',
        'チェーン・宛先・金額・承認数を手動確認。',
        '네트워크, 주소, 금액, 승인 횟수를 직접 확인하세요.'
      ),
      late: w(
        '链上核验超时。核对节点状态与交易确认数。',
        '鏈上核驗逾時。核對節點狀態與交易確認數。',
        'Chain check overdue. Check node health and confirmations.',
        '照合遅延。ノードと承認数を確認。',
        '검증 지연. 노드와 승인 횟수를 확인하세요.'
      ),
      refund: w(
        '退款十分钟未确认。先查原退款单，避免重复退款。',
        '退款十分鐘未確認。先查原退款單，避免重複退款。',
        'Refund unconfirmed after ten minutes. Check its status before any retry.',
        '返金が10分以上未確定。再申請の前に照会。',
        '환불 10분 이상 미확정. 재시도 전 기존 환불을 확인하세요.'
      ),
      failed: w(
        '退款失败。核对失败结果和资金解冻凭证。',
        '退款失敗。核對失敗結果與資金解凍憑證。',
        'Refund failed. Check the provider result and release entry.',
        '返金失敗。決済結果と保留解除の仕訳を確認。',
        '환불 실패. 채널 결과와 보류 해제 전표를 확인하세요.'
      ),
      review: w(
        '采购转人工。核对上游交付与本地入库记录。',
        '採購轉人工。核對上游交付與本地入庫紀錄。',
        'Manual review required. Compare supplier delivery and received stock.',
        '手動審査。仕入先の納品と入庫を照合。',
        '수동 검토 필요. 공급업체 납품과 입고 기록을 대조하세요.'
      ),
      supply: w(
        '采购超过两分钟未确认。查原请求，禁止重复采购。',
        '採購超過兩分鐘未確認。查原請求，勿重複採購。',
        'No result for two minutes. Check the original request before reordering.',
        '2分以上未確定。重複発注せず元の依頼を確認。',
        '2분 이상 미확정. 재주문 전에 원요청을 확인하세요.'
      ),
      fulfillment: w(
        '交付等待批准。核对订单和风险条件后再放行。',
        '交付等待核准。核對訂單和風險條件後再放行。',
        'Approval pending. Check order and risk criteria before release.',
        '承認待ち。注文とリスク条件を確認後に承認。',
        '승인 대기. 주문과 위험 조건을 검토하세요.'
      ),
      support: w(
        '最新消息来自买家。核对质保与处理历史后回复。',
        '最新訊息來自買家。核對保固與處理歷史後回覆。',
        'Buyer is waiting. Review warranty and case history before replying.',
        '購入者が返信待ち。保証と対応履歴を確認。',
        '구매자가 답변을 기다립니다. 보증과 처리 내역을 확인하세요.'
      ),
      inventory: w(
        '可售数量为零。核对批次与到期日，补货或下架。',
        '可售數量為零。核對批次與到期日，補貨或下架。',
        'No stock. Check batch expiry, then restock or unpublish.',
        '在庫なし。ロット期限を確認し、補充または公開停止。',
        '재고 없음. 로트 만료일 확인 후 보충하거나 판매를 중지하세요.'
      ),
      finance: w(
        '最近巡检发现差异。对照样本逐笔核查凭证。',
        '最近巡檢發現差異。對照樣本逐筆核查憑證。',
        'Latest check found discrepancies. Trace sample entries.',
        '最新の検査で差異あり。対象仕訳を照合。',
        '최근 검사에서 차이 발견. 표본 전표를 대조하세요.'
      ),
      statement: w(
        '最近日结不一致。按渠道和日期重新核对账单。',
        '最近日結不一致。按通路和日期重新核對帳單。',
        'Daily totals differ. Reconcile the channel and date.',
        '日計に差異。決済別・日別に再照合。',
        '일 마감 불일치. 채널과 날짜별로 대조하세요.'
      ),
      mail: w(
        '投递已终止。核查邮件服务，过期验证码需重新申请。',
        '投遞已終止。核查郵件服務，過期驗證碼需重新申請。',
        'Delivery stopped. Check mail service. Request a fresh code if expired.',
        '送信停止。メールサービスを確認し、期限切れコードは再申請。',
        '전송 종료. 메일 서비스를 확인하고 만료된 코드는 다시 요청하세요.'
      ),
      hook: w(
        '回调停止重试。确认接收端恢复并能去重后再投递。',
        '回呼停止重試。確認接收端恢復並可去重後再投遞。',
        'Retries stopped. Confirm endpoint recovery and deduplication before retrying.',
        '再送停止。受信側の復旧と重複排除を確認後に再送。',
        '재시도 종료. 수신 서버 복구와 중복 방지 확인 후 재전송하세요.'
      ),
      job: w(
        '后台任务已终止。核对原事件凭证并升级给运维。',
        '背景工作已終止。核對原事件憑證並轉交維運。',
        'Job stopped. Trace the event and escalate to operations.',
        '処理停止。元イベントを確認し運用担当へ連絡。',
        '작업 중단. 원이벤트 확인 후 운영팀에 전달하세요.'
      ),
      unknown: w(
        '任务结果不明。先核实是否已生效，勿直接重放。',
        '工作結果不明。先核實是否已生效，勿直接重播。',
        'Outcome unknown. Verify effects before replay.',
        '結果不明。再実行前に処理結果を確認。',
        '결과 불명. 재실행 전에 적용 여부를 확인하세요.'
      ),
    },
  };
}
