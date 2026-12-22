import type { SupportedLocale } from './enums';
import type { ErrorPatternRule } from './error-patterns';

function pick(loc: SupportedLocale, zhCN: string, zhTW: string, en: string, ja: string, ko: string): string {
  return { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko }[loc];
}

const STATIC_AGENT_RULES: ReadonlyArray<readonly [RegExp, string, string, string, string, string]> = [
  [
    /^API Key 商品暂不支持开通，请选择可实际交付的商品类型$/,
    'API Key 商品暂不支持开通，请选择可实际交付的商品类型',
    'API Key 商品暫不支援開通，請選擇可實際交付的商品類型',
    'API Key products are not supported yet. Please choose a deliverable product type.',
    'API Key 商品は現在サポートされていません。実際に納品可能な商品タイプを選択してください。',
    'API Key 상품은 아직 지원되지 않습니다. 실제 납품 가능한 상품 유형을 선택해 주세요.',
  ],
  [
    /^请至少输入一条有效卡密$/,
    '请至少输入一条有效卡密',
    '請至少輸入一條有效卡密',
    'Please enter at least one valid card credential.',
    '有効なカード認証情報を少なくとも1件入力してください。',
    '유효한 카드 인증 정보를 최소 1개 이상 입력해 주세요.',
  ],
  [
    /^未找到该待售自有卡密$/,
    '未找到该待售自有卡密',
    '未找到該待售自有卡密',
    'Available private card credential not found.',
    '販売可能な独自カード認証情報が見つかりません。',
    '판매 대기 중인 자체 카드 인증 정보를 찾을 수 없습니다.',
  ],
  [
    /^请填写分站品牌名称$/,
    '请填写分站品牌名称',
    '請填寫分站品牌名稱',
    'Please enter a storefront brand name.',
    'サブストアのブランド名を入力してください。',
    '서브 스토어 브랜드 이름을 입력해 주세요.',
  ],
  [
    /^请填写下级等级名称$/,
    '请填写下级等级名称',
    '請填寫下級等級名稱',
    'Please enter a downline tier name.',
    '下位ティア名を入力してください。',
    '하위 등급 이름을 입력해 주세요.',
  ],
  [
    /^开户\/升级费用需在 ¥10 – ¥100,000 之间$/,
    '开户/升级费用需在 ¥10 – ¥100,000 之间',
    '開戶/升級費用需在 ¥10 – ¥100,000 之間',
    'Activation or upgrade fee must be between ¥10 and ¥100,000.',
    '開設・アップグレード料金は ¥10 〜 ¥100,000 の範囲で指定してください。',
    '개설/업그레이드 비용은 ¥10 ~ ¥100,000 사이여야 합니다.',
  ],
  [
    /^(?:下级)?拿货折扣(?:必须|需)在 0\.10 – 1\.00 之间$/,
    '拿货折扣需在 0.10 – 1.00 之间',
    '拿貨折扣需在 0.10 – 1.00 之間',
    'Wholesale discount rate must be between 0.10 and 1.00.',
    '仕入割引率は 0.10 〜 1.00 の範囲で指定してください。',
    '도매 할인율은 0.10 ~ 1.00 사이여야 합니다.',
  ],
  [
    /^该下级等级编码已存在，请更换标识后重试$/,
    '该下级等级编码已存在，请更换标识后重试',
    '該下級等級編碼已存在，請更換標識後重試',
    'This downline tier code already exists. Please use a different code.',
    'この下位ティアコードはすでに存在します。別のコードを指定してください。',
    '해당 하위 등급 코드가 이미 존재합니다. 다른 식별자로 다시 시도해 주세요.',
  ],
  [
    /^该等级不存在或无权编辑$/,
    '该等级不存在或无权编辑',
    '該等級不存在或無權編輯',
    'Tier not found or you do not have permission to edit it.',
    '該当ティアが存在しないか、編集権限がありません。',
    '해당 등급이 존재하지 않거나 편집 권한이 없습니다.',
  ],
  [
    /^仅可管理您的直属下级分站$/,
    '仅可管理您的直属下级分站',
    '僅可管理您的直屬下級分站',
    'You can only manage your direct downline storefronts.',
    '直属の下位サブストアのみ管理できます。',
    '직속 하위 스토어만 관리할 수 있습니다.',
  ],
  [
    /^只能将直属下级调整为您自己创建的代理等级$/,
    '只能将直属下级调整为您自己创建的代理等级',
    '只能將直屬下級調整為您自己建立的代理等級',
    'Direct downlines can only be assigned to partner tiers created by you.',
    '直属の下位代理店には、ご自身が作成した代理店ティアのみ設定できます。',
    '직속 하위 파트너는 본인이 생성한 파트너 등급으로만 변경할 수 있습니다.',
  ],
  [
    /^总管理员请在「运营总控后台」管理平台。?$/,
    '总管理员请在「运营总控后台」管理平台。',
    '總管理員請在「營運總控後台」管理平台。',
    'Super administrators should manage the platform from the Admin Console.',
    '総合管理者は「運営管理コンソール」からプラットフォームを管理してください。',
    '총관리자는 「운영 총괄 콘솔」에서 플랫폼을 관리해 주세요.',
  ],
  [
    /^请通过您的分站独立域名进入「运营管理」工作台进行操作$/,
    '请通过您的分站独立域名进入「运营管理」工作台进行操作',
    '請透過您的分站獨立網域進入「營運管理」工作台進行操作',
    'Please access the Partner Workbench via your own storefront domain.',
    'ご自身のサブストアドメインから「運営管理」ワークベンチにアクセスしてください。',
    '본인의 서브 스토어 전용 도메인을 통해 「운영 관리」 워크벤치에 접속해 주세요.',
  ],
  [
    /^订单尚无可补发的交付凭证$/,
    '订单尚无可补发的交付凭证',
    '訂單尚無可補發的交付憑證',
    'This order has no delivery credentials available to resend yet.',
    'この注文には再送可能な納品認証情報がまだありません。',
    '이 주문에는 아직 재발송할 수 있는 납품 인증 정보가 없습니다.',
  ],
  [
    /^该订单存在进行中或已完成的退款记录，禁止补发交付邮件$/,
    '该订单存在进行中或已完成的退款记录，禁止补发交付邮件',
    '該訂單存在進行中或已完成的退款記錄，禁止補發交付郵件',
    'Delivery email cannot be resent because a refund is in progress or completed for this order.',
    '進行中または完了済みの返金記録があるため、納品メールを再送できません。',
    '진행 중이거나 완료된 환불 기록이 있어 납품 이메일을 재발송할 수 없습니다.',
  ],
  [
    /^该历史订单没有公开查单号，请通过原订单账号查询$/,
    '该历史订单没有公开查单号，请通过原订单账号查询',
    '該歷史訂單沒有公開查單號，請透過原訂單帳號查詢',
    'This historical order has no public lookup number. Please check via the original account.',
    'この過去の注文には公開照会番号がありません。元の注文アカウントからご確認ください。',
    '이 이전 주문에는 공개 조회 번호가 없습니다. 원래 주문 계정으로 조회해 주세요.',
  ],
  [
    /^自定义售价必须为大于 0 的有效数字$/,
    '自定义售价必须为大于 0 的有效数字',
    '自訂售價必須為大於 0 的有效數字',
    'Custom retail price must be a valid number greater than 0.',
    'カスタム販売価格は 0 より大きい有効な数値である必要があります。',
    '사용자 지정 판매가는 0보다 큰 유효한 숫자여야 합니다.',
  ],
  [
    /^无效的商品规格 ID$/,
    '无效的商品规格 ID',
    '無效的商品規格 ID',
    'Invalid product specification ID.',
    '無効な商品仕様 ID です。',
    '유효하지 않은 상품 옵션 ID입니다.',
  ],
  [
    /^缺少批量操作目标$/,
    '缺少批量操作目标',
    '缺少批次操作目標',
    'Batch operation target is missing.',
    '一括操作の対象が指定されていません。',
    '일괄 작업 대상이 누락되었습니다.',
  ],
  [
    /^批量加价数值超出合理范围$/,
    '批量加价数值超出合理范围',
    '批次加價數值超出合理範圍',
    'Batch markup value is out of the allowed range.',
    '一括マークアップ値が許容範囲を超えています。',
    '일괄 마크업 수치가 허용 범위를 벗어났습니다.',
  ],
  [
    /^优惠券码需为 3–32 位字母、数字、下划线或短横线$/,
    '优惠券码需为 3–32 位字母、数字、下划线或短横线',
    '優惠券碼需為 3–32 位字母、數字、底線或連字號',
    'Coupon code must be 3–32 characters of letters, digits, underscores, or hyphens.',
    'クーポンコードは3〜32文字の英数字・アンダースコア・ハイフンで入力してください。',
    '쿠폰 코드는 3~32자의 영문, 숫자, 밑줄(_) 또는 하이픈(-)이어야 합니다.',
  ],
  [
    /^优惠面额(?:\/|或)折扣(?:值)?必须大于 0$/,
    '优惠面额或折扣必须大于 0',
    '優惠面額或折扣必須大於 0',
    'Coupon discount amount or percentage must be greater than 0.',
    'クーポンの割引額または割引率は 0 より大きい値を指定してください。',
    '쿠폰 할인 금액 또는 할인율은 0보다 커야 합니다.',
  ],
  [
    /^百分比优惠券折扣比例限 1–90%$/,
    '百分比优惠券折扣比例限 1–90%',
    '百分比優惠券折扣比例限 1–90%',
    'Percentage coupon discount must be between 1% and 90%.',
    '割引率クーポンの割引率は 1〜90% の範囲で指定してください。',
    '퍼센트 쿠폰 할인율은 1~90% 사이여야 합니다.',
  ],
  [
    /^最低订单金额或可用次数必须为有效非负数字$/,
    '最低订单金额或可用次数必须为有效非负数字',
    '最低訂單金額或可用次數必須為有效非負數字',
    'Minimum order amount and max uses must be valid non-negative numbers.',
    '最低注文金額および利用上限回数は0以上の有効な数値である必要があります。',
    '최소 주문 금액과 최대 사용 횟수는 0 이상의 유효한 숫자여야 합니다.',
  ],
  [
    /^优惠券过期时间格式无效$/,
    '优惠券过期时间格式无效',
    '優惠券過期時間格式無效',
    'Invalid coupon expiration date format.',
    'クーポンの有効期限の形式が無効です。',
    '쿠폰 만료 시간 형식이 올바르지 않습니다.',
  ],
  [
    /^未找到该分站优惠券$/,
    '未找到该分站优惠券',
    '未找到該分站優惠券',
    'Storefront coupon not found.',
    'サブストアのクーポンが見つかりません。',
    '서브 스토어 쿠폰을 찾을 수 없습니다.',
  ],
  [
    /^帮助文章标题与正文不能为空$/,
    '帮助文章标题与正文不能为空',
    '說明文章標題與內文不能為空',
    'Help article title and content cannot be empty.',
    'ヘルプ記事のタイトルと本文は空にできません。',
    '도움말 문서의 제목과 본문을 비워둘 수 없습니다.',
  ],
  [
    /^未找到该分站帮助文章$/,
    '未找到该分站帮助文章',
    '未找到該分站說明文章',
    'Storefront help article not found.',
    'サブストアのヘルプ記事が見つかりません。',
    '서브 스토어 도움말 문서를 찾을 수 없습니다.',
  ],
  [
    /^代理升级付款账号不存在$/,
    '代理升级付款账号不存在',
    '代理升級付款帳號不存在',
    'Payer account for partner tier upgrade was not found.',
    '代理店ティアのアップグレード支払アカウントが見つかりません。',
    '파트너 등급 업그레이드 결제 계정을 찾을 수 없습니다.',
  ],
  [
    /^仅允许在主站或所属分站域名下签发分站免登票据$/,
    '仅允许在主站或所属分站域名下签发分站免登票据',
    '僅允許在主站或所屬分站網域下簽發分站免登票據',
    'Storefront SSO tickets can only be issued from the main site or the owning store domain.',
    '分站 SSO チケットはメインサイトまたは該当分站ドメインからのみ発行できます。',
    '스토어 SSO 티켓은 메인 사이트 또는 해당 스토어 도메인에서만 발급할 수 있습니다.',
  ],
  [
    /^微信用户身份回执与授权令牌不一致，已安全拦截$/,
    '微信用户身份回执与授权令牌不一致，已安全拦截',
    '微信使用者身分回執與授權權杖不一致，已安全攔截',
    'WeChat user identity mismatch against the authorization token; login was blocked.',
    'WeChat ユーザー識別情報が認可トークンと一致しないため遮断しました。',
    'WeChat 사용자 식별 정보가 인증 토큰과 일치하지 않아 차단되었습니다.',
  ],
  [
    /^微信 UnionID 回执与授权令牌不一致，已安全拦截$/,
    '微信 UnionID 回执与授权令牌不一致，已安全拦截',
    '微信 UnionID 回執與授權權杖不一致，已安全攔截',
    'WeChat UnionID mismatch against the authorization token; login was blocked.',
    'WeChat UnionID が認可トークンと一致しないため遮断しました。',
    'WeChat UnionID가 인증 토큰과 일치하지 않아 차단되었습니다.',
  ],
  [
    /^该域名所属分站已暂停或不存在，无法批准激活域名授权$/,
    '该域名所属分站已暂停或不存在，无法批准激活域名授权',
    '該網域所屬分站已暫停或不存在，無法核准啟用網域授權',
    'Cannot approve domain authorization because the owning store is suspended or missing.',
    '対象ストアが停止中または存在しないため、ドメイン承認を有効化できません。',
    '소속 스토어가 일시 중지되었거나 존재하지 않아 도메인 승인을 활성화할 수 없습니다.',
  ],
];

export function buildAgentMultilingualErrorPatterns(): ErrorPatternRule[] {
  const staticRules: ErrorPatternRule[] = STATIC_AGENT_RULES.map(([matchZh, zhCN, zhTW, en, ja, ko]) => ({
    matchZh,
    render: (_m, loc) => pick(loc, zhCN, zhTW, en, ja, ko),
  }));

  const dynamicRules: ErrorPatternRule[] = [
    {
      matchZh: /^本店已存在标识为「([^」]+)」的商品$/,
      render: (m, loc) =>
        pick(
          loc,
          `本店已存在标识为「${m[1]}」的商品`,
          `本店已存在標識為「${m[1]}」的商品`,
          `A product with slug "${m[1]}" already exists in this store.`,
          `このストアには識別子「${m[1]}」の商品がすでに存在します。`,
          `이 스토어에 식별자 "${m[1]}" 상품이 이미 존재합니다.`
        ),
    },
    {
      matchZh: /^IP 格式无效：(.+?)（请填写合法的 IPv4 或 IPv6 地址，每行一个）$/,
      render: (m, loc) =>
        pick(
          loc,
          `IP 格式无效：${m[1]}（请填写合法的 IPv4 或 IPv6 地址，每行一个）`,
          `IP 格式無效：${m[1]}（請填寫合法的 IPv4 或 IPv6 位址，每行一個）`,
          `Invalid IP address "${m[1]}" (enter one valid IPv4 or IPv6 address per line).`,
          `無効な IP 形式です：${m[1]}（有効な IPv4 または IPv6 アドレスを1行に1つ入力してください）`,
          `잘못된 IP 형식입니다: ${m[1]} (유효한 IPv4 또는 IPv6 주소를 줄당 하나씩 입력해 주세요)`
        ),
    },
    {
      matchZh: /^当前有 (\d+) 位直属下级正在使用此等级，请先为其调整等级后再删除。?$/,
      render: (m, loc) =>
        pick(
          loc,
          `当前有 ${m[1]} 位直属下级正在使用此等级，请先为其调整等级后再删除。`,
          `目前有 ${m[1]} 位直屬下級正在使用此等級，請先為其調整等級後再刪除。`,
          m[1] +
            ' direct downline partner(s) are currently assigned to this tier. Reassign them before deleting.',
          '現在 ' +
            m[1] +
            ' 名の直属下位代理店がこのティアを使用しています。削除前にティアを変更してください。',
          `현재 ${m[1]}명의 직속 하위 파트너가 이 등급을 사용 중입니다. 등급을 변경한 후 삭제해 주세요.`
        ),
    },
    {
      matchZh: /^测试发信失败：(.+)$/,
      render: (m, loc) => {
        const detail =
          m[1] === '未知错误'
            ? pick(loc, '未知错误', '未知錯誤', 'Unknown error', '不明なエラー', '알 수 없는 오류')
            : m[1];
        return pick(
          loc,
          `测试发信失败：${detail}`,
          `測試寄信失敗：${detail}`,
          `Test email delivery failed: ${detail}`,
          `テストメール送信に失敗しました：${detail}`,
          `테스트 이메일 발송 실패: ${detail}`
        );
      },
    },
    {
      matchZh: /^本店已存在优惠券码「([^」]+)」$/,
      render: (m, loc) =>
        pick(
          loc,
          `本店已存在优惠券码「${m[1]}」`,
          `本店已存在優惠券碼「${m[1]}」`,
          `Coupon code "${m[1]}" already exists in this store.`,
          `このストアにはクーポンコード「${m[1]}」がすでに存在します。`,
          `이 스토어에 쿠폰 코드 "${m[1]}"이(가) 이미 존재합니다.`
        ),
    },
  ];

  return [...staticRules, ...dynamicRules];
}
