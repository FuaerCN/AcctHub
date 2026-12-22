import type { SupportedLocale } from './enums';
import type { ErrorPatternRule } from './error-patterns';

function pick(loc: SupportedLocale, zhCN: string, zhTW: string, en: string, ja: string, ko: string): string {
  return { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko }[loc];
}

const STATIC_SETTLEMENT_RULES: ReadonlyArray<readonly [RegExp, string, string, string, string, string]> = [
  [
    /^退款进度已变化，或账户无法记账，请刷新后核对$/,
    '退款进度已变化，或账户无法记账，请刷新后核对',
    '退款進度已變化，或帳戶無法記帳，請重新整理後核對',
    'Refund status has changed or the account ledger cannot be posted. Refresh and verify.',
    '返金状況が変化したか、口座への記帳ができません。更新して確認してください。',
    '환불 진행 상태가 변경되었거나 계정 장부에 기록할 수 없습니다. 새로고침 후 확인해 주세요.',
  ],
  [
    /^退款证明编号已用于其他订单$/,
    '退款证明编号已用于其他订单',
    '退款證明編號已用於其他訂單',
    'This refund reference ID has already been used for another order.',
    'この返金証明番号はすでに別の注文で使用されています。',
    '이 환불 증빙 번호는 이미 다른 주문에 사용되었습니다.',
  ],
  [
    /^请选择有效的全站退款模式$/,
    '请选择有效的全站退款模式',
    '請選擇有效的全站退款模式',
    'Please select a valid site-wide refund mode.',
    '有効なサイト全体の返金モードを選択してください。',
    '유효한 사이트 전체 환불 모드를 선택해 주세요.',
  ],
  [
    /^订单金额无效$/,
    '订单金额无效',
    '訂單金額無效',
    'Invalid order amount.',
    '注文金額が無効です。',
    '주문 금액이 유효하지 않습니다.',
  ],
  [
    /^该订单需退回原钱包$/,
    '该订单需退回原钱包',
    '該訂單需退回原錢包',
    'This order must be refunded to the original wallet.',
    'この注文は元のウォレットへ返金する必要があります。',
    '이 주문은 원래 지갑으로 환불해야 합니다.',
  ],
  [
    /^仅已确认失败的会员在线订单可执行钱包补偿$/,
    '仅已确认失败的会员在线订单可执行钱包补偿',
    '僅已確認失敗的會員線上訂單可執行錢包補償',
    'Wallet compensation is only available for confirmed-failed online member orders.',
    'ウォレット補償は失敗が確定した会員オンライン注文のみ対象です。',
    '지갑 보상은 실패가 확정된 회원 온라인 주문에만 적용할 수 있습니다.',
  ],
  [
    /^未找到与订单匹配的已收款原交易，需先核对支付记录$/,
    '未找到与订单匹配的已收款原交易，需先核对支付记录',
    '未找到與訂單匹配的已收款原交易，需先核對支付記錄',
    'No matching settled payment transaction was found for this order. Verify payment records first.',
    '注文に一致する決済済み取引が見つかりません。先に決済記録を確認してください。',
    '주문에 일치하는 결제 완료 원거래를 찾을 수 없습니다. 먼저 결제 기록을 확인해 주세요.',
  ],
  [
    /^退款证明必须匹配原交易、退款金额和币种，并提供唯一凭据编号$/,
    '退款证明必须匹配原交易、退款金额和币种，并提供唯一凭据编号',
    '退款證明必須匹配原交易、退款金額和幣種，並提供唯一憑據編號',
    'Refund proof must match the original transaction, amount, and currency with a unique reference ID.',
    '返金証明は元の取引・金額・通貨と一致し、一意の証憑番号が必要です。',
    '환불 증빙은 원거래, 환불 금액, 통화와 일치해야 하며 고유 증빙 번호가 필요합니다.',
  ],
  [
    /^仅已付款订单可退款，待支付、过期、处理中及已退款订单需先核对状态$/,
    '仅已付款订单可退款，待支付、过期、处理中及已退款订单需先核对状态',
    '僅已付款訂單可退款，待支付、過期、處理中及已退款訂單需先核對狀態',
    'Only paid orders can be refunded. Check pending, expired, processing, or already refunded orders first.',
    '返金できるのは支払済み注文のみです。未払い・期限切れ・処理中・返金済みの状態を確認してください。',
    '결제 완료된 주문만 환불할 수 있습니다. 대기, 만료, 처리 중 또는 이미 환불된 상태를 먼저 확인해 주세요.',
  ],
  [
    /^当前生产环境已关闭内置演示收银台，请启用真实支付插件或使用站内余额支付$/,
    '当前生产环境已关闭内置演示收银台，请启用真实支付插件或使用站内余额支付',
    '目前正式環境已關閉內建演示收銀台，請啟用真實支付外掛或使用站內餘額支付',
    'The built-in demo checkout is disabled in production. Enable a live payment gateway or pay with wallet balance.',
    '本番環境ではデモ決済が無効です。本番決済プラグインを有効にするか、残高でお支払いください。',
    '운영 환경에서는 데모 결제가 비활성화되어 있습니다. 실제 결제 플러그인을 활성화하거나 잔액으로 결제해 주세요.',
  ],
  [
    /^生产环境已关闭沙盒测试余额加款接口$/,
    '生产环境已关闭沙盒测试余额加款接口',
    '正式環境已關閉沙盒測試餘額加款介面',
    'Sandbox balance top-up endpoint is disabled in production.',
    '本番環境ではサンドボックス残高チャージAPIは無効です。',
    '운영 환경에서는 샌드박스 테스트 잔액 충전 API가 비활성화되어 있습니다.',
  ],
  [
    /^生产环境已禁用本地沙盒模拟支付回调$/,
    '生产环境已禁用本地沙盒模拟支付回调',
    '正式環境已停用本地沙盒模擬支付回調',
    'Local sandbox payment callback simulation is disabled in production.',
    '本番環境ではローカルサンドボックス決済コールバックは無効です。',
    '운영 환경에서는 로컬 샌드박스 모의 결제 콜백이 비활성화되어 있습니다.',
  ],
  [
    /^代理等级已变更，请重新选择要升级的等级$/,
    '代理等级已变更，请重新选择要升级的等级',
    '代理等級已變更，請重新選擇要升級的等級',
    'Agent tier has changed. Please re-select the tier to upgrade to.',
    '代理店ランクが変更されました。アップグレード先を再選択してください。',
    '에이전트 등급이 변경되었습니다. 업그레이드할 등급을 다시 선택해 주세요.',
  ],
  [
    /^您的代理等级状态正在变更中，请勿并发重复提交$/,
    '您的代理等级状态正在变更中，请勿并发重复提交',
    '您的代理等級狀態正在變更中，請勿併發重複提交',
    'Your agent tier upgrade is already in progress. Do not submit duplicate requests.',
    '代理店ランクの更新が進行中です。重複送信しないでください。',
    '에이전트 등급 상태가 변경 중입니다. 중복 요청을 보내지 마세요.',
  ],
  [
    /^未找到该分站私有商品$/,
    '未找到该分站私有商品',
    '未找到該分站私有商品',
    'Private storefront product not found.',
    '分店プライベート商品が見つかりません。',
    '해당 서브스토어 전용 상품을 찾을 수 없습니다.',
  ],
  [
    /^总管理员账号不可购买或升级代理身份，请在「运营总控后台」统一管理。?$/,
    '总管理员账号不可购买或升级代理身份，请在「运营总控后台」统一管理。',
    '總管理員帳號不可購買或升級代理身份，請在「營運總控後台」統一管理。',
    'Super-admin accounts cannot purchase or upgrade agent tiers. Manage via the Admin Console.',
    '総管理者アカウントは代理店プランを購入・アップグレードできません。管理コンソールから操作してください。',
    '최고 관리자 계정은 에이전트 등급을 구매하거나 업그레이드할 수 없습니다. 운영 콘솔에서 관리해 주세요.',
  ],
];

/**
 * 退款结算、支付网关、代理欠款提现与上游履约多语种错误规则表
 */
export function buildSettlementAndFulfillmentErrorPatterns(): ErrorPatternRule[] {
  return [
    ...STATIC_SETTLEMENT_RULES.map(
      ([matchZh, zhCN, zhTW, en, ja, ko]): ErrorPatternRule => ({
        matchZh,
        render: (_m, loc) => pick(loc, zhCN, zhTW, en, ja, ko),
      })
    ),
    {
      matchZh: /^您的平台钱包余额仍不足以支付拿货底价\s*¥([\d.,]+)，请先充值后再试$/,
      render: (m, loc) =>
        pick(
          loc,
          `您的平台钱包余额仍不足以支付拿货底价 ¥${m[1]}，请先充值后再试`,
          `您的平台錢包餘額仍不足以支付拿貨底價 ¥${m[1]}，請先儲值後再試`,
          `Your platform wallet balance is still below the wholesale floor of ¥${m[1]}. Please top up and retry.`,
          `プラットフォームウォレット残高が仕入れ原価 ¥${m[1]} に不足しています。チャージ後に再試行してください。`,
          `플랫폼 지갑 잔액이 공급 원가 ¥${m[1]}보다 부족합니다. 충전 후 다시 시도해 주세요.`
        ),
    },
    {
      matchZh: /^订单\s+([^\s]+)\s+当前状态为\s+([^，,]+)，无法进入履约$/,
      render: (m, loc) =>
        pick(
          loc,
          `订单 ${m[1]} 当前状态为 ${m[2]}，无法进入履约`,
          `訂單 ${m[1]} 目前狀態為 ${m[2]}，無法進入履約`,
          `Order ${m[1]} is currently in status ${m[2]} and cannot enter fulfillment.`,
          `注文 ${m[1]} の現在ステータスは ${m[2]} のため、納品処理へ進めません。`,
          `주문 ${m[1]}의 현재 상태는 ${m[2]}이므로 이행 단계로 진행할 수 없습니다.`
        ),
    },
    {
      matchZh: /^Stripe\s+([A-Z]{3,10})\s+兑人民币汇率必须为有限正数$/,
      render: (m, loc) =>
        pick(
          loc,
          `Stripe ${m[1]} 兑人民币汇率必须为有限正数`,
          `Stripe ${m[1]} 兌人民幣匯率必須為有限正數`,
          `Stripe ${m[1]}-to-CNY exchange rate must be a finite positive number.`,
          `Stripe の ${m[1]}/CNY 為替レートは有限の正数である必要があります。`,
          `Stripe ${m[1]}/CNY 환율은 유한한 양수여야 합니다.`
        ),
    },
    {
      matchZh: /^(Stripe 收银台|支付宝当面付网关)异常重定向 HTTP\s+(\d+)$/,
      render: (m, loc) => {
        const isStripe = m[1].startsWith('Stripe');
        return pick(
          loc,
          `${m[1]}异常重定向 HTTP ${m[2]}`,
          `${isStripe ? 'Stripe 收銀台' : '支付寶當面付閘道'}異常重新導向 HTTP ${m[2]}`,
          `${isStripe ? 'Stripe Checkout' : 'Alipay F2F gateway'} returned an unexpected redirect (HTTP ${m[2]}).`,
          `${isStripe ? 'Stripe チェックアウト' : 'Alipay 対面決済ゲートウェイ'}で不正なリダイレクト（HTTP ${m[2]}）が発生しました。`,
          `${isStripe ? 'Stripe 결제창' : 'Alipay 대면결제 게이트웨이'}에서 비정상 리디렉션(HTTP ${m[2]})이 발생했습니다.`
        );
      },
    },
    {
      matchZh:
        /^当前存在\s*¥([\d.,]+)\s*历史退款分润欠款需优先抵扣，扣除欠款后最大可提现余额为\s*¥([\d.,]+)$/,
      render: (m, loc) =>
        pick(
          loc,
          `当前存在 ¥${m[1]} 历史退款分润欠款需优先抵扣，扣除欠款后最大可提现余额为 ¥${m[2]}`,
          `目前存在 ¥${m[1]} 歷史退款分潤欠款需優先抵扣，扣除欠款後最大可提領餘額為 ¥${m[2]}`,
          `You have ¥${m[1]} in prior refund commission clawback due first. Maximum withdrawable balance after offset is ¥${m[2]}.`,
          `過去の返金報酬相殺分 ¥${m[1]} が優先控除されます。控除後の最大出金可能額は ¥${m[2]} です。`,
          `이전 환불 수수료 정산 미수금 ¥${m[1]}이 우선 차감됩니다. 차감 후 최대 출금 가능 잔액은 ¥${m[2]}입니다.`
        ),
    },
    {
      matchZh: /^您当前已达成或超越「(.+)」，无需重复购买。?$/,
      render: (m, loc) =>
        pick(
          loc,
          `您当前已达成或超越「${m[1]}」，无需重复购买。`,
          `您目前已達成或超越「${m[1]}」，無需重複購買。`,
          `You have already reached or exceeded "${m[1]}". No need to purchase again.`,
          `すでに「${m[1]}」以上を達成しているため、重複購入は不要です。`,
          `이미 '${m[1]}' 등급 이상을 달성하여 중복 구매할 필요가 없습니다.`
        ),
    },
    {
      matchZh: /^单次最多导入\s*(\d+)\s*条自有卡密$/,
      render: (m, loc) =>
        pick(
          loc,
          `单次最多导入 ${m[1]} 条自有卡密`,
          `單次最多匯入 ${m[1]} 條自有卡密`,
          `You can import at most ${m[1]} private card keys per batch.`,
          `1回のインポートで登録できる自社キーは最大 ${m[1]} 件です。`,
          `한 번에 최대 ${m[1]}개의 자체 카드키만 가져올 수 있습니다.`
        ),
    },
    {
      matchZh: /^回调请求头 Nonce 与正文 Nonce 不一致（疑似防重放绕过拦截）$/,
      render: (_m, loc) =>
        pick(
          loc,
          '回调请求头 Nonce 与正文 Nonce 不一致（疑似防重放绕过拦截）',
          '回調請求標頭 Nonce 與正文 Nonce 不一致（疑似防重放繞過攔截）',
          'Webhook header nonce does not match payload nonce (potential replay bypass blocked).',
          'Webhook ヘッダーの Nonce と本文の Nonce が一致しません（リプレイ回避の疑いで遮断）。',
          'Webhook 헤더의 Nonce와 본문 Nonce가 일치하지 않습니다(리플레이 우회 시도로 차단됨).'
        ),
    },
    {
      matchZh: /^检测到上游回调 Nonce 被复用于不同签名报文，已拦截重放$/,
      render: (_m, loc) =>
        pick(
          loc,
          '检测到上游回调 Nonce 被复用于不同签名报文，已拦截重放',
          '偵測到上游回調 Nonce 被複用於不同簽章報文，已攔截重放',
          'Upstream webhook nonce reuse across distinct signed payloads detected and blocked.',
          '上流 Webhook の Nonce が異なる署名ペイロードで再利用されたため遮断しました。',
          '상위 Webhook Nonce가 서로 다른 서명 페이로드에 재사용되어 차단되었습니다.'
        ),
    },
    {
      matchZh: /^上游回调签名回执已绑定其他采购尝试，已拦截跨尝试重放串单$/,
      render: (_m, loc) =>
        pick(
          loc,
          '上游回调签名回执已绑定其他采购尝试，已拦截跨尝试重放串单',
          '上游回調簽章回執已綁定其他採購嘗試，已攔截跨嘗試重放串單',
          'Upstream signed webhook receipt is already bound to another procurement attempt.',
          'この上流署名済みコールバックはすでに別の仕入れ試行に紐づいているため遮断しました。',
          '이 상위 서명 콜백 영수증은 이미 다른 조달 시도에 바인딩되어 차단되었습니다.'
        ),
    },
    {
      matchZh: /^Webhook 回填凭证数量或唯一性不足订单购买件数（需至少\s*(\d+)\s*条不同凭证）$/,
      render: (m, loc) =>
        pick(
          loc,
          `Webhook 回填凭证数量或唯一性不足订单购买件数（需至少 ${m[1]} 条不同凭证）`,
          `Webhook 回填憑證數量或唯一性不足訂單購買件數（需至少 ${m[1]} 條不同憑證）`,
          `Webhook fulfillment payload has fewer than ${m[1]} distinct credentials required for this order.`,
          `Webhook 納品データの有効かつ一意な認証情報数が注文数量（最低 ${m[1]} 件）に不足しています。`,
          `Webhook 전달 자격 증명의 개수 또는 고유성이 주문 수량(최소 ${m[1]}개)보다 부족합니다.`
        ),
    },
    {
      matchZh: /^交付凭证行数（(\d+)）(少于|超过)订单购买件数（(\d+)）$/,
      render: (m, loc) => {
        const isLess = m[2] === '少于';
        return pick(
          loc,
          `交付凭证行数（${m[1]}）${m[2]}订单购买件数（${m[3]}）`,
          `交付憑證行數（${m[1]}）${isLess ? '少於' : '超過'}訂單購買件數（${m[3]}）`,
          `Delivery credential lines (${m[1]}) ${isLess ? 'are fewer than' : 'exceed'} the ordered quantity (${m[3]}).`,
          `納品キーの行数（${m[1]}）が注文数量（${m[3]}）${isLess ? '未満です' : 'を超えています'}。`,
          `전달 자격 증명 줄 수(${m[1]})가 주문 수량(${m[3]})보다 ${isLess ? '적습니다' : '많습니다'}.`
        );
      },
    },
    {
      matchZh: /^支付宝当面付预下单失败：(.+)$/,
      render: (m, loc) =>
        pick(
          loc,
          `支付宝当面付预下单失败：${m[1]}`,
          `支付寶當面付預下單失敗：${m[1]}`,
          `Alipay Face-to-Face pre-order failed: ${m[1]}`,
          `Alipay 対面決済の事前注文に失敗しました：${m[1]}`,
          `Alipay 대면결제 사전 주문에 실패했습니다: ${m[1]}`
        ),
    },
    {
      matchZh: /^Stripe\s+([A-Z]{3})\s+兑人民币汇率必须为有限正数$/,
      render: (m, loc) =>
        pick(
          loc,
          `Stripe ${m[1]} 兑人民币汇率必须为有限正数`,
          `Stripe ${m[1]} 兌人民幣匯率必須為有限正數`,
          `Stripe ${m[1]}-to-CNY exchange rate must be a finite positive number.`,
          `Stripe の ${m[1]} 対人民元為替レートは有限の正の数である必要があります。`,
          `Stripe ${m[1]} 대비 위안화 환율은 유한한 양수여야 합니다.`
        ),
    },
    {
      matchZh: /^Stripe 创建收银台失败：(.+)$/,
      render: (m, loc) =>
        pick(
          loc,
          `Stripe 创建收银台失败：${m[1]}`,
          `Stripe 建立收銀台失敗：${m[1]}`,
          `Failed to create Stripe Checkout session: ${m[1]}`,
          `Stripe チェックアウトの作成に失敗しました：${m[1]}`,
          `Stripe 결제 세션 생성에 실패했습니다: ${m[1]}`
        ),
    },
    {
      matchZh: /^(钱包充值|代理升级)支付单缺少 user_id（([^）]+)）$/,
      render: (m, loc) => {
        const isTopup = m[1] === '钱包充值';
        return pick(
          loc,
          `${m[1]}支付单缺少 user_id（${m[2]}）`,
          `${isTopup ? '錢包儲值' : '代理升級'}支付單缺少 user_id（${m[2]}）`,
          `${isTopup ? 'Wallet top-up' : 'Agent upgrade'} payment intent is missing user_id (${m[2]}).`,
          `${isTopup ? 'ウォレットチャージ' : '代理店アップグレード'}決済インテントに user_id がありません（${m[2]}）。`,
          `${isTopup ? '지갑 충전' : '에이전트 업그레이드'} 결제 건에 user_id가 누락되었습니다(${m[2]}).`
        );
      },
    },
    {
      matchZh: /^请先提交退款申请再核对结果$/,
      render: (_m, loc) =>
        pick(
          loc,
          '请先提交退款申请再核对结果',
          '請先提交退款申請再核對結果',
          'Submit a refund request before reconciling the result.',
          '結果を照合する前に返金申請を提出してください。',
          '결과를 대사하기 전에 먼저 환불 요청을 제출해 주세요.'
        ),
    },
    {
      matchZh: /^需通过原网关核对未知退款，当前无法查询$/,
      render: (_m, loc) =>
        pick(
          loc,
          '需通过原网关核对未知退款，当前无法查询',
          '需透過原閘道核對未知退款，目前無法查詢',
          'Unknown refund status must be verified with the original gateway, which is currently unavailable.',
          '不明な返金状態は元の決済ゲートウェイで照合する必要がありますが、現在照会できません。',
          '알 수 없는 환불 상태는 원래 결제 게이트웨이에서 확인해야 하지만 현재 조회할 수 없습니다.'
        ),
    },
    {
      matchZh: /^原网关未确认该证明对应的全额退款已成功$/,
      render: (_m, loc) =>
        pick(
          loc,
          '原网关未确认该证明对应的全额退款已成功',
          '原閘道未確認該證明對應的全額退款已成功',
          'The original gateway has not confirmed a completed full refund for this proof.',
          '元の決済ゲートウェイではこの証跡に対応する全額返金の完了が確認されていません。',
          '원래 결제 게이트웨이에서 해당 증빙의 전액 환불 완료가 확인되지 않았습니다.'
        ),
    },
    {
      matchZh: /^无法访问原网关，请按当前记录继续对账$/,
      render: (_m, loc) =>
        pick(
          loc,
          '无法访问原网关，请按当前记录继续对账',
          '無法存取原閘道，請依目前紀錄繼續對帳',
          'Original gateway is unreachable; continue reconciling against the current record.',
          '元の決済ゲートウェイに接続できません。現在の記録をもとに照合を継続してください。',
          '원래 결제 게이트웨이에 접속할 수 없습니다. 현재 기록을 기준으로 대사를 계속해 주세요.'
        ),
    },
    {
      matchZh: /^无效的退款(操作|去向)$/,
      render: (m, loc) => {
        const isAction = m[1] === '操作';
        return pick(
          loc,
          `无效的退款${m[1]}`,
          `無效的退款${m[1]}`,
          isAction ? 'Invalid refund action.' : 'Invalid refund destination.',
          isAction ? '無効な返金操作です。' : '無効な返金先です。',
          isAction ? '유효하지 않은 환불 작업입니다.' : '유효하지 않은 환불 대상입니다.'
        );
      },
    },
    {
      matchZh: /^仅可处理已确认失败的异常订单$/,
      render: (_m, loc) =>
        pick(
          loc,
          '仅可处理已确认失败的异常订单',
          '僅可處理已確認失敗的異常訂單',
          'Only confirmed failed orders can be processed here.',
          '失敗が確定した異常注文のみ処理できます。',
          '실패가 확정된 이상 주문만 처리할 수 있습니다.'
        ),
    },
    {
      matchZh: /^请先创建退款记录$/,
      render: (_m, loc) =>
        pick(
          loc,
          '请先创建退款记录',
          '請先建立退款紀錄',
          'Create a refund record first.',
          '先に返金レコードを作成してください。',
          '먼저 환불 기록을 생성해 주세요.'
        ),
    },
    {
      matchZh: /^该原交易已关联其他退款记录，请先对账$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该原交易已关联其他退款记录，请先对账',
          '該原交易已關聯其他退款紀錄，請先對帳',
          'This original transaction is already linked to another refund record. Reconcile it first.',
          'この元取引には別の返金レコードが紐づいています。先に照合してください。',
          '해당 원거래에 이미 다른 환불 기록이 연결되어 있습니다. 먼저 대사해 주세요.'
        ),
    },
    {
      matchZh: /^退款去向已固化，请按原记录继续核对$/,
      render: (_m, loc) =>
        pick(
          loc,
          '退款去向已固化，请按原记录继续核对',
          '退款去向已固化，請依原紀錄繼續核對',
          'The refund destination is locked; continue reconciling using the original record.',
          '返金先はすでに確定しています。元の記録に従って照合を継続してください。',
          '환불 대상이 이미 확정되었습니다. 기존 기록에 따라 대사를 계속해 주세요.'
        ),
    },
    {
      matchZh: /^该订单已完成退款$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该订单已完成退款',
          '該訂單已完成退款',
          'This order has already been refunded.',
          'この注文はすでに返金完了しています。',
          '이 주문은 이미 환불이 완료되었습니다.'
        ),
    },
    {
      matchZh: /^钱包退款不接收外部证明$/,
      render: (_m, loc) =>
        pick(
          loc,
          '钱包退款不接收外部证明',
          '錢包退款不接收外部證明',
          'Wallet refunds do not accept external refund proofs.',
          'ウォレット返金では外部証跡を受け付けていません。',
          '지갑 환불은 외부 증빙을 허용하지 않습니다.'
        ),
    },
  ];
}
