import type { SupportedLocale } from './enums';
import type { ErrorCode, ErrorI18nEntry } from './error-codes';
import type { ErrorPatternRule } from './error-patterns';

function pick(loc: SupportedLocale, zhCN: string, zhTW: string, en: string, ja: string, ko: string): string {
  return { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko }[loc];
}

function mapPaymentGatewayLabel(raw: string, loc: SupportedLocale): string {
  if (/易支付/.test(raw)) {
    return pick(
      loc,
      '易支付网关',
      '易支付閘道',
      'EPay gateway',
      'EPay 決済ゲートウェイ',
      'EPay 결제 게이트웨이'
    );
  }
  if (/Stripe/i.test(raw)) {
    return pick(
      loc,
      'Stripe 国际卡支付',
      'Stripe 國際卡支付',
      'Stripe card payment',
      'Stripe カード決済',
      'Stripe 카드 결제'
    );
  }
  if (/支付宝/.test(raw)) {
    return pick(
      loc,
      '支付宝当面付',
      '支付寶當面付',
      'Alipay Face-to-Face payment',
      'Alipay 決済',
      'Alipay 결제'
    );
  }
  const chain = raw.replace(/\s*链上支付$/, '').trim() || 'USDT';
  return pick(
    loc,
    `${chain} 链上支付`,
    `${chain} 鏈上支付`,
    `${chain} on-chain payment`,
    `${chain} オンチェーン決済`,
    `${chain} 온체인 결제`
  );
}

/**
 * 多租户 SaaS 域名配额、直收跨账本隔离、支付通道与 Zod 字段契约多语种错误规则表
 */
export function buildCommerceAndSaasErrorPatterns(
  _errorCodeI18n: Record<ErrorCode, ErrorI18nEntry>
): ErrorPatternRule[] {
  return [
    {
      matchZh: /^不能绑定平台主站、其子域名或系统保留域名/,
      render: (_m, loc) =>
        pick(
          loc,
          '不能绑定平台主站、其子域名或系统保留域名，请填写您自己的独立域名',
          '不能綁定平台主站、其子網域或系統保留網域，請填寫您自己的獨立網域',
          'Cannot bind the platform main domain, its subdomains, or reserved hostnames. Please enter your own custom domain.',
          'プラットフォームのメインドメイン、そのサブドメイン、または予約済みホスト名は紐付けできません。独自ドメインを入力してください。',
          '플랫폼 메인 도메인, 하위 도메인 또는 예약된 도메인은 연결할 수 없습니다. 본인 소유의 독립 도메인을 입력해 주세요.'
        ),
    },
    {
      matchZh: /^您当前等级最多可绑定\s*(\d+)\s*个独立域名/,
      render: (m, loc) =>
        pick(
          loc,
          `您当前等级最多可绑定 ${m[1]} 个独立域名，请先解绑旧域名或升级等级`,
          `您目前等級最多可綁定 ${m[1]} 個獨立網域，請先解綁舊網域或升級等級`,
          `Your current tier allows up to ${m[1]} custom domain(s). Unbind an existing domain or upgrade your tier.`,
          `現在のランクでは独自ドメインを最大 ${m[1]} 件まで紐付け可能です。既存ドメインを解除するかランクをアップグレードしてください。`,
          `현재 등급에서는 독립 도메인을 최대 ${m[1]}개까지 연결할 수 있습니다. 기존 도메인을 해제하거나 등급을 업그레이드해 주세요.`
        ),
    },
    {
      matchZh: /^已(吊销|过期)的域名不可设为分站主域名/,
      render: (m, loc) =>
        m[1] === '吊销'
          ? pick(
              loc,
              '已吊销的域名不可设为分站主域名',
              '已吊銷的網域不可設為分站主網域',
              'A revoked domain cannot be set as the primary storefront domain.',
              '失効済みのドメインはストアのメインドメインに設定できません。',
              '철회된 도메인은 스토어 기본 도메인으로 설정할 수 없습니다.'
            )
          : pick(
              loc,
              '已过期的域名不可设为分站主域名，请先联系平台续期',
              '已過期的網域不可設為分站主網域，請先聯絡平台續期',
              'An expired domain cannot be set as the primary storefront domain. Please renew authorization first.',
              '有効期限切れのドメインはメインドメインに設定できません。先に更新手続きを行ってください。',
              '만료된 도메인은 스토어 기본 도메인으로 설정할 수 없습니다. 먼저 플랫폼에 연장 승인을 요청해 주세요.'
            ),
    },
    {
      matchZh: /^免费二级域名前缀在开通时已永久锁定/,
      render: (_m, loc) =>
        pick(
          loc,
          '免费二级域名前缀在开通时已永久锁定，不可修改；如需更换网址请绑定独立域名',
          '免費二級網域前綴在開通時已永久鎖定，不可修改；如需更換網址請綁定獨立網域',
          'Your free subdomain slug is permanently locked upon activation. Bind a custom domain to use a new address.',
          '無料サブドメインのプレフィックスは開設時に固定されており変更できません。URLを変更する場合は独自ドメインを紐付けてください。',
          '무료 서브도메인 접두사는 개설 시 영구 고정되어 변경할 수 없습니다. 주소를 변경하려면 독립 도메인을 연결해 주세요.'
        ),
    },
    {
      matchZh: /^该(?:网址前缀|二级域名前缀)(?:刚刚被其他店铺抢先注册|已被占用)/,
      render: (_m, loc) =>
        pick(
          loc,
          '该二级域名前缀已被占用，请更换后重试',
          '該二級網域前綴已被佔用，請更換後重試',
          'This subdomain prefix is already taken. Please choose another one.',
          'このサブドメイン名は既に使用されています。別の名前をお試しください。',
          '해당 서브도메인 접두사는 이미 사용 중입니다. 다른 이름으로 다시 시도해 주세요.'
        ),
    },
    {
      matchZh:
        /^当前分站尚未获平台(?:同时)?授权(?:开通)?「自有收款渠道」|^上架分站私有商品前，请先在「自有收款渠道」配置/,
      render: (m, loc) =>
        m[0].startsWith('上架')
          ? pick(
              loc,
              '上架分站私有商品前，请先在「自有收款渠道」配置并启用至少一个自有收款账户',
              '上架分站私有商品前，請先在「自有收款管道」設定並啟用至少一個自有收款帳戶',
              'Configure and enable at least one direct-collect payment channel before listing private products.',
              'プライベート商品を出品する前に、「独自決済チャネル」で少なくとも1つの決済口座を有効にしてください。',
              '스토어 전용 상품을 등록하기 전에 「자체 결제 채널」에서 최소 1개의 수취 계정을 설정·활성화해 주세요.'
            )
          : pick(
              loc,
              '当前分站尚未获平台授权开通「自有收款渠道」与「私有商品」功能',
              '目前分站尚未獲平台授權開通「自有收款管道」與「私有商品」功能',
              'Direct-collect payment channels and private products are not authorized for this storefront.',
              'このストアでは「独自決済チャネル」および「プライベート商品」機能がまだ許可されていません。',
              '현재 스토어에는 「자체 결제 채널」 및 「전용 상품」 기능 권한이 부여되지 않았습니다.'
            ),
    },
    {
      matchZh: /^站内钱包充值与代理升级属于全站主账本负债|^支付结算模式与收款通道归属租户不一致/,
      render: (m, loc) =>
        m[0].startsWith('站内')
          ? pick(
              loc,
              '站内钱包充值与代理升级属于全站主账本负债，禁止路由至分站私有直收通道',
              '站內錢包儲值與代理升級屬於全站主帳本負債，禁止路由至分站私有直收通道',
              'Wallet top-ups and partner tier upgrades belong to the main platform ledger and cannot route through storefront direct-collect channels.',
              'ウォレット残高チャージおよびランクアップグレードはプラットフォーム主台帳の取引のため、ストア独自決済チャネルへはルーティングできません。',
              '지갑 충전 및 파트너 등급 업그레이드는 플랫폼 메인 원장 거래이므로 스토어 자체 수취 채널로 라우팅할 수 없습니다.'
            )
          : pick(
              loc,
              '支付结算模式与收款通道归属租户不一致，已拦截防跨账本资金错配',
              '支付結算模式與收款通道歸屬租戶不一致，已攔截防跨帳本資金錯配',
              'Payment settlement mode does not match the gateway owner tenant. Blocked to prevent cross-ledger mismatch.',
              '決済精算モードと決済チャネルの帰属テナントが一致しないため、台帳不整合防止のため遮断しました。',
              '결제 정산 모드와 결제 채널 귀속 테넌트가 일치하지 않아 원장 불일치 방지를 위해 차단되었습니다.'
            ),
    },
    {
      matchZh: /^该商品未开启卡密预选功能|^该商品暂未开启拼团合租活动|^请提供要加入的拼团口令\/团号/,
      render: (m, loc) =>
        m[0].includes('预选')
          ? pick(
              loc,
              '该商品未开启卡密预选功能',
              '該商品未開啟卡密預選功能',
              'Card pre-selection is not enabled for this product.',
              'この商品ではカード事前選択機能は有効になっていません。',
              '이 상품은 카드 사전 선택 기능이 활성화되어 있지 않습니다.'
            )
          : m[0].includes('暂未开启拼团')
            ? pick(
                loc,
                '该商品暂未开启拼团合租活动',
                '該商品暫未開啟拼團合租活動',
                'Group-buy is not currently active for this product.',
                'この商品では現在グループ購入キャンペーンを実施していません。',
                '이 상품은 현재 공동구매 이벤트가 진행 중이지 않습니다.'
              )
            : pick(
                loc,
                '请提供要加入的拼团口令/团号',
                '請提供要加入的拼團口令/團號',
                'Please provide the group-buy code to join.',
                '参加するグループ購入コードを入力してください。',
                '참여할 공동구매 코드를 입력해 주세요.'
              ),
    },
    {
      matchZh:
        /^(易支付网关|Stripe 国际卡支付|支付宝当面付|[A-Z0-9_-]+ 链上支付)尚未启用，请切换其他支付方式/,
      render: (m, loc) => {
        const gw = mapPaymentGatewayLabel(m[1], loc);
        return pick(
          loc,
          `${gw}尚未启用，请切换其他支付方式`,
          `${gw}尚未啟用，請切換其他支付方式`,
          `${gw} is not enabled. Please choose another payment method.`,
          `${gw}は現在有効になっていません。別の支払い方法を選択してください。`,
          `${gw}이(가) 활성화되어 있지 않습니다. 다른 결제 수단을 선택해 주세요.`
        );
      },
    },
    {
      matchZh: /^当前该金额收款通道拥堵，请稍后重试|^支付单不存在$/,
      render: (m, loc) =>
        m[0].includes('拥堵')
          ? pick(
              loc,
              '当前该金额收款通道拥堵，请稍后重试',
              '目前該金額收款通道擁堵，請稍後重試',
              'Payment channel for this exact amount is currently congested. Please retry shortly.',
              '現在この金額帯の決済チャネルが混雑しています。しばらくしてから再試行してください。',
              '현재 해당 금액대의 결제 채널이 혼잡합니다. 잠시 후 다시 시도해 주세요.'
            )
          : pick(
              loc,
              '支付单不存在',
              '支付單不存在',
              'Payment intent not found.',
              '決済注文が見つかりません。',
              '결제 요청 내역을 찾을 수 없습니다.'
            ),
    },
    {
      matchZh: /^IP_NOT_IN_WHITELIST:\s*请求 IP \(([^)]+)\) 不在对接白名单中/,
      render: (m, loc) =>
        pick(
          loc,
          `IP_NOT_IN_WHITELIST: 请求 IP (${m[1]}) 不在对接白名单中`,
          `IP_NOT_IN_WHITELIST: 請求 IP (${m[1]}) 不在對接白名單中`,
          `IP_NOT_IN_WHITELIST: Request IP (${m[1]}) is not in the reseller IP allowlist.`,
          `IP_NOT_IN_WHITELIST: リクエスト IP (${m[1]}) は API 許可リストに含まれていません。`,
          `IP_NOT_IN_WHITELIST: 요청 IP (${m[1]})가 연동 허용 목록에 없습니다.`
        ),
    },
    {
      matchZh: /^单次余额充值金额不能(超过|低于)\s*¥([\d,.]+)/,
      render: (m, loc) =>
        m[1] === '超过'
          ? pick(
              loc,
              `单次余额充值金额不能超过 ¥${m[2]}`,
              `單次餘額儲值金額不能超過 ¥${m[2]}`,
              `Single wallet top-up amount cannot exceed ¥${m[2]}.`,
              `1回あたりの残高チャージ上限は ¥${m[2]} です。`,
              `1회 잔액 충전 금액은 ¥${m[2]}을(를) 초과할 수 없습니다.`
            )
          : pick(
              loc,
              `单次余额充值金额不能低于 ¥${m[2]}`,
              `單次餘額儲值金額不能低於 ¥${m[2]}`,
              `Single wallet top-up amount must be at least ¥${m[2]}.`,
              `1回あたりの残高チャージ金額は ¥${m[2]} 以上にしてください。`,
              `1회 잔액 충전 금액은 최소 ¥${m[2]} 이상이어야 합니다.`
            ),
    },
    {
      matchZh: /^请求体必须为合法的 JSON 格式$|^无效的 JSON 请求体$/,
      render: (_m, loc) =>
        pick(
          loc,
          '请求体必须为合法的 JSON 格式',
          '請求內容必須為合法的 JSON 格式',
          'Request body must be valid JSON.',
          'リクエストボディは有効な JSON 形式である必要があります。',
          '요청 본문은 올바른 JSON 형식이어야 합니다.'
        ),
    },
    {
      matchZh: /^请输入有效(?:的)?(?:管理员|电子|测试收件)?邮箱(?:地址)?$/,
      render: (_m, loc) =>
        pick(
          loc,
          '请输入有效的邮箱地址',
          '請輸入有效的電子信箱地址',
          'Please enter a valid email address.',
          '有効なメールアドレスを入力してください。',
          '유효한 이메일 주소를 입력해 주세요.'
        ),
    },
    {
      matchZh: /^(?:新|管理员)?密码至少(?:需要)?\s*(\d+)\s*位(?:字符)?$/,
      render: (m, loc) =>
        pick(
          loc,
          `密码至少需要 ${m[1]} 位字符`,
          `密碼至少需要 ${m[1]} 位字元`,
          `Password must be at least ${m[1]} characters.`,
          `パスワードは ${m[1]} 文字以上で入力してください。`,
          `비밀번호는 최소 ${m[1]}자 이상이어야 합니다.`
        ),
    },
    {
      matchZh: /^请输入(?:当前)?\s*6\s*位(?:数字)?(?:动态)?验证码(?:以关闭 2FA)?$/,
      render: (_m, loc) =>
        pick(
          loc,
          '请输入 6 位数字验证码',
          '請輸入 6 位數字驗證碼',
          'Please enter the 6-digit verification code.',
          '6桁の認証コードを入力してください。',
          '6자리 숫자 인증 코드를 입력해 주세요.'
        ),
    },
    {
      matchZh:
        /^请输入当前密码$|^请输入充值卡密\s*\(CDK\)$|^请输入优惠券码$|^请输入工单主题$|^请描述具体问题$|^回复内容不能为空$/,
      render: (m, loc) => {
        if (m[0].includes('当前密码'))
          return pick(
            loc,
            '请输入当前密码',
            '請輸入目前密碼',
            'Please enter your current password.',
            '現在のパスワードを入力してください。',
            '현재 비밀번호를 입력해 주세요.'
          );
        if (m[0].includes('CDK'))
          return pick(
            loc,
            '请输入充值卡密 (CDK)',
            '請輸入儲值卡密 (CDK)',
            'Please enter a top-up gift code (CDK).',
            'チャージコード（CDK）を入力してください。',
            '충전 코드(CDK)를 입력해 주세요.'
          );
        if (m[0].includes('优惠券'))
          return pick(
            loc,
            '请输入优惠券码',
            '請輸入優惠券碼',
            'Please enter a coupon code.',
            'クーポンコードを入力してください。',
            '쿠폰 코드를 입력해 주세요.'
          );
        if (m[0].includes('工单主题'))
          return pick(
            loc,
            '请输入工单主题',
            '請輸入工單主題',
            'Please enter a ticket subject.',
            'チケットの件名を入力してください。',
            '문의 제목을 입력해 주세요.'
          );
        if (m[0].includes('具体问题'))
          return pick(
            loc,
            '请描述具体问题',
            '請描述具體問題',
            'Please describe your issue.',
            '具体的な問題内容を入力してください。',
            '구체적인 문의 내용을 입력해 주세요.'
          );
        return pick(
          loc,
          '回复内容不能为空',
          '回覆內容不能為空',
          'Reply message cannot be empty.',
          '返信内容を入力してください。',
          '답변 내용은 비워둘 수 없습니다.'
        );
      },
    },
    {
      matchZh: /^显示昵称长度需在\s*(\d+)[~–-](\d+)\s*个字符之间$/,
      render: (m, loc) =>
        pick(
          loc,
          `显示昵称长度需在 ${m[1]}–${m[2]} 个字符之间`,
          `顯示暱稱長度需在 ${m[1]}–${m[2]} 個字元之間`,
          `Display name must be between ${m[1]} and ${m[2]} characters.`,
          `表示名は ${m[1]}〜${m[2]} 文字で入力してください。`,
          `표시 닉네임은 ${m[1]}~${m[2]}자 사이여야 합니다.`
        ),
    },
    {
      matchZh: /^该域名状态已变更（已吊销、过期或未激活），无法设为分站主域名$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该域名状态已变更（已吊销、过期或未激活），无法设为分站主域名',
          '該網域狀態已變更（已吊銷、過期或未啟用），無法設為分站主網域',
          'Domain status has changed (revoked, expired, or inactive) and cannot be set as the primary storefront domain.',
          'ドメインの状態が変更されたため（失効・期限切れ・未有効化）、ストアフロントの主ドメインに設定できません。',
          '도메인 상태가 변경되어(폐지·만료·비활성) 스토어프런트 기본 도메인으로 설정할 수 없습니다.'
        ),
    },
    {
      matchZh:
        /^该域名状态已变更（已吊销、过期或已解绑），本次(校验结果未写入|同步结果未写入|批准授权未生效)$/,
      render: (m, loc) => {
        const kind = m[1];
        if (kind === '校验结果未写入') {
          return pick(
            loc,
            '该域名状态已变更（已吊销、过期或已解绑），本次校验结果未写入',
            '該網域狀態已變更（已吊銷、過期或已解綁），本次校驗結果未寫入',
            'Domain status has changed (revoked, expired, or unbound); verification result was not saved.',
            'ドメインの状態が変更されたため（失効・期限切れ・解除済み）、今回の検証結果は保存されませんでした。',
            '도메인 상태가 변경되어(폐지·만료·연결 해제) 이번 검증 결과가 저장되지 않았습니다.'
          );
        }
        if (kind === '同步结果未写入') {
          return pick(
            loc,
            '该域名状态已变更（已吊销、过期或已解绑），本次同步结果未写入',
            '該網域狀態已變更（已吊銷、過期或已解綁），本次同步結果未寫入',
            'Domain status has changed (revoked, expired, or unbound); sync result was not saved.',
            'ドメインの状態が変更されたため（失効・期限切れ・解除済み）、今回の同期結果は保存されませんでした。',
            '도메인 상태가 변경되어(폐지·만료·연결 해제) 이번 동기화 결과가 저장되지 않았습니다.'
          );
        }
        return pick(
          loc,
          '该域名状态已变更（已吊销、过期或已解绑），本次批准授权未生效',
          '該網域狀態已變更（已吊銷、過期或已解綁），本次核准授權未生效',
          'Domain status has changed (revoked, expired, or unbound); authorization approval did not take effect.',
          'ドメインの状態が変更されたため（失効・期限切れ・解除済み）、今回の承認は反映されませんでした。',
          '도메인 상태가 변경되어(폐지·만료·연결 해제) 이번 권한 승인이 적용되지 않았습니다.'
        );
      },
    },
    {
      matchZh: /^该域名绑定记录已被删除，无法执行吊销$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该域名绑定记录已被删除，无法执行吊销',
          '該網域綁定紀錄已被刪除，無法執行吊銷',
          'This domain binding record has already been deleted and cannot be revoked.',
          'このドメイン連携レコードはすでに削除されているため、失効処理を実行できません。',
          '이 도메인 연결 기록은 이미 삭제되어 폐지할 수 없습니다.'
        ),
    },
    {
      matchZh: /^近 1 小时出卡上限不能小于近 5 分钟出卡上限$/,
      render: (_m, loc) =>
        pick(
          loc,
          '近 1 小时出卡上限不能小于近 5 分钟出卡上限',
          '近 1 小時出卡上限不能小於近 5 分鐘出卡上限',
          'The 1-hour issuance cap cannot be lower than the 5-minute issuance cap.',
          '直近1時間の発行上限は直近5分間の発行上限より小さく設定できません。',
          '최근 1시간 발급 상한은 최근 5분 발급 상한보다 작을 수 없습니다.'
        ),
    },
    {
      matchZh: /^不能将当前管理员自身的访问 IP 或所在网段列入黑名单，防止后台自锁死$/,
      render: (_m, loc) =>
        pick(
          loc,
          '不能将当前管理员自身的访问 IP 或所在网段列入黑名单，防止后台自锁死',
          '不能將目前管理員自身的存取 IP 或所在網段列入黑名單，防止後台自鎖死',
          'You cannot blocklist your own current admin IP or CIDR range to avoid locking yourself out.',
          '管理画面のロックアウトを防ぐため、現在の管理者自身のアクセス IP または CIDR はブロックリストに追加できません。',
          '관리자 잠금을 방지하기 위해 현재 관리자의 접속 IP 또는 해당 대역은 차단 목록에 추가할 수 없습니다.'
        ),
    },
  ];
}
