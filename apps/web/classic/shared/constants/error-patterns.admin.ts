import type { SupportedLocale } from './enums';
import type { ErrorPatternRule } from './error-patterns';

function pick(loc: SupportedLocale, zhCN: string, zhTW: string, en: string, ja: string, ko: string): string {
  return { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko }[loc];
}

function translateSaasDomainFieldLabel(raw: string, loc: SupportedLocale): string {
  if (raw === '免费二级域基座') {
    return pick(
      loc,
      raw,
      '免費二級網域基座',
      'Free subdomain base',
      '無料サブドメイン基盤',
      '무료 2차 도메인 기반'
    );
  }
  if (raw === 'SaaS CNAME 接入域') {
    return pick(
      loc,
      raw,
      'SaaS CNAME 接入網域',
      'SaaS CNAME target domain',
      'SaaS CNAME 接続先ドメイン',
      'SaaS CNAME 연결 도메인'
    );
  }
  return raw;
}

const STATIC_ADMIN_OPS_RULES: ReadonlyArray<readonly [RegExp, string, string, string, string, string]> = [
  [
    /^请至少输入 3 个字符进行卡密反查$/,
    '请至少输入 3 个字符进行卡密反查',
    '請至少輸入 3 個字元進行卡密反查',
    'Please enter at least 3 characters for credential reverse lookup.',
    'カード認証情報の逆引き検索には3文字以上入力してください。',
    '카드 인증 정보 역검색을 위해 최소 3자 이상 입력해 주세요.',
  ],
  [
    /^代理账号不存在$/,
    '代理账号不存在',
    '代理帳號不存在',
    'Partner account not found.',
    'パートナーアカウントが見つかりません。',
    '파트너 계정을 찾을 수 없습니다.',
  ],
  [
    /^无效的代理状态$/,
    '无效的代理状态',
    '無效的代理狀態',
    'Invalid partner status.',
    '無効なパートナーステータスです。',
    '유효하지 않은 파트너 상태입니다.',
  ],
  [
    /^代理佣金比例必须在 0 – 0\.8 之间$/,
    '代理佣金比例必须在 0 – 0.8 之间',
    '代理佣金比例必須在 0 – 0.8 之間',
    'Partner commission rate must be between 0 and 0.8.',
    'パートナー手数料率は 0 〜 0.8 の範囲で指定してください。',
    '파트너 수수료율은 0 ~ 0.8 사이여야 합니다.',
  ],
  [
    /^加价比例必须在 0 – 500% 之间$/,
    '加价比例必须在 0 – 500% 之间',
    '加價比例必須在 0 – 500% 之間',
    'Markup percentage must be between 0% and 500%.',
    '上乗せ率は 0% 〜 500% の範囲で指定してください。',
    '마진 비율은 0% ~ 500% 사이여야 합니다.',
  ],
  [
    /^指定的主站代理等级不存在$/,
    '指定的主站代理等级不存在',
    '指定的主站代理等級不存在',
    'The specified main-site partner tier does not exist.',
    '指定されたメインサイトのパートナーティアが存在しません。',
    '지정한 메인 스토어 파트너 등급이 존재하지 않습니다.',
  ],
  [
    /^请提供有效的代理等级代码$/,
    '请提供有效的代理等级代码',
    '請提供有效的代理等級代碼',
    'Please provide a valid partner tier code.',
    '有効なパートナーティアコードを入力してください。',
    '유효한 파트너 등급 코드를 입력해 주세요.',
  ],
  [
    /^代理等级代码已存在，请更换后重试$/,
    '代理等级代码已存在，请更换后重试',
    '代理等級代碼已存在，請更換後重試',
    'This partner tier code already exists. Please choose another code.',
    'このパートナーティアコードはすでに存在します。別のコードを指定してください。',
    '이미 존재하는 파트너 등급 코드입니다. 다른 코드를 입력해 주세요.',
  ],
  [
    /^无效的提现审核动作，必须显式传入 paid 或 rejected$/,
    '无效的提现审核动作，必须显式传入 paid 或 rejected',
    '無效的提現審核動作，必須顯式傳入 paid 或 rejected',
    'Invalid withdrawal review action. Must explicitly specify paid or rejected.',
    '無効な出金審査アクションです。paid または rejected を明示してください。',
    '유효하지 않은 출금 심사 작업입니다. paid 또는 rejected를 명시해야 합니다.',
  ],
  [
    /^提现申请不存在$/,
    '提现申请不存在',
    '提現申請不存在',
    'Withdrawal request not found.',
    '出金申請が見つかりません。',
    '출금 신청을 찾을 수 없습니다.',
  ],
  [
    /^该提现申请已处理，无法重复操作$/,
    '该提现申请已处理，无法重复操作',
    '該提現申請已處理，無法重複操作',
    'This withdrawal request has already been processed.',
    'この出金申請はすでに処理済みのため、重複操作はできません。',
    '이미 처리된 출금 신청이므로 중복 처리할 수 없습니다.',
  ],
  [
    /^状态已变更，请刷新重试$/,
    '状态已变更，请刷新重试',
    '狀態已變更，請重新整理後重試',
    'Status has changed. Please refresh and try again.',
    'ステータスが変更されました。再読み込みしてやり直してください。',
    '상태가 변경되었습니다. 새로고침 후 다시 시도해 주세요.',
  ],
  [
    /^优惠面额无效（折扣比例限 1–90%）$/,
    '优惠面额无效（折扣比例限 1–90%）',
    '優惠面額無效（折扣比例限 1–90%）',
    'Invalid coupon value (percentage discount must be between 1% and 90%).',
    'クーポン割引値が無効です（割引率は 1% 〜 90% の範囲内）。',
    '쿠폰 할인 값이 유효하지 않습니다(할인율은 1% ~ 90% 범위).',
  ],
  [
    /^未找到该主站优惠券$/,
    '未找到该主站优惠券',
    '未找到該主站優惠券',
    'Main-site coupon not found.',
    'メインサイトのクーポンが見つかりません。',
    '메인 스토어 쿠폰을 찾을 수 없습니다.',
  ],
  [
    /^制卡面额与数量必须为有效数字$/,
    '制卡面额与数量必须为有效数字',
    '製卡面額與數量必須為有效數字',
    'Gift card denomination and quantity must be valid numbers.',
    'チャージカードの額面と数量には有効な数値を指定してください。',
    '충전 코드 금액과 수량은 유효한 숫자여야 합니다.',
  ],
  [
    /^单张面额需在 ¥1 – ¥50,000 之间$/,
    '单张面额需在 ¥1 – ¥50,000 之间',
    '單張面額需在 ¥1 – ¥50,000 之間',
    'Gift card denomination must be between ¥1 and ¥50,000.',
    '1枚あたりの額面は ¥1 〜 ¥50,000 の範囲で指定してください。',
    '단일 충전 코드 금액은 ¥1 ~ ¥50,000 사이여야 합니다.',
  ],
  [
    /^分站私有商品订单归属对应分站独立履约，不支持在主站总控直接发货覆写$/,
    '分站私有商品订单归属对应分站独立履约，不支持在主站总控直接发货覆写',
    '分站私有商品訂單歸屬對應分站獨立履約，不支援在主站總控直接發貨覆寫',
    'Sub-store private product orders are fulfilled independently by the sub-store and cannot be overwritten from main admin.',
    'サブストア独自商品の注文は該当サブストアが独立して履行するため、メイン管理画面から直接上書き発送できません。',
    '서브 스토어 자체 상품 주문은 해당 스토어에서 독립 이행하므로 메인 관리 콘솔에서 직접 발송 덮어쓰기가 불가합니다.',
  ],
  [
    /^人工发货商品或已下架商品必须显式填写交付凭证内容$/,
    '人工发货商品或已下架商品必须显式填写交付凭证内容',
    '人工發貨商品或已下架商品必須顯式填寫交付憑證內容',
    'Manual-delivery or unlisted products require explicit delivery credential content.',
    '手動発送商品または非公開商品には、納品認証情報の内容を明示的に入力する必要があります。',
    '수동 발송 상품이나 판매 중단 상품은 납품 인증 정보를 직접 입력해야 합니다.',
  ],
  [
    /^该拼团待审订单商品或结算通道不支持拼团放行，请执行退款$/,
    '该拼团待审订单商品或结算通道不支持拼团放行，请执行退款',
    '該拼團待審訂單商品或結算通道不支援拼團放行，請執行退款',
    'This group-buy order under review cannot be approved for group fulfillment. Please issue a refund instead.',
    '審査中の共同購入注文の商品または決済チャネルは共同購入承認に対応していません。返金を実行してください。',
    '심사 대기 중인 공동구매 주문의 상품 또는 정산 채널이 승인을 지원하지 않습니다. 환불을 진행해 주세요.',
  ],
  [
    /^拼团待审订单关联会员不存在，请执行退款$/,
    '拼团待审订单关联会员不存在，请执行退款',
    '拼團待審訂單關聯會員不存在，請執行退款',
    'The member linked to this group-buy order no longer exists. Please issue a refund.',
    '審査中の共同購入注文に紐づく会員が存在しません。返金を実行してください。',
    '공동구매 심사 주문에 연결된 회원이 존재하지 않습니다. 환불을 진행해 주세요.',
  ],
  [
    /^该订单关联优惠券已失效或不存在，无法按折后价人工补单$/,
    '该订单关联优惠券已失效或不存在，无法按折后价人工补单',
    '該訂單關聯優惠券已失效或不存在，無法按折後價人工補單',
    'The coupon linked to this order is invalid or missing; manual confirmation at the discounted price is not allowed.',
    'この注文に紐づくクーポンが無効または存在しないため、割引価格での手動補填はできません。',
    '이 주문에 연결된 쿠폰이 만료되었거나 존재하지 않아 할인가로 수동 보충 처리할 수 없습니다.',
  ],
  [
    /^该订单关联的限量优惠券已被抢完或已过期，无法补单放行$/,
    '该订单关联的限量优惠券已被抢完或已过期，无法补单放行',
    '該訂單關聯的限量優惠券已被搶完或已過期，無法補單放行',
    'The limited coupon linked to this order is exhausted or expired; manual confirmation cannot proceed.',
    'この注文の数量限定クーポンは上限到達または期限切れのため、手動承認できません。',
    '이 주문에 연결된 한정 쿠폰이 소진되었거나 만료되어 수동 승인할 수 없습니다.',
  ],
  [
    /^商品已被删除，无法自动扣库发卡，请改填自定义发货凭证$/,
    '商品已被删除，无法自动扣库发卡，请改填自定义发货凭证',
    '商品已被刪除，無法自動扣庫發卡，請改填自訂發貨憑證',
    'The product has been deleted and cannot auto-allocate stock. Please enter custom delivery credentials instead.',
    '商品が削除されているため在庫から自動割当できません。カスタム納品認証情報を入力してください。',
    '상품이 삭제되어 재고 자동 차감이 불가합니다. 수동 납품 인증 정보를 입력해 주세요.',
  ],
  [
    /^交付凭证为空，已中止置为已交付状态，请填写有效人工发货凭证后重试$/,
    '交付凭证为空，已中止置为已交付状态，请填写有效人工发货凭证后重试',
    '交付憑證為空，已中止置為已交付狀態，請填寫有效人工發貨憑證後重試',
    'Delivery credentials are empty. Marking as delivered was aborted—please enter valid manual credentials and retry.',
    '納品認証情報が空のため納品済みへの変更を中止しました。有効な手動認証情報を入力して再試行してください。',
    '납품 인증 정보가 비어 있어 납품 완료 처리를 중단했습니다. 유효한 수동 인증 정보를 입력한 후 다시 시도해 주세요.',
  ],
  [
    /^单次最多导入 5000 条卡密，请分批导入$/,
    '单次最多导入 5000 条卡密，请分批导入',
    '單次最多匯入 5000 條卡密，請分批匯入',
    'Up to 5,000 card credentials can be imported at once. Please import in batches.',
    '一度にインポートできるカード認証情報は最大5,000件です。分割してインポートしてください。',
    '한 번에 최대 5,000개의 카드 인증 정보만 가져올 수 있습니다. 나누어 가져와 주세요.',
  ],
  [
    /^主站白名单域名不能与 SaaS CNAME 接入域相同或互为父子域名$/,
    '主站白名单域名不能与 SaaS CNAME 接入域相同或互为父子域名',
    '主站白名單網域不能與 SaaS CNAME 接入網域相同或互為父子網域',
    'Main-site allowlisted domains cannot match or overlap as parent/subdomain with the SaaS CNAME target domain.',
    'メインサイト許可ドメインは SaaS CNAME 接続先ドメインと同一または親子ドメイン関係にできません。',
    '메인 스토어 허용 도메인은 SaaS CNAME 연결 도메인과 동일하거나 상위/하위 도메인일 수 없습니다.',
  ],
  [
    /^主站白名单域名不能与免费二级域基座相同或互为父子域名，否则将触发分站泛子域劫持$/,
    '主站白名单域名不能与免费二级域基座相同或互为父子域名，否则将触发分站泛子域劫持',
    '主站白名單網域不能與免費二級網域基座相同或互為父子網域，否則將觸發分站泛子網域劫持',
    'Main-site allowlisted domains cannot match or overlap with the free subdomain base, preventing wildcard tenant hijacking.',
    'メインサイト許可ドメインは無料サブドメイン基盤と同一または親子関係にできません（サブストア乗っ取り防止）。',
    '메인 스토어 허용 도메인은 무료 2차 도메인 기반과 동일하거나 상위/하위 도메인일 수 없습니다(와일드카드 하이재킹 방지).',
  ],
  [
    /^无效工单状态$/,
    '无效工单状态',
    '無效工單狀態',
    'Invalid support ticket status.',
    '無効なチケットステータスです。',
    '유효하지 않은 문의 티켓 상태입니다.',
  ],
  [
    /^Telegram Bot Token 格式无效（形如 123456789:ABCdef\.\.\.）$/,
    'Telegram Bot Token 格式无效（形如 123456789:ABCdef...）',
    'Telegram Bot Token 格式無效（形如 123456789:ABCdef...）',
    'Invalid Telegram Bot Token format (expected e.g. 123456789:ABCdef...).',
    'Telegram Bot Token の形式が無効です（例: 123456789:ABCdef...）。',
    'Telegram Bot Token 형식이 유효하지 않습니다(예: 123456789:ABCdef...).',
  ],
  [
    /^运维通知 Webhook URL 不允许包含 # 片段$/,
    '运维通知 Webhook URL 不允许包含 # 片段',
    '維運通知 Webhook URL 不允許包含 # 片段',
    'Operations notification Webhook URL must not contain a # fragment.',
    '運用通知 Webhook URL に # フラグメントを含めることはできません。',
    '운영 알림 Webhook URL에는 # 프래그먼트를 포함할 수 없습니다.',
  ],
  [
    /^支付渠道需使用 JSON 字符串数组$/,
    '支付渠道需使用 JSON 字符串数组',
    '支付管道需使用 JSON 字串陣列',
    'Payment channels must be formatted as a JSON array of strings.',
    '決済チャネルは JSON 文字列配列で指定してください。',
    '결제 채널은 JSON 문자열 배열 형식이어야 합니다.',
  ],
  [
    /^最低充值金额需在 ¥0\.01 – ¥50,000 之间$/,
    '最低充值金额需在 ¥0.01 – ¥50,000 之间',
    '最低儲值金額需在 ¥0.01 – ¥50,000 之間',
    'Minimum top-up amount must be between ¥0.01 and ¥50,000.',
    '最低チャージ金額は ¥0.01 〜 ¥50,000 の範囲で指定してください。',
    '최소 충전 금액은 ¥0.01 ~ ¥50,000 사이여야 합니다.',
  ],
  [
    /^外部发卡购买链接必须以 http:\/\/ 或 https:\/\/ 开头$/,
    '外部发卡购买链接必须以 http:// 或 https:// 开头',
    '外部發卡購買連結必須以 http:// 或 https:// 開頭',
    'External gift card purchase URL must start with http:// or https://.',
    '外部カード購入リンクは http:// または https:// で始まる必要があります。',
    '외부 충전 코드 구매 링크는 http:// 또는 https://로 시작해야 합니다.',
  ],
  [
    /^AI 接口必须使用 HTTPS，地址不得包含用户凭据、查询参数或片段$/,
    'AI 接口必须使用 HTTPS，地址不得包含用户凭据、查询参数或片段',
    'AI 介面必須使用 HTTPS，位址不得包含使用者憑證、查詢參數或片段',
    'AI endpoint URL must use HTTPS and must not contain credentials, query parameters, or fragments.',
    'AI エンドポイントは HTTPS 必須で、認証情報・クエリパラメータ・フラグメントを含められません。',
    'AI 엔드포인트는 HTTPS를 사용해야 하며 자격 증명, 쿼리 매개변수 또는 프래그먼트를 포함할 수 없습니다.',
  ],
  [
    /^AI 返回内容未包含合法 JSON 对象，请检查模型配置或重试$/,
    'AI 返回内容未包含合法 JSON 对象，请检查模型配置或重试',
    'AI 回傳內容未包含合法 JSON 物件，請檢查模型設定或重試',
    'AI response did not contain a valid JSON object. Please check the model settings or retry.',
    'AI の応答に有効な JSON オブジェクトが含まれていません。モデル設定を確認するか再試行してください。',
    'AI 응답에 유효한 JSON 객체가 없습니다. 모델 설정을 확인하거나 다시 시도해 주세요.',
  ],
  [
    /^AI 返回的 JSON 格式解析失败，请检查模型输出或重试$/,
    'AI 返回的 JSON 格式解析失败，请检查模型输出或重试',
    'AI 回傳的 JSON 格式解析失敗，請檢查模型輸出或重試',
    'Failed to parse JSON returned by AI. Please check model output or retry.',
    'AI が返した JSON の解析に失敗しました。モデル出力を確認するか再試行してください。',
    'AI가 반환한 JSON 구문 분석에 실패했습니다. 모델 출력을 확인하거나 다시 시도해 주세요.',
  ],
  [
    /^尚未配置 AI API Key，请先在「AI 文案引擎」中填入真实大模型密钥$/,
    '尚未配置 AI API Key，请先在「AI 文案引擎」中填入真实大模型密钥',
    '尚未設定 AI API Key，請先在「AI 文案引擎」中填入真實大模型金鑰',
    'AI API Key is not configured yet. Please enter a valid API key in AI Copywriting Engine first.',
    'AI API キーが未設定です。先に「AI コピーエンジン」で有効な API キーを設定してください。',
    'AI API Key가 아직 설정되지 않았습니다. 먼저 「AI 카피라이팅 엔진」에서 유효한 API 키를 입력해 주세요.',
  ],
  [
    /^系统已完成初始化并永久锁定安装向导，请直接登录管理员账号$/,
    '系统已完成初始化并永久锁定安装向导，请直接登录管理员账号',
    '系統已完成初始化並永久鎖定安裝精靈，請直接登入管理員帳號',
    'System initialization is already complete and the setup wizard is permanently locked. Please sign in as administrator.',
    'システムの初期化は完了しセットアップウィザードは恒久ロックされています。管理者アカウントでログインしてください。',
    '시스템 초기화가 완료되어 설치 마법사가 영구 잠금되었습니다. 관리자 계정으로 직접 로그인해 주세요.',
  ],
  [
    /^初始化口令验证失败（请核对环境变量 ADMIN_SECRET）$/,
    '初始化口令验证失败（请核对环境变量 ADMIN_SECRET）',
    '初始化口令驗證失敗（請核對環境變數 ADMIN_SECRET）',
    'Setup secret verification failed (please check the ADMIN_SECRET environment variable).',
    '初期化シークレットの検証に失敗しました（環境変数 ADMIN_SECRET を確認してください）。',
    '초기화 암호 검증에 실패했습니다(환경 변수 ADMIN_SECRET을 확인해 주세요).',
  ],
  [
    /^已有多个管理员，请由运维人员核验安装状态$/,
    '已有多个管理员，请由运维人员核验安装状态',
    '已有多個管理員，請由維運人員核驗安裝狀態',
    'Multiple administrators already exist. Please have operations staff verify the installation state.',
    'すでに複数の管理者が存在します。運用担当者にインストール状態の確認を依頼してください。',
    '이미 여러 관리자가 존재합니다. 운영 담당자에게 설치 상태 확인을 요청해 주세요.',
  ],
  [
    /^请使用已存在的主站管理员邮箱和密码续办安装$/,
    '请使用已存在的主站管理员邮箱和密码续办安装',
    '請使用已存在的主站管理員信箱和密碼續辦安裝',
    'Please resume setup using the existing main-site administrator email and password.',
    '既存のメインサイト管理者のメールアドレスとパスワードでセットアップを続行してください。',
    '기존 메인 스토어 관리자 이메일과 비밀번호를 사용하여 설치를 계속 진행해 주세요.',
  ],
  [
    /^现存管理员账号已被限制访问，禁止续办初始化$/,
    '现存管理员账号已被限制访问，禁止续办初始化',
    '現存管理員帳號已被限制存取，禁止續辦初始化',
    'The existing administrator account is restricted; resuming initialization is forbidden.',
    '既存の管理者アカウントはアクセス制限されているため、初期化を続行できません。',
    '기존 관리자 계정의 접근이 제한되어 초기화를 계속 진행할 수 없습니다.',
  ],
  [
    /^请使用当前管理员密码登录$/,
    '请使用当前管理员密码登录',
    '請使用目前管理員密碼登入',
    'Please sign in using the current administrator password.',
    '現在の管理者パスワードを使用してログインしてください。',
    '현재 관리자 비밀번호를 사용하여 로그인해 주세요.',
  ],
];

export function buildAdminOpsAndAiSetupErrorPatterns(): ErrorPatternRule[] {
  const staticRules: ErrorPatternRule[] = STATIC_ADMIN_OPS_RULES.map(([matchZh, zhCN, zhTW, en, ja, ko]) => ({
    matchZh,
    render: (_m, loc) => pick(loc, zhCN, zhTW, en, ja, ko),
  }));

  const dynamicRules: ErrorPatternRule[] = [
    {
      matchZh: /^该一级大类下仍有关联的\s*(\d+)\s*个二级分类，请先迁移或删除子分类后再操作$/,
      render: (m, loc) =>
        pick(
          loc,
          `该一级大类下仍有关联的 ${m[1]} 个二级分类，请先迁移或删除子分类后再操作`,
          `該一級大類下仍有關聯的 ${m[1]} 個二級分類，請先遷移或刪除子分類後再操作`,
          `This primary group still contains ${m[1]} subcategories. Please move or delete them first.`,
          `この大分類にはまだ ${m[1]} 件のサブカテゴリが紐づいています。先に移動または削除してください。`,
          `이 상위 그룹에 아직 ${m[1]}개의 하위 카테고리가 연결되어 있습니다. 먼저 이동하거나 삭제해 주세요.`
        ),
    },
    {
      matchZh: /^该分类下仍有关联的\s*(\d+)\s*件商品，请先迁移或删除商品后再删除分类$/,
      render: (m, loc) =>
        pick(
          loc,
          `该分类下仍有关联的 ${m[1]} 件商品，请先迁移或删除商品后再删除分类`,
          `該分類下仍有關聯的 ${m[1]} 件商品，請先遷移或刪除商品後再刪除分類`,
          `This category still has ${m[1]} linked product(s). Please move or delete them before deleting the category.`,
          `このカテゴリにはまだ ${m[1]} 件の商品が紐づいています。先に商品を移動または削除してください。`,
          `이 카테고리에 아직 ${m[1]}개의 상품이 연결되어 있습니다. 먼저 상품을 이동하거나 삭제해 주세요.`
        ),
    },
    {
      matchZh: /^当前仍有\s*(\d+)\s*个代理分站绑定在此等级下，请先调整这些代理的等级后再删除$/,
      render: (m, loc) =>
        pick(
          loc,
          `当前仍有 ${m[1]} 个代理分站绑定在此等级下，请先调整这些代理的等级后再删除`,
          `目前仍有 ${m[1]} 個代理分站綁定在此等級下，請先調整這些代理的等級後再刪除`,
          `${m[1]} partner storefront(s) are still assigned to this tier. Please reassign them before deleting.`,
          `現在 ${m[1]} 件のパートナーストアがこのティアに紐づいています。先にティアを変更してから削除してください。`,
          `현재 ${m[1]}개의 파트너 스토어가 이 등급에 연결되어 있습니다. 먼저 등급을 변경한 후 삭제해 주세요.`
        ),
    },
    {
      matchZh: /^主站已存在同名优惠券码「([^」]+)」$/,
      render: (m, loc) =>
        pick(
          loc,
          `主站已存在同名优惠券码「${m[1]}」`,
          `主站已存在同名優惠券碼「${m[1]}」`,
          `Coupon code "${m[1]}" already exists on the main storefront.`,
          `メインサイトにクーポンコード「${m[1]}」がすでに存在します。`,
          `메인 스토어에 동일한 쿠폰 코드 "${m[1]}"이(가) 이미 존재합니다.`
        ),
    },
    {
      matchZh: /^订单当前状态为\s*(\S+)，不支持该操作$/,
      render: (m, loc) =>
        pick(
          loc,
          `订单当前状态为 ${m[1]}，不支持该操作`,
          `訂單目前狀態為 ${m[1]}，不支援該操作`,
          `Order is currently in "${m[1]}" status and does not support this operation.`,
          `注文の現在ステータスは「${m[1]}」のため、この操作は実行できません。`,
          `주문 현재 상태가 "${m[1]}"이므로 이 작업을 지원하지 않습니다.`
        ),
    },
    {
      matchZh: /^(.+)格式无效，请填写合法的独立域名（如 edge\.yourdomain\.com）$/,
      render: (m, loc) => {
        const label = translateSaasDomainFieldLabel(m[1].trim(), loc);
        return pick(
          loc,
          `${label}格式无效，请填写合法的独立域名（如 edge.yourdomain.com）`,
          `${label}格式無效，請填寫合法的獨立網域（如 edge.yourdomain.com）`,
          `Invalid ${label} format. Please enter a valid domain name (e.g. edge.yourdomain.com).`,
          `${label}の形式が無効です。有効なドメイン名（例: edge.yourdomain.com）を入力してください。`,
          `${label} 형식이 유효하지 않습니다. 올바른 독립 도메인(예: edge.yourdomain.com)을 입력해 주세요.`
        );
      },
    },
    {
      matchZh: /^主站白名单域名「([^」]+)」与已绑定分站独立域名相同或互为父子域名，不可重叠$/,
      render: (m, loc) =>
        pick(
          loc,
          `主站白名单域名「${m[1]}」与已绑定分站独立域名相同或互为父子域名，不可重叠`,
          `主站白名單網域「${m[1]}」與已綁定分站獨立網域相同或互為父子網域，不可重疊`,
          `Main-site allowlisted domain "${m[1]}" conflicts or overlaps with an existing bound sub-store custom domain.`,
          `メインサイト許可ドメイン「${m[1]}」はバインド済みサブストア独自ドメインと重複または親子関係にあるため使用できません。`,
          `메인 스토어 허용 도메인 "${m[1]}"이(가) 이미 연결된 서브 스토어 독립 도메인과 중복되거나 상위/하위 관계이므로 사용할 수 없습니다.`
        ),
    },
    {
      matchZh: /^主站白名单域名「([^」]+)」格式无效，请填写合法域名$/,
      render: (m, loc) =>
        pick(
          loc,
          `主站白名单域名「${m[1]}」格式无效，请填写合法域名`,
          `主站白名單網域「${m[1]}」格式無效，請填寫合法網域`,
          `Invalid main-site allowlisted domain "${m[1]}". Please enter a valid domain name.`,
          `メインサイト許可ドメイン「${m[1]}」の形式が無効です。有効なドメイン名を入力してください。`,
          `메인 스토어 허용 도메인 "${m[1]}" 형식이 유효하지 않습니다. 올바른 도메인을 입력해 주세요.`
        ),
    },
    {
      matchZh: /^支付插件\s+(\S+)\s+不存在$/,
      render: (m, loc) =>
        pick(
          loc,
          `支付插件 ${m[1]} 不存在`,
          `支付外掛 ${m[1]} 不存在`,
          `Payment plugin "${m[1]}" not found.`,
          `決済プラグイン「${m[1]}」が見つかりません。`,
          `결제 플러그인 "${m[1]}"을(를) 찾을 수 없습니다.`
        ),
    },
    {
      matchZh: /^(Anthropic|Gemini|AI)\s*接口返回异常重定向，已安全拦截$/,
      render: (m, loc) =>
        pick(
          loc,
          `${m[1]} 接口返回异常重定向，已安全拦截`,
          `${m[1]} 介面回傳異常重新導向，已安全攔截`,
          `${m[1]} endpoint returned an unexpected redirect and was blocked for security.`,
          `${m[1]} エンドポイントが異常なリダイレクトを返したため、安全のため遮断しました。`,
          `${m[1]} 엔드포인트에서 비정상 리디렉션이 반환되어 보안상 차단되었습니다.`
        ),
    },
    {
      matchZh: /^(Anthropic|Gemini|AI)\s*接口(?:返回)?异常\s*\(HTTP\s*(\d+)\)$/,
      render: (m, loc) =>
        pick(
          loc,
          `${m[1]} 接口异常 (HTTP ${m[2]})`,
          `${m[1]} 介面異常 (HTTP ${m[2]})`,
          `${m[1]} endpoint error (HTTP ${m[2]}).`,
          `${m[1]} エンドポイントエラー (HTTP ${m[2]})。`,
          `${m[1]} 엔드포인트 오류 (HTTP ${m[2]}).`
        ),
    },
    {
      matchZh: /^(Anthropic|Gemini|AI)\s*(?:接口)?返回内容为空$/,
      render: (m, loc) =>
        pick(
          loc,
          `${m[1]} 返回内容为空`,
          `${m[1]} 回傳內容為空`,
          `${m[1]} returned an empty response.`,
          `${m[1]} の応答内容が空です。`,
          `${m[1]} 응답 내용이 비어 있습니다.`
        ),
    },
    {
      matchZh: /^请填写必填信息：(.+)$/,
      render: (m, loc) =>
        pick(
          loc,
          `请填写必填信息：${m[1]}`,
          `請填寫必填資訊：${m[1]}`,
          `Please fill in required field: ${m[1]}.`,
          `必須項目を入力してください：${m[1]}`,
          `필수 항목을 입력해 주세요: ${m[1]}`
        ),
    },
  ];

  return [...staticRules, ...dynamicRules];
}
