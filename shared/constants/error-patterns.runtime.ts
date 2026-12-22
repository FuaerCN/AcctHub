import type { SupportedLocale } from './enums';
import type { ErrorPatternRule } from './error-patterns';

function pick(loc: SupportedLocale, zhCN: string, zhTW: string, en: string, ja: string, ko: string): string {
  return { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko }[loc];
}

/**
 * 多租户 SaaS 深度对抗场景错误规则表：
 * 覆盖多租户 SaaS 域名治理与反溯源冲突、分站直收补款、组合套餐/拼团/秒杀放行拦截、
 * OAuth/SSO 租户边界、售后换新互斥与退款状态机全量 5 语种对齐
 */
export function buildRuntimeAndTenantErrorPatterns(): ErrorPatternRule[] {
  return [
    {
      matchZh: /^生产环境已关闭免回调沙盒直充/,
      render: (_m, loc) =>
        pick(
          loc,
          '生产环境已关闭免回调沙盒直充，请使用充值卡密 (CDK) 或真实支付网关回调',
          '正式環境已關閉免回呼沙盒直充，請使用儲值卡密 (CDK) 或真實支付閘道回呼',
          'Callback-free sandbox top-up is disabled in production. Please use a gift code (CDK) or a live payment gateway.',
          '本番環境ではサンドボックス即時チャージは無効です。チャージコード（CDK）または本番決済ゲートウェイをご利用ください。',
          '운영 환경에서는 콜백 없는 샌드박스 충전이 비활성화되어 있습니다. 충전 코드(CDK) 또는 실제 결제 게이트웨이를 이용해 주세요.'
        ),
    },
    {
      matchZh: /^账户状态异常，充值未能入账$/,
      render: (_m, loc) =>
        pick(
          loc,
          '账户状态异常，充值未能入账',
          '帳戶狀態異常，儲值未能入帳',
          'Top-up could not be credited due to abnormal account status.',
          'アカウント状態が異常なため、チャージを反映できませんでした。',
          '계정 상태 이상으로 인해 충전 금액을 입금할 수 없습니다.'
        ),
    },
    {
      matchZh: /^会员账号不存在$/,
      render: (_m, loc) =>
        pick(
          loc,
          '会员账号不存在',
          '會員帳號不存在',
          'Member account not found.',
          '会員アカウントが見つかりません。',
          '회원 계정을 찾을 수 없습니다.'
        ),
    },
    {
      matchZh: /^不能绑定平台主站、其父子域名或系统保留域名/,
      render: (_m, loc) =>
        pick(
          loc,
          '不能绑定平台主站、其父子域名或系统保留域名，请填写您自己的独立域名',
          '不能綁定平台主站、其父子網域或系統保留網域，請填寫您自己的獨立網域',
          'Cannot bind the platform primary domain, its parent/subdomains, or reserved system domains. Please enter your own custom domain.',
          'プラットフォーム本店のドメイン、その親・サブドメイン、または予約済みドメインはバインドできません。独自のカスタムドメインを入力してください。',
          '플랫폼 메인 도메인, 상위·하위 도메인 또는 시스템 예약 도메인은 연결할 수 없습니다. 본인의 독립 도메인을 입력해 주세요.'
        ),
    },
    {
      matchZh: /^批准授权的到期时间必须晚于当前时间$/,
      render: (_m, loc) =>
        pick(
          loc,
          '批准授权的到期时间必须晚于当前时间',
          '核准授權的到期時間必須晚於目前時間',
          'Authorization expiration time must be in the future.',
          '承認有効期限は現在時刻より後の日時を指定してください。',
          '승인 만료 시각은 현재 시각 이후여야 합니다.'
        ),
    },
    {
      matchZh: /^免费二级域基座与 SaaS CNAME 接入域不能相同或互为子域名/,
      render: (_m, loc) =>
        pick(
          loc,
          '免费二级域基座与 SaaS CNAME 接入域不能相同或互为子域名，否则将触发反溯源 404 拦截',
          '免費二級網域基座與 SaaS CNAME 接入網域不能相同或互為子網域，否則將觸發反溯源 404 攔截',
          'Neutral subdomain base and SaaS CNAME target cannot be identical or subdomains of each other to avoid anti-origin 404 blocking.',
          '無料サブドメイン基盤と SaaS CNAME 接続先を同一または親子ドメインにすることはできません（オリジン秘匿 404 遮断の原因となります）。',
          '무료 서브도메인 기반과 SaaS CNAME 대상은 동일하거나 상호 하위 도메인일 수 없습니다(원본 추적 방지 404 차단 유발).'
        ),
    },
    {
      matchZh: /^SaaS CNAME 接入域与已绑定分站独立域名「(.+)」冲突/,
      render: (m, loc) =>
        pick(
          loc,
          `SaaS CNAME 接入域与已绑定分站独立域名「${m[1]}」冲突，已拦截配置`,
          `SaaS CNAME 接入網域與已綁定分站獨立網域「${m[1]}」衝突，已攔截設定`,
          `SaaS CNAME target conflicts with bound storefront custom domain "${m[1]}". Configuration blocked.`,
          `SaaS CNAME 接続先がバインド済み分店ドメイン「${m[1]}」と競合するため、設定を遮断しました。`,
          `SaaS CNAME 대상이 이미 연결된 분점 독립 도메인 "${m[1]}"과 충돌하여 설정이 차단되었습니다.`
        ),
    },
    {
      matchZh: /^免费二级域基座与已绑定分站独立域名「(.+)」冲突/,
      render: (m, loc) =>
        pick(
          loc,
          `免费二级域基座与已绑定分站独立域名「${m[1]}」冲突，请更换二级域基座`,
          `免費二級網域基座與已綁定分站獨立網域「${m[1]}」衝突，請更換二級網域基座`,
          `Neutral subdomain base conflicts with bound storefront custom domain "${m[1]}". Please choose another base domain.`,
          `無料サブドメイン基盤がバインド済み分店ドメイン「${m[1]}」と競合しています。別の基盤ドメインを指定してください。`,
          `무료 서브도메인 기반이 연결된 분점 도메인 "${m[1]}"과 충돌합니다. 다른 기반 도메인을 선택해 주세요.`
        ),
    },
    {
      matchZh: /^主站白名单域名「(.+)」已被分站绑定为独立域名/,
      render: (m, loc) =>
        pick(
          loc,
          `主站白名单域名「${m[1]}」已被分站绑定为独立域名，不可与分站域名重叠`,
          `主站白名單網域「${m[1]}」已被分站綁定為獨立網域，不可與分站網域重疊`,
          `Primary allowlist domain "${m[1]}" is already bound to a partner storefront and cannot overlap.`,
          `本店許可リストドメイン「${m[1]}」は既に分店のカスタムドメインとしてバインドされているため重複できません。`,
          `메인 허용 목록 도메인 "${m[1]}"은 이미 분점 독립 도메인으로 연결되어 있어 중복할 수 없습니다.`
        ),
    },
    {
      matchZh: /^主站白名单域名不能与(?: SaaS CNAME 接入域|免费二级域基座)相同或为其子域名/,
      render: (_m, loc) =>
        pick(
          loc,
          '主站白名单域名不能与 SaaS CNAME 接入域或免费二级域基座相同或为其子域名',
          '主站白名單網域不能與 SaaS CNAME 接入網域或免費二級網域基座相同或為其子網域',
          'Primary allowlist domains cannot match or be subdomains of the SaaS CNAME target or neutral subdomain base.',
          '本店許可リストドメインは SaaS CNAME 接続先または無料サブドメイン基盤と同一・サブドメインにできません。',
          '메인 허용 도메인은 SaaS CNAME 대상이나 무료 서브도메인 기반과 동일하거나 그 하위 도메인일 수 없습니다.'
        ),
    },
    {
      matchZh: /^分站尚未绑定可用独立域名，且平台未配置免费二级域基座$/,
      render: (_m, loc) =>
        pick(
          loc,
          '分站尚未绑定可用独立域名，且平台未配置免费二级域基座',
          '分站尚未綁定可用獨立網域，且平台未設定免費二級網域基座',
          'This storefront has no active custom domain and no platform neutral subdomain base is configured.',
          'この分店には有効なカスタムドメインが未設定で、プラットフォームの無料サブドメイン基盤も設定されていません。',
          '이 분점에 활성화된 독립 도메인이 없으며 플랫폼 무료 서브도메인 기반도 설정되어 있지 않습니다.'
        ),
    },
    {
      matchZh: /^当前代理分站未激活，无法使用 OAuth 回调域名$/,
      render: (_m, loc) =>
        pick(
          loc,
          '当前代理分站未激活，无法使用 OAuth 回调域名',
          '目前代理分站未啟用，無法使用 OAuth 回呼網域',
          'This partner storefront is inactive and cannot use OAuth callback domains.',
          'このパートナー分店は有効化されていないため、OAuth コールバックドメインを利用できません。',
          '현재 파트너 분점이 비활성 상태이므로 OAuth 콜백 도메인을 사용할 수 없습니다.'
        ),
    },
    {
      matchZh: /^组合套餐不能包含自身作为子商品$/,
      render: (_m, loc) =>
        pick(
          loc,
          '组合套餐不能包含自身作为子商品',
          '組合套餐不能包含自身作為子商品',
          'A bundle product cannot include itself as a child item.',
          'セット商品に自分自身を子商品として含めることはできません。',
          '묶음 상품은 자기 자신을 하위 상품으로 포함할 수 없습니다.'
        ),
    },
    {
      matchZh: /^组合套餐子商品 #(\d+) 不存在$/,
      render: (m, loc) =>
        pick(
          loc,
          `组合套餐子商品 #${m[1]} 不存在`,
          `組合套餐子商品 #${m[1]} 不存在`,
          `Bundle child product #${m[1]} was not found.`,
          `セット構成の子商品 #${m[1]} が見つかりません。`,
          `묶음 하위 상품 #${m[1]}을(를) 찾을 수 없습니다.`
        ),
    },
    {
      matchZh: /^组合套餐子商品「(.+)」不属于当前站点归属，禁止跨租户捆绑$/,
      render: (m, loc) =>
        pick(
          loc,
          `组合套餐子商品「${m[1]}」不属于当前站点归属，禁止跨租户捆绑`,
          `組合套餐子商品「${m[1]}」不屬於目前站點歸屬，禁止跨租戶捆綁`,
          `Bundle child product "${m[1]}" does not belong to this storefront. Cross-tenant bundling is prohibited.`,
          `セット子商品「${m[1]}」はこのサイトに属していないため、テナント横断のバンドルは禁止されています。`,
          `묶음 하위 상품 "${m[1]}"은(는) 현재 사이트 소유가 아니므로 교차 테넌트 묶음이 금지됩니다.`
        ),
    },
    {
      matchZh: /^组合套餐子商品「(.+)」本身也是套餐，暂不支持嵌套套餐$/,
      render: (m, loc) =>
        pick(
          loc,
          `组合套餐子商品「${m[1]}」本身也是套餐，暂不支持嵌套套餐`,
          `組合套餐子商品「${m[1]}」本身也是套餐，暫不支援巢狀套餐`,
          `Bundle child product "${m[1]}" is itself a bundle. Nested bundles are not supported.`,
          `セット子商品「${m[1]}」自体がセット商品のため、ネストされたセットはサポートされていません。`,
          `묶음 하위 상품 "${m[1]}" 자체가 묶음 상품이므로 중첩 묶음은 지원되지 않습니다.`
        ),
    },
    {
      matchZh: /^该商品拼团价配置无效$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该商品拼团价配置无效',
          '該商品拼團價設定無效',
          'Invalid group-buy pricing configuration for this product.',
          'この商品の共同購入価格設定が無効です。',
          '이 상품의 공동구매 가격 설정이 유효하지 않습니다.'
        ),
    },
    {
      matchZh: /^生产环境已关闭内置演示收银台$/,
      render: (_m, loc) =>
        pick(
          loc,
          '生产环境已关闭内置演示收银台',
          '正式環境已關閉內建展示收銀台',
          'Built-in demo cashier is disabled in production.',
          '本番環境では内蔵デモレジは無効化されています。',
          '운영 환경에서는 내장 데모 결제창이 비활성화되어 있습니다.'
        ),
    },
    {
      matchZh: /^订单号分配冲突，请重试下单$/,
      render: (_m, loc) =>
        pick(
          loc,
          '订单号分配冲突，请重试下单',
          '訂單號分配衝突，請重試下單',
          'Order number allocation conflict. Please submit your order again.',
          '注文番号の割り当てが競合しました。もう一度ご注文ください。',
          '주문번호 할당이 충돌했습니다. 다시 주문해 주세요.'
        ),
    },
    {
      matchZh:
        /^(?:订单状态已变更，请重新查询订单|订单状态已变化，请刷新核对|订单状态已被其他操作并发变更，请刷新后重试)$/,
      render: (_m, loc) =>
        pick(
          loc,
          '订单状态已并发变更，请刷新后重试',
          '訂單狀態已並發變更，請重新整理後重試',
          'Order status has changed concurrently. Please refresh and try again.',
          '注文ステータスが変更されました。再読み込みしてやり直してください。',
          '주문 상태가 변경되었습니다. 새로고침 후 다시 시도해 주세요.'
        ),
    },
    {
      matchZh: /^原限时秒杀场次已切换结束，无法占用当前场次秒杀名额放行$/,
      render: (_m, loc) =>
        pick(
          loc,
          '原限时秒杀场次已切换结束，无法占用当前场次秒杀名额放行',
          '原限時秒殺場次已切換結束，無法佔用目前場次秒殺名額放行',
          'The original flash-sale window has ended and cannot consume quota from the current flash-sale session.',
          '元のタイムセール枠は終了しているため、現在開催中のセール枠を消費して承認することはできません。',
          '기존 타임세일 회차가 종료되어 현재 회차의 세일 수량을 차감하여 승인할 수 없습니다.'
        ),
    },
    {
      matchZh: /^限时秒杀名额已抢空，无法放行$/,
      render: (_m, loc) =>
        pick(
          loc,
          '限时秒杀名额已抢空，无法放行',
          '限時秒殺名額已搶空，無法放行',
          'Flash-sale quota is sold out and this order cannot be released.',
          'タイムセール枠が完売しているため承認できません。',
          '타임세일 수량이 모두 소진되어 승인할 수 없습니다.'
        ),
    },
    {
      matchZh: /^订单状态已被并发变更或存在在途退款，无法完成发货写入$/,
      render: (_m, loc) =>
        pick(
          loc,
          '订单状态已被并发变更或存在在途退款，无法完成发货写入',
          '訂單狀態已被並發變更或存在在途退款，無法完成發貨寫入',
          'Cannot complete fulfillment write because order status changed concurrently or a refund is in progress.',
          '注文状態が同時変更されたか返金処理が進行中のため、納品書き込みを完了できません。',
          '주문 상태가 동시에 변경되었거나 진행 중인 환불이 있어 발송 처리를 완료할 수 없습니다.'
        ),
    },
    {
      matchZh: /^不支持的分站自有收款通道[：:]\s*(.+)$/,
      render: (m, loc) =>
        pick(
          loc,
          `不支持的分站自有收款通道：${m[1]}`,
          `不支援的分站自有收款通道：${m[1]}`,
          `Unsupported storefront direct-payment channel: ${m[1]}.`,
          `未対応の分店独自決済チャネルです：${m[1]}`,
          `지원되지 않는 분점 자체 결제 채널입니다: ${m[1]}.`
        ),
    },
    {
      matchZh: /^未找到该分站订单$/,
      render: (_m, loc) =>
        pick(
          loc,
          '未找到该分站订单',
          '未找到該分站訂單',
          'Storefront order not found.',
          '該当する分店注文が見つかりません。',
          '해당 분점 주문을 찾을 수 없습니다.'
        ),
    },
    {
      matchZh: /^仅平台代销的分站自有直收待补款订单支持补扣拿货底价$/,
      render: (_m, loc) =>
        pick(
          loc,
          '仅平台代销的分站自有直收待补款订单支持补扣拿货底价',
          '僅平台代銷的分站自有直收待補款訂單支援補扣拿貨底價',
          'Only direct-collect platform-supplied orders awaiting wholesale funding can retry cost deduction.',
          '卸値補填の再試行は、プラットフォーム供給かつ分店直収の補填待ち注文のみ対象です。',
          '플랫폼 공급 분점 직수금 보충 대기 주문만 도매 원가 재차감을 지원합니다.'
        ),
    },
    {
      matchZh: /^该订单当前状态为\s*(\S+)，无需补扣底价$/,
      render: (m, loc) =>
        pick(
          loc,
          `该订单当前状态为 ${m[1]}，无需补扣底价`,
          `該訂單目前狀態為 ${m[1]}，無需補扣底價`,
          `Order is currently in status "${m[1]}" and does not require wholesale cost deduction.`,
          `この注文の現在のステータスは「${m[1]}」のため、卸値の再引き落としは不要です。`,
          `이 주문의 현재 상태는 "${m[1]}"이므로 도매 원가 추가 차감이 필요하지 않습니다.`
        ),
    },
    {
      matchZh: /^该订单正在补发处理中，请稍候刷新$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该订单正在补发处理中，请稍候刷新',
          '該訂單正在補發處理中，請稍候重新整理',
          'Order fulfillment retry is already in progress. Please refresh shortly.',
          'この注文は現在再納品処理中です。しばらくしてから更新してください。',
          '이 주문은 현재 재발송 처리 중입니다. 잠시 후 새로고침해 주세요.'
        ),
    },
    {
      matchZh: /^该规格仅支持上游履约，当前没有可用货源。?$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该规格仅支持上游履约，当前没有可用货源',
          '該規格僅支援上游履約，目前沒有可用貨源',
          'This specification requires upstream fulfillment, and no healthy upstream source is currently available.',
          'この規格は仕入れ先直送専用ですが、現在利用可能な仕入れ先がありません。',
          '이 규격은 공급처 직배송 전용이나 현재 사용 가능한 공급처가 없습니다.'
        ),
    },
    {
      matchZh: /^该订单存在在途未决的上游履约或售后换新采购，请等待查单落定后再执行退款$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该订单存在在途未决的上游履约或售后换新采购，请等待查单落定后再执行退款',
          '該訂單存在在途未決的上游履約或售後換新採購，請等待查單落定後再執行退款',
          'An in-flight upstream fulfillment or warranty replacement is still pending for this order. Wait until polling settles before refunding.',
          'この注文には未確定の仕入れ先履行または交換調達が存在します。照会確定後に返金を実行してください。',
          '이 주문에 진행 중인 공급처 이행 또는 교환 발주가 있습니다. 조회 확정 후 환불을 진행해 주세요.'
        ),
    },
    {
      matchZh: /^组合套餐商品包含多子品凭证，请通过工单回复定向补发对应子品凭证$/,
      render: (_m, loc) =>
        pick(
          loc,
          '组合套餐商品包含多子品凭证，请通过工单回复定向补发对应子品凭证',
          '組合套餐商品包含多子品憑證，請透過工單回覆定向補發對應子品憑證',
          'Bundle orders contain multiple child credentials. Please send targeted replacement credentials via ticket reply.',
          'セット商品には複数の子商品認証情報が含まれるため、チケット返信にて該当子商品の認証情報を個別再送してください。',
          '묶음 상품은 여러 하위 인증 정보를 포함하므로 티켓 답변을 통해 해당 하위 인증 정보를 개별 재발송해 주세요.'
        ),
    },
    {
      matchZh: /^拼车席位商品不支持单卡密自动换新，请在工单内人工协助席位重置$/,
      render: (_m, loc) =>
        pick(
          loc,
          '拼车席位商品不支持单卡密自动换新，请在工单内人工协助席位重置',
          '拼車席位商品不支援單卡密自動換新，請在工單內人工協助席位重置',
          'Shared-seat products do not support single-card automatic replacement. Please assist with seat reset manually in the ticket.',
          'シェア席商品は単一カードの自動交換に対応していません。チケット内で手動にて席リセットをご案内ください。',
          '공유 좌석 상품은 단일 카드 자동 교환을 지원하지 않습니다. 티켓에서 수동으로 좌석 초기화를 지원해 주세요.'
        ),
    },
    {
      matchZh: /^创建异步支付单失败$/,
      render: (_m, loc) =>
        pick(
          loc,
          '创建异步支付单失败，请稍后重试',
          '建立非同步支付單失敗，請稍後重試',
          'Failed to create async payment intent. Please try again.',
          '非同期決済の作成に失敗しました。しばらくしてから再試行してください。',
          '비동기 결제 생성에 실패했습니다. 잠시 후 다시 시도해 주세요.'
        ),
    },
    {
      matchZh: /^无效的 USDT 应付金额$/,
      render: (_m, loc) =>
        pick(
          loc,
          '无效的 USDT 应付金额',
          '無效的 USDT 應付金額',
          'Invalid USDT payable amount.',
          '無効な USDT 支払金額です。',
          '유효하지 않은 USDT 결제 금액입니다.'
        ),
    },
    {
      matchZh: /^OAuth 回调请求必须命中当前站点已配置的回调基础域名$/,
      render: (_m, loc) =>
        pick(
          loc,
          'OAuth 回调请求必须命中当前站点已配置的回调基础域名',
          'OAuth 回呼請求必須命中目前站點已設定的回呼基礎網域',
          'OAuth callback must match the configured callback base domain for this site.',
          'OAuth コールバックはこのサイトで設定されたコールバックベースドメインと一致する必要があります。',
          'OAuth 콜백 요청은 현재 사이트에 설정된 콜백 기본 도메인과 일치해야 합니다.'
        ),
    },
    {
      matchZh: /^授权登录状态已过期、无效或跨站不匹配，请返回本站重新发起登录$/,
      render: (_m, loc) =>
        pick(
          loc,
          '授权登录状态已过期、无效或跨站不匹配，请返回本站重新发起登录',
          '授權登入狀態已過期、無效或跨站不符，請返回本站重新發起登入',
          'OAuth sign-in state expired, is invalid, or mismatched across sites. Please restart sign-in from this site.',
          'OAuth ログイン状態が期限切れまたは不一致です。元のサイトから再度ログインしてください。',
          'OAuth 로그인 상태가 만료되었거나 사이트가 일치하지 않습니다. 원래 사이트에서 다시 로그인해 주세요.'
        ),
    },
    {
      matchZh: /^第三方登录票据无效、已使用或已过期，请重新登录$/,
      render: (_m, loc) =>
        pick(
          loc,
          '第三方登录票据无效、已使用或已过期，请重新登录',
          '第三方登入票據無效、已使用或已過期，請重新登入',
          'Third-party login ticket is invalid, already used, or expired. Please sign in again.',
          'サードパーティログインチケットが無効または期限切れです。再度ログインしてください。',
          '타사 로그인 티켓이 유효하지 않거나 만료되었습니다. 다시 로그인해 주세요.'
        ),
    },
    {
      matchZh: /^独立域名格式无效，请填写如 shop\.yourdomain\.com 的合法域名（不含协议与路径）$/,
      render: (_m, loc) =>
        pick(
          loc,
          '独立域名格式无效，请填写如 shop.yourdomain.com 的合法域名（不含协议与路径）',
          '獨立網域格式無效，請填寫如 shop.yourdomain.com 的合法網域（不含協定與路徑）',
          'Invalid custom domain format. Enter a valid hostname such as shop.yourdomain.com without protocol or path.',
          '独自ドメインの形式が無効です。shop.yourdomain.com のようにプロトコルやパスを除いて入力してください。',
          '사용자 지정 도메인 형식이 올바르지 않습니다. 프로토콜과 경로 없이 shop.yourdomain.com 형식으로 입력해 주세요.'
        ),
    },
    {
      matchZh: /^您当前的代理等级暂不支持绑定独立域名，请先升级代理等级$/,
      render: (_m, loc) =>
        pick(
          loc,
          '您当前的代理等级暂不支持绑定独立域名，请先升级代理等级',
          '您目前的代理等級暫不支援綁定獨立網域，請先升級代理等級',
          'Your current agent tier does not support custom domains. Please upgrade your tier first.',
          '現在の代理店ランクでは独自ドメインを紐付けできません。ランクをアップグレードしてください。',
          '현재 에이전트 등급에서는 사용자 지정 도메인을 연결할 수 없습니다. 먼저 등급을 업그레이드해 주세요.'
        ),
    },
    {
      matchZh: /^该独立域名已被其他分站绑定$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该独立域名已被其他分站绑定',
          '該獨立網域已被其他分站綁定',
          'This custom domain is already bound to another storefront.',
          'この独自ドメインはすでに別の分站に紐付けられています。',
          '이 사용자 지정 도메인은 이미 다른 분점에 연결되어 있습니다.'
        ),
    },
    {
      matchZh: /^未找到该绑定域名记录$/,
      render: (_m, loc) =>
        pick(
          loc,
          '未找到该绑定域名记录',
          '找不到該綁定網域紀錄',
          'Custom domain binding record not found.',
          '指定されたドメイン紐付け記録が見つかりません。',
          '해당 도메인 연결 기록을 찾을 수 없습니다.'
        ),
    },
    {
      matchZh: /^仅已激活生效的域名可设为分站主域名，请先完成 DNS 验证与平台授权$/,
      render: (_m, loc) =>
        pick(
          loc,
          '仅已激活生效的域名可设为分站主域名，请先完成 DNS 验证与平台授权',
          '僅已啟用生效的網域可設為分站主網域，請先完成 DNS 驗證與平台授權',
          'Only active domains can be set as primary. Complete DNS verification and platform authorization first.',
          '有効化済みのドメインのみメインドメインに設定できます。先に DNS 検証と承認を完了してください。',
          '활성화된 도메인만 기본 도메인으로 설정할 수 있습니다. 먼저 DNS 인증과 플랫폼 승인을 완료해 주세요.'
        ),
    },
    {
      matchZh: /^该域名已被吊销，请使用批准授权操作重新核验激活，不可直接(?:同步覆盖状态|修改到期时间)$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该域名已被吊销，请先重新批准授权后再执行此操作',
          '該網域已被吊銷，請先重新核准授權後再執行此操作',
          'This domain has been revoked. Re-approve authorization before updating its status or expiry.',
          'このドメインは失効済みです。状態や有効期限を変更する前に再承認を行ってください。',
          '이 도메인은 취소되었습니다. 상태나 만료일을 변경하기 전에 다시 승인해 주세요.'
        ),
    },
    {
      matchZh: /^(?:指定的换新上游货源编号无效|仅支持已付款且完成交付的关联原订单换新)$/,
      render: (m, loc) =>
        m[0].includes('货源编号')
          ? pick(
              loc,
              '指定的换新上游货源编号无效',
              '指定的換新上游貨源編號無效',
              'Invalid upstream supplier ID specified for replacement.',
              '交換用に指定された仕入先 ID が無効です。',
              '교체용으로 지정된 공급처 ID가 유효하지 않습니다.'
            )
          : pick(
              loc,
              '仅支持已付款且完成交付的关联原订单换新',
              '僅支援已付款且完成交付的關聯原訂單換新',
              'Replacements are only supported for paid and delivered original orders.',
              '交換は支払い済みかつ納品完了した元注文のみ対象です。',
              '교체는 결제가 완료되고 배송된 원 주문에 대해서만 지원됩니다.'
            ),
    },
    {
      matchZh: /^该拼团已过截止时间，请重新开团$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该拼团已过截止时间，请重新开团',
          '該拼團已過截止時間，請重新開團',
          'This group-buy session has expired. Please start a new group.',
          'この共同購入は締切を過ぎました。新しくグループを作成してください。',
          '이 공동구매는 마감되었습니다. 새 공동구매를 시작해 주세요.'
        ),
    },
  ];
}
