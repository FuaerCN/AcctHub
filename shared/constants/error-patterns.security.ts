import type { ErrorPatternRule } from './error-patterns';

/**
 * 安全校验（Turnstile）、风控熔断与 IP/CIDR 黑名单、上游回调验签及发信网关 5 语种错误规则
 */
export function buildSecurityAndRiskErrorPatterns(): ErrorPatternRule[] {
  return [
    {
      matchZh: /人机验证校验失败：缺少有效的 Turnstile 凭证/,
      render: (_m, loc) =>
        ({
          'zh-CN': '人机验证校验失败：缺少有效的 Turnstile 凭证',
          'zh-TW': '人機驗證校驗失敗：缺少有效的 Turnstile 憑證',
          en: 'Human verification failed: missing valid Turnstile token.',
          ja: 'ボット検証に失敗しました：有効な Turnstile トークンがありません。',
          ko: '사람 인증에 실패했습니다: 유효한 Turnstile 토큰이 없습니다.',
        })[loc],
    },
    {
      matchZh: /人机验证服务暂不可用，请刷新重试/,
      render: (_m, loc) =>
        ({
          'zh-CN': '人机验证服务暂不可用，请刷新重试',
          'zh-TW': '人機驗證服務暫不可用，請重新整理重試',
          en: 'Human verification service is temporarily unavailable. Please refresh and try again.',
          ja: 'ボット検証サービスは一時的に利用できません。再読み込みしてお試しください。',
          ko: '사람 인증 서비스를 일시적으로 사용할 수 없습니다. 새로고침 후 다시 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /人机验证未通过，请重新完成安全校验/,
      render: (_m, loc) =>
        ({
          'zh-CN': '人机验证未通过，请重新完成安全校验',
          'zh-TW': '人機驗證未通過，請重新完成安全校驗',
          en: 'Human verification did not pass. Please complete the security check again.',
          ja: 'ボット検証を通過できませんでした。セキュリティ確認をやり直してください。',
          ko: '사람 인증을 통과하지 못했습니다. 보안 확인을 다시 완료해 주세요.',
        })[loc],
    },
    {
      matchZh: /当前请求 IP 已被列入平台安全黑名单/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'IP_BLACKLISTED: 当前请求 IP 已被列入平台安全黑名单',
          'zh-TW': 'IP_BLACKLISTED: 目前請求 IP 已被列入平台安全黑名單',
          en: 'IP_BLACKLISTED: Your IP address is on the platform security blocklist.',
          ja: 'IP_BLACKLISTED: 現在のリクエスト IP はプラットフォームの安全ブロックリストに登録されています。',
          ko: 'IP_BLACKLISTED: 현재 요청 IP가 플랫폼 보안 차단 목록에 등록되어 있습니다.',
        })[loc],
    },
    {
      matchZh: /^IP 或 CIDR 网段不能为空$/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'IP 或 CIDR 网段不能为空',
          'zh-TW': 'IP 或 CIDR 網段不能為空',
          en: 'IP address or CIDR range cannot be empty.',
          ja: 'IP アドレスまたは CIDR 範囲は空にできません。',
          ko: 'IP 주소 또는 CIDR 대역은 비워둘 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /CIDR 网段格式无效（仅允许包含一个斜杠）/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'CIDR 网段格式无效（仅允许包含一个斜杠）',
          'zh-TW': 'CIDR 網段格式無效（僅允許包含一個斜線）',
          en: 'Invalid CIDR format (only one slash is allowed).',
          ja: 'CIDR 形式が無効です（スラッシュは 1 つのみ使用できます）。',
          ko: 'CIDR 대역 형식이 올바르지 않습니다 (슬래시는 하나만 허용됩니다).',
        })[loc],
    },
    {
      matchZh: /^CIDR 掩码位数必须为有效整数$/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'CIDR 掩码位数必须为有效整数',
          'zh-TW': 'CIDR 遮罩位數必須為有效整數',
          en: 'CIDR prefix length must be a valid integer.',
          ja: 'CIDR プレフィックス長は有効な整数である必要があります。',
          ko: 'CIDR 마스크 길이는 유효한 정수여야 합니다.',
        })[loc],
    },
    {
      matchZh: /IPv4 CIDR 掩码位数须在 \/8 至 \/32 之间/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'IPv4 CIDR 掩码位数须在 /8 至 /32 之间（禁止过宽网段全站误封）',
          'zh-TW': 'IPv4 CIDR 遮罩位數須在 /8 至 /32 之間（禁止過寬網段全站誤封）',
          en: 'IPv4 CIDR prefix must be between /8 and /32 to prevent overly broad blocks.',
          ja: 'IPv4 CIDR のプレフィックス長は /8 から /32 の間で指定してください（広範囲誤遮断防止）。',
          ko: 'IPv4 CIDR 마스크는 광범위한 오차단 방지를 위해 /8에서 /32 사이여야 합니다.',
        })[loc],
    },
    {
      matchZh: /禁止将本地回环或 0\.0\.0\.0 保留网段列入黑名单/,
      render: (_m, loc) =>
        ({
          'zh-CN': '禁止将本地回环或 0.0.0.0 保留网段列入黑名单',
          'zh-TW': '禁止將本機回環或 0.0.0.0 保留網段列入黑名單',
          en: 'Loopback or 0.0.0.0 reserved ranges cannot be added to the blocklist.',
          ja: 'ループバックまたは 0.0.0.0 予約範囲はブロックリストに追加できません。',
          ko: '로컬 루프백 또는 0.0.0.0 예약 대역은 차단 목록에 추가할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /IPv6 CIDR 掩码位数须在 \/16 至 \/128 之间/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'IPv6 CIDR 掩码位数须在 /16 至 /128 之间（禁止过宽网段全站误封）',
          'zh-TW': 'IPv6 CIDR 遮罩位數須在 /16 至 /128 之間（禁止過寬網段全站誤封）',
          en: 'IPv6 CIDR prefix must be between /16 and /128 to prevent overly broad blocks.',
          ja: 'IPv6 CIDR のプレフィックス長は /16 から /128 の間で指定してください（広範囲誤遮断防止）。',
          ko: 'IPv6 CIDR 마스크는 광범위한 오차단 방지를 위해 /16에서 /128 사이여야 합니다.',
        })[loc],
    },
    {
      matchZh: /禁止将 IPv6 未指定或本地回环地址列入黑名单/,
      render: (_m, loc) =>
        ({
          'zh-CN': '禁止将 IPv6 未指定或本地回环地址列入黑名单',
          'zh-TW': '禁止將 IPv6 未指定或本機回環位址列入黑名單',
          en: 'IPv6 unspecified or loopback addresses cannot be added to the blocklist.',
          ja: 'IPv6 の未指定アドレスやループバックアドレスはブロックリストに追加できません。',
          ko: 'IPv6 미지정 주소 또는 루프백 주소는 차단 목록에 추가할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /请输入合法的 IPv4 \/ IPv6 地址或 CIDR 网段/,
      render: (_m, loc) =>
        ({
          'zh-CN': '请输入合法的 IPv4 / IPv6 地址或 CIDR 网段',
          'zh-TW': '請輸入合法的 IPv4 / IPv6 位址或 CIDR 網段',
          en: 'Please enter a valid IPv4/IPv6 address or CIDR range.',
          ja: '有効な IPv4 / IPv6 アドレスまたは CIDR 範囲を入力してください。',
          ko: '유효한 IPv4 / IPv6 주소 또는 CIDR 대역을 입력해 주세요.',
        })[loc],
    },
    {
      matchZh: /禁止将本地回环或 0\.0\.0\.0 地址列入黑名单/,
      render: (_m, loc) =>
        ({
          'zh-CN': '禁止将本地回环或 0.0.0.0 地址列入黑名单',
          'zh-TW': '禁止將本機回環或 0.0.0.0 位址列入黑名單',
          en: 'Loopback or 0.0.0.0 addresses cannot be added to the blocklist.',
          ja: 'ループバックまたは 0.0.0.0 アドレスはブロックリストに追加できません。',
          ko: '로컬 루프백 또는 0.0.0.0 주소는 차단 목록에 추가할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /站点正在紧急安全维护中，暂时停止接收新批采订单/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'MAINTENANCE_MODE: 站点正在紧急安全维护中，暂时停止接收新批采订单',
          'zh-TW': 'MAINTENANCE_MODE: 站點正在緊急安全維護中，暫時停止接收新批採訂單',
          en: 'MAINTENANCE_MODE: Site is under emergency maintenance and not accepting new wholesale orders.',
          ja: 'MAINTENANCE_MODE: 緊急メンテナンス中のため新規卸売注文の受付を一時停止しています。',
          ko: 'MAINTENANCE_MODE: 긴급 보안 점검 중으로 신규 도매 주문을 일시 중단했습니다.',
        })[loc],
    },
    {
      matchZh: /平台当前处于紧急暂停自动发卡模式，暂不执行 API 自动出卡/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'EMERGENCY_HOLD: 平台当前处于紧急暂停自动发卡模式，暂不执行 API 自动出卡',
          'zh-TW': 'EMERGENCY_HOLD: 平台目前處於緊急暫停自動發卡模式，暫不執行 API 自動出卡',
          en: 'EMERGENCY_HOLD: Automated delivery is temporarily paused on the platform.',
          ja: 'EMERGENCY_HOLD: 自動発券が一時停止中のため、API 自動納品は現在実行できません。',
          ko: 'EMERGENCY_HOLD: 플랫폼 자동 발급이 긴급 일시 중지되어 API 자동 출고를 진행할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /批采订单金额异常，已触发防 0 元购熔断拦截/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'RISK_BLOCKED: 批采订单金额异常，已触发防 0 元购熔断拦截',
          'zh-TW': 'RISK_BLOCKED: 批採訂單金額異常，已觸發防 0 元購熔斷攔截',
          en: 'RISK_BLOCKED: Wholesale order amount is abnormal and blocked by zero-price protection.',
          ja: 'RISK_BLOCKED: 卸売注文金額が異常なため、ゼロ円購入防止サーキットブレーカーで遮断しました。',
          ko: 'RISK_BLOCKED: 도매 주문 금액이 비정상적이어서 0원 결제 방지 차단기가 작동했습니다.',
        })[loc],
    },
    {
      matchZh: /订单价格异常击穿风控成本保护线，已拦截/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'RISK_BLOCKED: 订单价格异常击穿风控成本保护线，已拦截',
          'zh-TW': 'RISK_BLOCKED: 訂單價格異常擊穿風控成本保護線，已攔截',
          en: 'RISK_BLOCKED: Order price breached the risk-control minimum cost floor and was blocked.',
          ja: 'RISK_BLOCKED: 注文価格がリスク管理の原価下限を下回ったため遮断しました。',
          ko: 'RISK_BLOCKED: 주문 가격이 리스크 관리 원가 보호선을 하회하여 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /全站出卡速率触及安全熔断阀，请稍后重试/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'RATE_CIRCUIT_OPEN: 全站出卡速率触及安全熔断阀，请稍后重试',
          'zh-TW': 'RATE_CIRCUIT_OPEN: 全站出卡速率觸及安全熔斷閥，請稍後重試',
          en: 'RATE_CIRCUIT_OPEN: Global delivery rate limit tripped. Please retry later.',
          ja: 'RATE_CIRCUIT_OPEN: サイト全体の発券レート制限に達しました。しばらくしてから再試行してください。',
          ko: 'RATE_CIRCUIT_OPEN: 전체 발급 속도 제한이 작동했습니다. 잠시 후 다시 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /今日上游自动采购额度已达安全上限/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'UPSTREAM_CAP_REACHED: 今日上游自动采购额度已达安全上限',
          'zh-TW': 'UPSTREAM_CAP_REACHED: 今日上游自動採購額度已達安全上限',
          en: 'UPSTREAM_CAP_REACHED: Daily upstream auto-procurement safety limit has been reached.',
          ja: 'UPSTREAM_CAP_REACHED: 本日の仕入れ先自動発注の安全上限に達しました。',
          ko: 'UPSTREAM_CAP_REACHED: 오늘 공급처 자동 발주 안전 한도에 도달했습니다.',
        })[loc],
    },
    {
      matchZh: /该上游货源未配置独立 Webhook\/API Secret 签名密钥，已拒绝异步回调/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该上游货源未配置独立 Webhook/API Secret 签名密钥，已拒绝异步回调',
          'zh-TW': '該上游貨源未設定獨立 Webhook/API Secret 簽章金鑰，已拒絕非同步回呼',
          en: 'Upstream source has no dedicated Webhook/API signing secret configured. Callback rejected.',
          ja: 'この仕入れ先には専用の Webhook/API 署名シークレットが未設定のためコールバックを拒否しました。',
          ko: '해당 공급처에 전용 Webhook/API 서명 키가 설정되지 않아 콜백이 거부되었습니다.',
        })[loc],
    },
    {
      matchZh: /回调请求头时间戳与正文时间戳不一致/,
      render: (_m, loc) =>
        ({
          'zh-CN': '回调请求头时间戳与正文时间戳不一致（疑似防重放绕过拦截）',
          'zh-TW': '回呼請求標頭時間戳記與內文時間戳記不一致（疑似防重放繞過攔截）',
          en: 'Callback header timestamp does not match body timestamp. Blocked to prevent replay.',
          ja: 'コールバックヘッダーと本文のタイムスタンプが一致しません（リプレイ防止遮断）。',
          ko: '콜백 헤더 타임스탬프와 본문 타임스탬프가 일치하지 않아 재전송 방지를 위해 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /回调时间戳已过期或格式非法/,
      render: (_m, loc) =>
        ({
          'zh-CN': '回调时间戳已过期或格式非法（防重放拦截）',
          'zh-TW': '回呼時間戳記已過期或格式非法（防重放攔截）',
          en: 'Callback timestamp is expired or invalid. Blocked to prevent replay.',
          ja: 'コールバックのタイムスタンプが期限切れまたは無効な形式です（リプレイ防止遮断）。',
          ko: '콜백 타임스탬프가 만료되었거나 형식이 올바르지 않아 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /缺少回调签名 \(sign \/ X-Webhook-Signature\)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '缺少回调签名 (sign / X-Webhook-Signature)',
          'zh-TW': '缺少回呼簽章 (sign / X-Webhook-Signature)',
          en: 'Missing callback signature (sign / X-Webhook-Signature).',
          ja: 'コールバック署名 (sign / X-Webhook-Signature) が不足しています。',
          ko: '콜백 서명(sign / X-Webhook-Signature)이 누락되었습니다.',
        })[loc],
    },
    {
      matchZh: /回调携带多个不一致的签名字段，已拦截/,
      render: (_m, loc) =>
        ({
          'zh-CN': '回调携带多个不一致的签名字段，已拦截',
          'zh-TW': '回呼攜帶多個不一致的簽章欄位，已攔截',
          en: 'Callback contains conflicting signature fields and was blocked.',
          ja: 'コールバックに矛盾する複数の署名フィールドが含まれていたため遮断しました。',
          ko: '콜백에 서로 일치하지 않는 복수의 서명 필드가 포함되어 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /^回调签名校验失败$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '回调签名校验失败',
          'zh-TW': '回呼簽章校驗失敗',
          en: 'Callback signature verification failed.',
          ja: 'コールバック署名の検証に失敗しました。',
          ko: '콜백 서명 검증에 실패했습니다.',
        })[loc],
    },
    {
      matchZh: /^上游源不存在$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '上游源不存在',
          'zh-TW': '上游來源不存在',
          en: 'Upstream source not found.',
          ja: '仕入れ先が見つかりません。',
          ko: '공급처를 찾을 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^未匹配到对应的上游采购订单$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '未匹配到对应的上游采购订单',
          'zh-TW': '未匹配到對應的上游採購訂單',
          en: 'No matching upstream procurement order was found.',
          ja: '対応する仕入れ先発注が見つかりませんでした。',
          ko: '일치하는 공급처 발주 주문을 찾을 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /上游回调单号与已绑定采购单号不一致，已拦截防错配交付/,
      render: (_m, loc) =>
        ({
          'zh-CN': '上游回调单号与已绑定采购单号不一致，已拦截防错配交付',
          'zh-TW': '上游回呼單號與已綁定採購單號不一致，已攔截防錯配交付',
          en: 'Upstream callback order ID does not match the bound purchase order. Blocked.',
          ja: '仕入れ先コールバック注文番号が紐付け済み発注番号と一致しないため遮断しました。',
          ko: '공급처 콜백 주문번호가 연결된 발주 번호와 일치하지 않아 오배송 방지를 위해 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /上游回调商户单号与已绑定采购幂等单号不一致，已拦截防错配交付/,
      render: (_m, loc) =>
        ({
          'zh-CN': '上游回调商户单号与已绑定采购幂等单号不一致，已拦截防错配交付',
          'zh-TW': '上游回呼商戶單號與已綁定採購冪等單號不一致，已攔截防錯配交付',
          en: 'Upstream callback merchant order number does not match the bound idempotency key. Blocked.',
          ja: '仕入れ先コールバックの加盟店注文番号が冪等キーと一致しないため遮断しました。',
          ko: '공급처 콜백 가맹점 주문번호가 연결된 멱등 번호와 일치하지 않아 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /^当前站点未开启邮箱发信$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前站点未开启邮箱发信',
          'zh-TW': '目前站點未開啟信箱寄信',
          en: 'Email sending is not enabled on this site.',
          ja: 'このサイトではメール送信が有効になっていません。',
          ko: '현재 사이트에서 이메일 발송이 활성화되어 있지 않습니다.',
        })[loc],
    },
    {
      matchZh: /^当前站点已关闭到货邮件$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前站点已关闭到货邮件',
          'zh-TW': '目前站點已關閉到貨郵件',
          en: 'Restock alert emails are disabled on this site.',
          ja: 'このサイトでは再入荷通知メールが無効になっています。',
          ko: '현재 사이트에서 재입고 알림 이메일이 비활성화되어 있습니다.',
        })[loc],
    },
    {
      matchZh: /请先填写发件人邮箱地址 \(From Email\)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '请先填写发件人邮箱地址 (From Email)',
          'zh-TW': '請先填寫寄件人信箱位址 (From Email)',
          en: 'Please enter the sender email address (From Email) first.',
          ja: '先に送信元メールアドレス (From Email) を入力してください。',
          ko: '먼저 발신자 이메일 주소(From Email)를 입력해 주세요.',
        })[loc],
    },
    {
      matchZh: /^请先填写 Mailgun 发信域名$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '请先填写 Mailgun 发信域名',
          'zh-TW': '請先填寫 Mailgun 寄信網域',
          en: 'Please enter the Mailgun sending domain first.',
          ja: '先に Mailgun 送信ドメインを入力してください。',
          ko: '먼저 Mailgun 발신 도메인을 입력해 주세요.',
        })[loc],
    },
    {
      matchZh: /^请先填写自定义发信网关 URL$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '请先填写自定义发信网关 URL',
          'zh-TW': '請先填寫自訂寄信閘道 URL',
          en: 'Please enter the custom mail gateway URL first.',
          ja: '先にカスタムメールゲートウェイ URL を入力してください。',
          ko: '먼저 사용자 지정 메일 게이트웨이 URL을 입력해 주세요.',
        })[loc],
    },
    {
      matchZh: /^未启用自动发信或订单尚未交付$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '未启用自动发信或订单尚未交付',
          'zh-TW': '未啟用自動寄信或訂單尚未交付',
          en: 'Auto email delivery is disabled or the order has not been delivered yet.',
          ja: '自動メール送信が無効か、注文がまだ納品されていません。',
          ko: '자동 이메일 발송이 비활성화되었거나 주문이 아직 출고되지 않았습니다.',
        })[loc],
    },
    {
      matchZh: /代理拿货折扣必须在 0\.10 [–-] 1\.00 之间/,
      render: (_m, loc) =>
        ({
          'zh-CN': '代理拿货折扣必须在 0.10 – 1.00 之间',
          'zh-TW': '代理拿貨折扣必須在 0.10 – 1.00 之間',
          en: 'Agent wholesale discount must be between 0.10 and 1.00.',
          ja: '代理店の仕入れ割引率は 0.10 ～ 1.00 の間で指定してください。',
          ko: '대리점 도매 할인율은 0.10 ~ 1.00 사이여야 합니다.',
        })[loc],
    },
    ...buildBuyerPaymentAndOAuthExactRules(),
  ];
}

function exactLocaleRule(zhCN: string, zhTW: string, en: string, ja: string, ko: string): ErrorPatternRule {
  const escaped = zhCN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dict = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko } as const;
  return {
    matchZh: new RegExp(`^${escaped}$`),
    render: (_m, loc) => dict[loc],
  };
}

function buildBuyerPaymentAndOAuthExactRules(): ErrorPatternRule[] {
  return [
    exactLocaleRule(
      '生产环境禁止使用本地回环地址作为 OAuth 回调或回跳域名',
      '正式環境禁止使用本機迴環位址作為 OAuth 回呼或回跳網域',
      'Loopback addresses are not allowed as OAuth callback or return domains in production.',
      '本番環境ではローカルループバックアドレスを OAuth コールバックまたは戻りドメインに使用できません。',
      '프로덕션 환경에서는 로컬 루프백 주소를 OAuth 콜백 또는 리디렉션 도메인으로 사용할 수 없습니다.'
    ),
    exactLocaleRule(
      '生产环境 OAuth 回调或回跳域名禁止携带非标准端口',
      '正式環境 OAuth 回呼或回跳網域禁止攜帶非標準連接埠',
      'Non-standard ports are not allowed in OAuth callback or return domains in production.',
      '本番環境では OAuth コールバックまたは戻りドメインに非標準ポートを含めることはできません。',
      '프로덕션 환경에서는 OAuth 콜백 또는 리디렉션 도메인에 비표준 포트를 포함할 수 없습니다.'
    ),
    exactLocaleRule(
      '支付宝当面付尚未完成 AppID 与应用私钥配置',
      '支付寶當面付尚未完成 AppID 與應用私鑰設定',
      'Alipay Face-to-Face Pay AppID and application private key are not configured yet.',
      'Alipay 対面決済の AppID およびアプリ秘密鍵がまだ設定されていません。',
      'Alipay 대면 결제의 AppID 및 앱 개인 키가 아직 설정되지 않았습니다.'
    ),
    exactLocaleRule(
      '本地卡密库存入账未完成',
      '本機卡密庫存入帳未完成',
      'Local inventory stock posting is incomplete.',
      'ローカル在庫の計上が完了していません。',
      '로컬 재고 반영이 완료되지 않았습니다.'
    ),
    exactLocaleRule(
      '当前环境仅允许 Stripe 正式 Secret Key',
      '目前環境僅允許 Stripe 正式 Secret Key',
      'Only a Stripe live Secret Key is allowed in this environment.',
      'この環境では Stripe の本番 Secret Key のみ許可されています。',
      '현재 환경에서는 Stripe 운영용 Secret Key만 허용됩니다.'
    ),
    exactLocaleRule(
      '当前环境仅允许 Stripe 正式 Publishable Key',
      '目前環境僅允許 Stripe 正式 Publishable Key',
      'Only a Stripe live Publishable Key is allowed in this environment.',
      'この環境では Stripe の本番 Publishable Key のみ許可されています。',
      '현재 환경에서는 Stripe 운영용 Publishable Key만 허용됩니다.'
    ),
    exactLocaleRule(
      'Stripe 币种仅支持 USD、CNY 和 HKD',
      'Stripe 幣別僅支援 USD、CNY 與 HKD',
      'Stripe only supports USD, CNY, and HKD currencies.',
      'Stripe の対応通貨は USD・CNY・HKD のみです。',
      'Stripe 통화는 USD, CNY 및 HKD만 지원합니다.'
    ),
    exactLocaleRule(
      '易支付网关尚未完成商户 PID / 网关地址 / 密钥配置',
      '易支付閘道尚未完成商戶 PID / 閘道位址 / 金鑰設定',
      'Epay gateway merchant PID, endpoint URL, or secret key is not configured yet.',
      'Epay ゲートウェイの加盟店 PID・ゲートウェイ URL・シークレットキーが未設定です。',
      'Epay 게이트웨이의 가맹점 PID, 게이트웨이 주소 또는 시크릿 키가 설정되지 않았습니다.'
    ),
    exactLocaleRule(
      'Stripe 支付金额超出币种精度或金额范围',
      'Stripe 付款金額超出幣別精度或金額範圍',
      'Stripe payment amount exceeds currency precision or allowed range.',
      'Stripe の決済金額が通貨の精度または許容範囲を超えています。',
      'Stripe 결제 금액이 통화 정밀도 또는 허용 범위를 초과했습니다.'
    ),
    exactLocaleRule(
      'Stripe 尚未配置 Secret Key 与 Webhook Secret',
      'Stripe 尚未設定 Secret Key 與 Webhook Secret',
      'Stripe Secret Key and Webhook Secret are not configured yet.',
      'Stripe の Secret Key と Webhook Secret がまだ設定されていません。',
      'Stripe Secret Key와 Webhook Secret이 아직 설정되지 않았습니다.'
    ),
    exactLocaleRule(
      'Stripe 返回的 Checkout 会话不属于正式模式',
      'Stripe 回傳的 Checkout 工作階段不屬於正式模式',
      'The Stripe Checkout session returned is not in live mode.',
      'Stripe から返された Checkout セッションは本番モードではありません。',
      'Stripe에서 반환된 Checkout 세션이 운영 모드가 아닙니다.'
    ),
    exactLocaleRule(
      'Stripe 回调 client_reference_id 与 metadata.intent_no 不一致',
      'Stripe 回呼 client_reference_id 與 metadata.intent_no 不一致',
      'Stripe webhook client_reference_id does not match metadata.intent_no.',
      'Stripe Webhook の client_reference_id と metadata.intent_no が一致しません。',
      'Stripe 웹훅의 client_reference_id와 metadata.intent_no가 일치하지 않습니다.'
    ),
    exactLocaleRule(
      'Stripe 回调关联支付单不存在或收款通道不匹配',
      'Stripe 回呼關聯支付單不存在或收款通道不符',
      'The Stripe webhook payment intent does not exist or its channel does not match.',
      'Stripe Webhook に対応する決済レコードが存在しないか、チャネルが一致しません。',
      'Stripe 웹훅에 연결된 결제 건이 존재하지 않거나 결제 채널이 일치하지 않습니다.'
    ),
    exactLocaleRule(
      'Stripe 回调支付单结算模式与收款归属不一致',
      'Stripe 回呼支付單結算模式與收款歸屬不一致',
      'The Stripe webhook settlement mode does not match the payment owner.',
      'Stripe Webhook の精算モードと受取先が一致しません。',
      'Stripe 웹훅의 정산 방식과 수취 계정이 일치하지 않습니다.'
    ),
    exactLocaleRule(
      'Stripe 直收回调命中了非归属分站域名，已安全拦截',
      'Stripe 直收回呼命中了非歸屬分站網域，已安全攔截',
      'Stripe direct-collect webhook hit a non-owning tenant domain and was blocked.',
      'Stripe 直接決済 Webhook が別テナントのドメインに到達したため遮断されました。',
      'Stripe 직접 수취 웹훅이 소유자가 아닌 분점 도메인으로 전달되어 차단되었습니다.'
    ),
    exactLocaleRule(
      '当前环境拒绝 Stripe 非正式模式事件',
      '目前環境拒絕 Stripe 非正式模式事件',
      'Non-live Stripe events are rejected in this environment.',
      'この環境では Stripe のテストモードイベントは拒否されます。',
      '현재 환경에서는 Stripe 테스트 모드 이벤트를 허용하지 않습니다.'
    ),
    exactLocaleRule(
      '当前环境拒绝 Stripe 非正式模式 Checkout 会话',
      '目前環境拒絕 Stripe 非正式模式 Checkout 工作階段',
      'Non-live Stripe Checkout sessions are rejected in this environment.',
      'この環境では Stripe のテストモード Checkout セッションは拒否されます。',
      '현재 환경에서는 Stripe 테스트 모드 Checkout 세션을 허용하지 않습니다.'
    ),
    exactLocaleRule(
      'Stripe 收据缺少有效的已付款状态、会话号、币种或金额',
      'Stripe 收據缺少有效的已付款狀態、工作階段編號、幣別或金額',
      'Stripe receipt is missing a valid paid status, session ID, currency, or amount.',
      'Stripe の領収書に有効な支払済ステータス・セッション ID・通貨または金額がありません。',
      'Stripe 영수증에 유효한 결제 완료 상태, 세션 ID, 통화 또는 금액이 누락되었습니다.'
    ),
    exactLocaleRule(
      '此支付单不是模拟支付单',
      '此支付單不是模擬支付單',
      'This payment intent is not a sandbox payment.',
      'この決済レコードはサンドボックス決済ではありません。',
      '이 결제 건은 시뮬레이션 결제가 아닙니다.'
    ),
    exactLocaleRule(
      '模拟支付单金额无效',
      '模擬支付單金額無效',
      'Invalid sandbox payment amount.',
      'サンドボックス決済の金額が無効です。',
      '시뮬레이션 결제 금액이 유효하지 않습니다.'
    ),
    exactLocaleRule(
      '该会员存在并发新增的余额、订单或代理绑定，不可物理删除，请改用「拉黑」',
      '該會員存在並發新增的餘額、訂單或代理綁定，不可實體刪除，請改用「封鎖」',
      'This member has concurrently added balance, orders, or agent bindings and cannot be permanently deleted. Please ban the account instead.',
      'この会員には並行追加された残高・注文または代理店連携があるため完全削除できません。代わりに利用停止をご利用ください。',
      '이 회원에게 동시에 추가된 잔액, 주문 또는 대리점 연동이 있어 영구 삭제할 수 없습니다. 대신 차단을 이용해 주세요.'
    ),
  ];
}
