import type { ErrorCode, ErrorI18nEntry } from './error-codes';
import type { ErrorPatternRule } from './error-patterns';

/**
 * 扩展动态业务错误码多语种匹配规则（认证 2FA、密钥箱、结账风控、拼团秒杀选号、工单售后、分站域名与退款防线）
 */
export function buildExtendedMultilingualErrorPatterns(
  errorCodeI18n: Record<ErrorCode, ErrorI18nEntry>
): ErrorPatternRule[] {
  return [
    {
      matchZh: /两步验证(?:连续)?错误(?:次数过多|已达上限).*?(\d+)\s*秒/,
      render: (m, loc) =>
        ({
          'zh-CN': `两步验证错误次数过多，账号保护锁定中，请 ${m[1]} 秒后再试`,
          'zh-TW': `兩步驟驗證錯誤次數過多，帳號保護鎖定中，請 ${m[1]} 秒後再試`,
          en: `Too many failed 2FA attempts. Account temporarily locked; please retry in ${m[1]} seconds.`,
          ja: `二段階認証の失敗回数が上限に達したためロック中です。${m[1]}秒後に再試行してください。`,
          ko: `2단계 인증 실패 횟수 초과로 계정이 임시 잠금되었습니다. ${m[1]}초 후 다시 시도해 주세요.`,
        })[loc],
    },
    {
      matchZh: /(?:不可重放开启两步验证|该两步动态验证码已使用).*?30\s*秒/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该两步动态验证码已在本周期使用，请等待下一个 30 秒周期生成新验证码后再试',
          'zh-TW': '該兩步驟動態驗證碼已在本週期使用，請等待下一個 30 秒週期產生新驗證碼後再試',
          en: 'This 2FA code has already been used in the current window. Wait for the next 30-second code.',
          ja: 'この二段階認証コードは現在の周期で使用済みです。次の30秒周期の新しいコードでお試しください。',
          ko: '이 2단계 인증 코드는 현재 주기에 이미 사용되었습니다. 다음 30초 주기의 새 코드로 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /^已开启两步验证/,
      render: (_m, loc) =>
        ({
          'zh-CN': '已开启两步验证，请先验证并关闭当前 2FA 后再重新绑定',
          'zh-TW': '已開啟兩步驟驗證，請先驗證並關閉目前 2FA 後再重新綁定',
          en: 'Two-factor authentication is already enabled. Disable the current 2FA before re-binding.',
          ja: '二段階認証はすでに有効です。再設定する前に現在の2FAを解除してください。',
          ko: '2단계 인증이 이미 활성화되어 있습니다. 재설정하려면 먼저 현재 2FA를 해제해 주세요.',
        })[loc],
    },
    {
      matchZh: /TOTP\s*密钥格式非法|请输入有效的\s*Base32\s*2FA\s*密钥/,
      render: (_m, loc) =>
        ({
          'zh-CN': '请输入有效的 Base32 2FA 密钥（至少 8 位）',
          'zh-TW': '請輸入有效的 Base32 2FA 金鑰（至少 8 位）',
          en: 'Please provide a valid Base32 2FA secret key (at least 8 characters).',
          ja: '有効な Base32 形式の 2FA シークレットキー（8文字以上）を入力してください。',
          ko: '유효한 Base32 2FA 시크릿 키(최소 8자)를 입력해 주세요.',
        })[loc],
    },
    {
      matchZh: /云端\s*2FA\s*密钥箱(?:最多保存|上限为)\s*(\d+)\s*条/,
      render: (m, loc) =>
        ({
          'zh-CN': `云端 2FA 密钥箱最多保存 ${m[1]} 条记录，请先清理无用条目`,
          'zh-TW': `雲端 2FA 金鑰箱最多儲存 ${m[1]} 筆記錄，請先清理無用項目`,
          en: `Cloud 2FA vault can store at most ${m[1]} entries. Please remove unused items first.`,
          ja: `クラウド 2FA 保管庫の上限は ${m[1]} 件です。不要な項目を整理してから追加してください。`,
          ko: `클라우드 2FA 보관함은 최대 ${m[1]}개까지 저장할 수 있습니다. 불필요한 항목을 먼저 정리해 주세요.`,
        })[loc],
    },
    {
      matchZh: /该\s*2FA\s*密钥已存在于云端密钥箱中/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该 2FA 密钥已存在于云端密钥箱中，请勿重复添加',
          'zh-TW': '該 2FA 金鑰已存在於雲端金鑰箱中，請勿重複新增',
          en: 'This 2FA secret already exists in your cloud vault.',
          ja: 'この 2FA シークレットはすでにクラウド保管庫に登録されています。',
          ko: '이 2FA 시크릿 키는 이미 클라우드 보관함에 등록되어 있습니다.',
        })[loc],
    },
    {
      matchZh: /验证码错误次数过多已失效/,
      render: (_m, loc) =>
        ({
          'zh-CN': '验证码错误次数过多已失效，请重新获取新的验证码',
          'zh-TW': '驗證碼錯誤次數過多已失效，請重新取得新的驗證碼',
          en: 'Too many invalid verification attempts. The code has been invalidated; please request a new one.',
          ja: '認証コードの誤入力が上限を超えたため無効になりました。新しいコードを再取得してください。',
          ko: '인증 코드 오류 횟수 초과로 만료되었습니다. 새 인증 코드를 다시 요청해 주세요.',
        })[loc],
    },
    {
      matchZh: /验证码不存在或已过期|该验证码已被使用/,
      render: (_m, loc) =>
        ({
          'zh-CN': '验证码不存在、已使用或已过期，请重新获取',
          'zh-TW': '驗證碼不存在、已使用或已過期，請重新取得',
          en: 'Verification code is invalid, already used, or expired. Please request a new code.',
          ja: '認証コードが無効、使用済み、または期限切れです。再取得してください。',
          ko: '인증 코드가 유효하지 않거나 이미 사용되었거나 만료되었습니다. 다시 요청해 주세요.',
        })[loc],
    },
    {
      matchZh: /当前(?:原)?密码(?:验证失败|输入不正确)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前原密码输入不正确',
          'zh-TW': '目前原密碼輸入不正確',
          en: 'Current password is incorrect.',
          ja: '現在のパスワードが正しくありません。',
          ko: '현재 비밀번호가 올바르지 않습니다.',
        })[loc],
    },
    {
      matchZh: /邮箱或密码(?:错误|不正确)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '邮箱或密码不正确',
          'zh-TW': '電子郵件或密碼不正確',
          en: 'Incorrect email or password.',
          ja: 'メールアドレスまたはパスワードが正しくありません。',
          ko: '이메일 또는 비밀번호가 올바르지 않습니다.',
        })[loc],
    },
    {
      matchZh: /该邮箱已在本[站店]注册/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该邮箱已在本站注册，请直接登录',
          'zh-TW': '該電子郵件已在本站註冊，請直接登入',
          en: 'This email address is already registered on this storefront. Please sign in.',
          ja: 'このメールアドレスはすでに当ストアに登録されています。ログインしてください。',
          ko: '이 이메일 주소는 이미 현재 스토어에 등록되어 있습니다. 로그인해 주세요.',
        })[loc],
    },
    {
      matchZh: /已被列入平台(?:安全)?黑名单|已被平台拉黑|该账号已被限制访问/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前账号、邮箱或网络 IP 已被平台安全风控限制访问',
          'zh-TW': '目前帳號、電子郵件或網路 IP 已被平台安全風控限制存取',
          en: 'Access denied: your account, email, or IP address is restricted by platform risk controls.',
          ja: 'プラットフォームのセキュリティ制御により、このアカウント・メールまたはIPからのアクセスは制限されています。',
          ko: '플랫폼 보안 정책에 의해 현재 계정, 이메일 또는 IP의 접근이 제한되었습니다.',
        })[loc],
    },
    {
      matchZh: /站点正在紧急安全维护中/,
      render: (_m, loc) =>
        ({
          'zh-CN': '站点正在紧急安全维护中，暂时停止接收新订单，请稍后再试',
          'zh-TW': '站點正在緊急安全維護中，暫時停止接收新訂單，請稍後再試',
          en: 'The storefront is temporarily paused for emergency security maintenance. Please try again later.',
          ja: '現在緊急セキュリティメンテナンス中のため、新規注文の受付を一時停止しております。',
          ko: '현재 긴급 보안 점검 중으로 신규 주문 접수가 일시 중지되었습니다. 잠시 후 다시 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /免登票据无效|第三方登录票据无效|授权登录状态已过期/,
      render: (_m, loc) =>
        ({
          'zh-CN': '授权或免登票据无效、已使用或已过期，请返回原页面重新发起登录',
          'zh-TW': '授權或免登票據無效、已使用或已過期，請返回原頁面重新發起登入',
          en: 'Sign-in ticket or OAuth state is invalid, used, or expired. Please start sign-in again.',
          ja: 'ログインチケットまたは認証状態の有効期限が切れているか無効です。再度ログインを開始してください。',
          ko: '로그인 티켓 또는 인증 상태가 만료되었거나 유효하지 않습니다. 다시 로그인을 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /免登票据仅允许在目标分站域名下核销|该登录票据与当前站点租户不匹配/,
      render: (_m, loc) =>
        ({
          'zh-CN': '登录票据与当前站点域名不匹配，已拦截跨租户核销',
          'zh-TW': '登入票據與目前站點網域不匹配，已攔截跨租戶核銷',
          en: 'Sign-in ticket does not match the current tenant domain.',
          ja: 'ログインチケットが現在のサイトドメインと一致しないため遮断されました。',
          ko: '로그인 티켓이 현재 스토어 도메인과 일치하지 않아 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /无法解绑最后一个第三方登录方式/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前账号尚未设置独立邮箱密码，无法解绑最后一个第三方登录方式',
          'zh-TW': '目前帳號尚未設定獨立信箱密碼，無法解除綁定最後一個第三方登入方式',
          en: 'Please set an account password before unlinking your last social sign-in provider.',
          ja: '最後の外部ログイン連携を解除する前に、アカウントのパスワードを設定してください。',
          ko: '마지막 소셜 로그인 연동을 해제하기 전에 먼저 계정 비밀번호를 설정해 주세요.',
        })[loc],
    },
    {
      matchZh: /该商品(?:受访问口令保护|需要专属访问口令)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该商品受访问口令保护，请先输入正确口令解锁后再操作',
          'zh-TW': '該商品受訪問口令保護，請先輸入正確口令解鎖後再操作',
          en: 'This product is passcode-protected. Please enter a valid access passcode first.',
          ja: 'この商品はパスコードで保護されています。正しいアクセスパスコードを入力してください。',
          ko: '이 상품은 접근 암호로 보호되어 있습니다. 올바른 암호를 먼저 입력해 주세요.',
        })[loc],
    },
    {
      matchZh: /仅限登录会员购买|使用站内余额支付请先登录账号|参与或发起拼团合租请先登录账号/,
      render: (_m, loc) => errorCodeI18n.UNAUTHORIZED[loc],
    },
    {
      matchZh: /该商品最低起购\s*(\d+)\s*件/,
      render: (m, loc) =>
        ({
          'zh-CN': `该商品最低起购 ${m[1]} 件，请调高购买数量`,
          'zh-TW': `該商品最低起購 ${m[1]} 件，請調高購買數量`,
          en: `Minimum purchase quantity for this product is ${m[1]}.`,
          ja: `この商品の最小購入数量は ${m[1]} 点です。数量を増やしてください。`,
          ko: `이 상품의 최소 구매 수량은 ${m[1]}개입니다. 수량을 늘려 주세요.`,
        })[loc],
    },
    {
      matchZh: /该商品单笔限购\s*(\d+)\s*件/,
      render: (m, loc) =>
        ({
          'zh-CN': `该商品单笔限购 ${m[1]} 件，请调低购买数量`,
          'zh-TW': `該商品單筆限購 ${m[1]} 件，請調低購買數量`,
          en: `Maximum purchase quantity per order for this product is ${m[1]}.`,
          ja: `この商品の1回あたりの購入上限は ${m[1]} 点です。数量を減らしてください。`,
          ko: `이 상품의 1회 최대 구매 수량은 ${m[1]}개입니다. 수량을 줄여 주세요.`,
        })[loc],
    },
    {
      matchZh: /^请填写必填信息[：:]\s*(.+)$/,
      render: (m, loc) =>
        ({
          'zh-CN': `请填写必填信息：${m[1]}`,
          'zh-TW': `請填寫必填資訊：${m[1]}`,
          en: `Please fill in the required field: ${m[1]}.`,
          ja: `必須項目を入力してください：${m[1]}`,
          ko: `필수 항목을 입력해 주세요: ${m[1]}`,
        })[loc],
    },
    {
      matchZh: /需满\s*¥?([\d.]+)\s*才可使用(?:此|该)优惠券/,
      render: (m, loc) =>
        ({
          'zh-CN': `需满 ¥${m[1]} 才可使用该优惠券`,
          'zh-TW': `需滿 ¥${m[1]} 才可使用該優惠券`,
          en: `A minimum order subtotal of ¥${m[1]} is required to use this coupon.`,
          ja: `このクーポンのご利用には ¥${m[1]} 以上のご注文が必要です。`,
          ko: `이 쿠폰을 사용하려면 최소 ¥${m[1]} 이상 주문해야 합니다.`,
        })[loc],
    },
    {
      matchZh: /代理批发拿货价订单不支持叠加使用零售优惠券/,
      render: (_m, loc) =>
        ({
          'zh-CN': '代理批发拿货价订单不支持叠加使用零售优惠券',
          'zh-TW': '代理批發拿貨價訂單不支援疊加使用零售優惠券',
          en: 'Retail coupons cannot be combined with partner wholesale pricing.',
          ja: '代理店卸売価格の注文には小売クーポンを併用できません。',
          ko: '파트너 도매가 주문에는 소매 쿠폰을 중복 적용할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /当前商品已接近拿货底价，无法叠加该分站优惠券|当前订单金额过低，该优惠券无法产生有效抵扣/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前订单金额过低或已触及底价保护，该优惠券无法产生有效抵扣',
          'zh-TW': '目前訂單金額過低或已觸及底價保護，該優惠券無法產生有效抵扣',
          en: 'Order amount is too low or already at cost floor for this coupon discount.',
          ja: '注文金額が下限に近いため、このクーポン割引を適用できません。',
          ko: '주문 금액이 너무 낮거나 원가 하한선에 도달하여 쿠폰 할인을 적용할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /该优惠券刚刚已被抢完/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该优惠券刚刚已被抢完',
          'zh-TW': '該優惠券剛剛已被搶完',
          en: 'This coupon has just been fully redeemed.',
          ja: 'このクーポンは先ほど配布上限に達しました。',
          ko: '이 쿠폰은 방금 모두 소진되었습니다.',
        })[loc],
    },
    {
      matchZh: /限时秒杀名额刚刚已被抢空/,
      render: (_m, loc) =>
        ({
          'zh-CN': '限时秒杀名额刚刚已被抢空，未产生扣款',
          'zh-TW': '限時秒殺名額剛剛已被搶空，未產生扣款',
          en: 'Flash-sale quota has just sold out. No charge was made.',
          ja: 'タイムセール枠が完売しました。決済は行われていません。',
          ko: '타임세일 수량이 방금 매진되었습니다. 결제는 청구되지 않았습니다.',
        })[loc],
    },
    {
      matchZh: /限时秒杀剩余名额仅剩\s*(\d+)\s*件/,
      render: (m, loc) =>
        ({
          'zh-CN': `限时秒杀剩余名额仅剩 ${m[1]} 件，请调低购买数量`,
          'zh-TW': `限時秒殺剩餘名額僅剩 ${m[1]} 件，請調低購買數量`,
          en: `Only ${m[1]} flash-sale item(s) remaining. Please reduce your quantity.`,
          ja: `タイムセールの残り枠は ${m[1]} 点のみです。数量を減らしてください。`,
          ko: `타임세일 잔여 수량이 ${m[1]}개뿐입니다. 구매 수량을 줄여 주세요.`,
        })[loc],
    },
    {
      matchZh: /指定预选卡密每次仅支持购买\s*1\s*件/,
      render: (_m, loc) =>
        ({
          'zh-CN': '指定预选卡密每次仅支持购买 1 件',
          'zh-TW': '指定預選卡密每次僅支援購買 1 件',
          en: 'Pre-selected card checkout supports a quantity of 1 per order.',
          ja: '番号指定カードの購入は1回の注文につき1点のみ対応しています。',
          ko: '지정 카드 선택 구매는 주문당 1개만 가능합니다.',
        })[loc],
    },
    {
      matchZh: /您预选的卡密(?:刚刚已被其他买家拍下|正被其他买家锁定支付中)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '您预选的卡密已被其他买家锁定或拍下，请重新挑选其他号码',
          'zh-TW': '您預選的卡密已被其他買家鎖定或拍下，請重新挑選其他號碼',
          en: 'Your selected card has just been locked or purchased by another buyer. Please pick another one.',
          ja: '選択したカードは他の購入者によりロックまたは購入されました。別の番号をお選びください。',
          ko: '선택하신 카드가 다른 구매자에 의해 잠금 또는 구매되었습니다. 다른 카드를 선택해 주세요.',
        })[loc],
    },
    {
      matchZh: /您当前已有\s*(\d+)\s*笔未支付的预选卡密订单/,
      render: (m, loc) =>
        ({
          'zh-CN': `您当前已有 ${m[1]} 笔未支付的预选卡密订单，请先完成或取消待付订单后再选新号`,
          'zh-TW': `您目前已有 ${m[1]} 筆未支付的預選卡密訂單，請先完成或取消待付訂單後再選新號`,
          en: `You already have ${m[1]} unpaid pre-selected card order(s). Complete or cancel them first.`,
          ja: `未払いの番号指定注文がすでに ${m[1]} 件あります。先に完了またはキャンセルしてください。`,
          ko: `미결제 지정 카드 주문이 이미 ${m[1]}건 있습니다. 기존 주문을 먼저 완료하거나 취소해 주세요.`,
        })[loc],
    },
    {
      matchZh:
        /拼团场次不存在或已失效|未找到该拼团场次|该拼团已满员或已结束|该拼团已过截止时间|您已参与该拼团|拼团合租每单限购\s*1\s*份|所选规格与目标拼团规格不一致|分站私有或自有直收通道商品不支持拼团合租/,
      render: (m, loc) => {
        const s = m[0];
        if (s.includes('已参与')) {
          return {
            'zh-CN': '您已参与该拼团，请勿重复参团',
            'zh-TW': '您已參與該拼團，請勿重複參團',
            en: 'You have already joined this group-buy session.',
            ja: 'すでにこの共同購入グループに参加しています。',
            ko: '이미 이 공동구매 그룹에 참여하셨습니다.',
          }[loc];
        }
        if (s.includes('限购')) {
          return {
            'zh-CN': '拼团合租每单限购 1 份，如需多份请另行参团或单独购买',
            'zh-TW': '拼團合租每單限購 1 份，如需多份請另行參團或單獨購買',
            en: 'Group-buy orders are limited to 1 unit per entry.',
            ja: '共同購入は1注文につき1点限りとなります。',
            ko: '공동구매는 주문당 1개만 구매할 수 있습니다.',
          }[loc];
        }
        return {
          'zh-CN': '目标拼团不可用、规格不匹配或已满员截止，请重新选择或新开一团',
          'zh-TW': '目標拼團不可用、規格不匹配或已滿員截止，請重新選擇或新開一團',
          en: 'This group-buy session is unavailable, full, expired, or has a mismatched specification.',
          ja: '対象の共同購入は満員・期限切れ・仕様不一致、または利用できません。',
          ko: '해당 공동구매 세션이 마감되었거나 옵션이 일치하지 않아 참여할 수 없습니다.',
        }[loc];
      },
    },
    {
      matchZh: /支付通道「([^」]+)」不存在或已停用|此支付通道暂不可用/,
      render: (m, loc) =>
        ({
          'zh-CN': m[1]
            ? `支付通道「${m[1]}」不存在或已停用，请切换其他支付方式`
            : '此支付通道暂不可用，请切换其他支付方式',
          'zh-TW': m[1]
            ? `支付通道「${m[1]}」不存在或已停用，請切換其他支付方式`
            : '此支付通道暫不可用，請切換其他支付方式',
          en: m[1]
            ? `Payment method "${m[1]}" is unavailable or disabled. Please select another payment option.`
            : 'This payment channel is currently unavailable. Please choose another payment method.',
          ja: m[1]
            ? `決済チャネル「${m[1]}」は現在利用できません。別の支払い方法を選択してください。`
            : 'この決済チャネルは現在利用できません。別の支払い方法を選択してください。',
          ko: m[1]
            ? `결제 수단 "${m[1]}"을(를) 사용할 수 없습니다. 다른 결제 수단을 선택해 주세요.`
            : '이 결제 채널은 현재 사용할 수 없습니다. 다른 결제 수단을 선택해 주세요.',
        })[loc],
    },
    {
      matchZh: /分站私有商品仅支持通过该分站自有收款账户直收|该私有商品必须通过分站自有收款账户支付/,
      render: (_m, loc) =>
        ({
          'zh-CN': '分站私有商品仅支持通过该分站已启用的自有收款通道支付',
          'zh-TW': '分站私有商品僅支援透過該分站已啟用的自有收款通道支付',
          en: 'Private partner products can only be paid via the partner storefront direct-collect channels.',
          ja: 'パートナー独自商品は、当ストアの独自決済チャネルでのみお支払いいただけます。',
          ko: '파트너 전용 상품은 해당 스토어의 자체 직접 수납 결제 수단으로만 결제할 수 있습니다.',
        })[loc],
    },
    {
      matchZh: /单次余额充值金额不能低于\s*¥?([\d.]+)/,
      render: (m, loc) =>
        ({
          'zh-CN': `单次余额充值金额不能低于 ¥${m[1]}`,
          'zh-TW': `單次餘額儲值金額不能低於 ¥${m[1]}`,
          en: `Minimum wallet top-up amount is ¥${m[1]}.`,
          ja: `1回あたりのウォレットチャージ最小金額は ¥${m[1]} です。`,
          ko: `1회 최소 지갑 충전 금액은 ¥${m[1]}입니다.`,
        })[loc],
    },
    {
      matchZh: /该充值卡密(?:刚刚)?已被兑换/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该充值卡密已被兑换使用，请勿重复提交',
          'zh-TW': '該儲值卡密已被兌換使用，請勿重複提交',
          en: 'This top-up gift code has already been redeemed.',
          ja: 'このチャージコードはすでに使用されています。',
          ko: '이 충전 코드는 이미 사용되었습니다.',
        })[loc],
    },
    {
      matchZh:
        /账号售后必须关联订单号|未找到归属您账号的订单|已有处理中的售后工单|已有待确认的售后换新采购|工单不存在/,
      render: (m, loc) => {
        const s = m[0];
        if (s.includes('已有待确认的售后换新采购')) {
          return {
            'zh-CN': '该订单已有待确认的售后换新采购，请等待换新结果落定后再发起新工单',
            'zh-TW': '該訂單已有待確認的售後換新採購，請等待換新結果落定後再發起新工單',
            en: 'A replacement procurement is already in progress for this order. Please wait for it to finish.',
            ja: 'この注文には確認待ちの交換調達があります。完了後にもう一度お試しください。',
            ko: '이 주문에 진행 중인 교체 조달이 있습니다. 완료된 후 새 티켓을 접수해 주세요.',
          }[loc];
        }
        if (s.includes('已有处理中')) {
          return {
            'zh-CN': '该订单已有处理中的售后工单，请在现有工单中补充说明',
            'zh-TW': '該訂單已有處理中的售後工單，請在既有工單中補充說明',
            en: 'An active support ticket already exists for this order. Please reply in the existing ticket.',
            ja: 'この注文には対応中のサポートチケットがすでに存在します。既存チケットに追記してください。',
            ko: '이 주문에 대해 이미 처리 중인 문의 티켓이 있습니다. 기존 티켓에 내용을 추가해 주세요.',
          }[loc];
        }
        if (s.includes('必须关联订单号')) {
          return {
            'zh-CN': '账号售后必须关联有效订单号，请选择或填写对应订单号',
            'zh-TW': '帳號售後必須關聯有效訂單號，請選擇或填寫對應訂單號',
            en: 'After-sales support requires a linked order number. Please select or enter your order.',
            ja: 'アフターサポートには注文番号の紐付けが必要です。対象の注文を選択してください。',
            ko: 'A/S 문의에는 주문 번호 연결이 필요합니다. 해당 주문을 선택하거나 입력해 주세요.',
          }[loc];
        }
        return errorCodeI18n.NOT_FOUND[loc];
      },
    },
    {
      matchZh: /防亏拦截[：:]/,
      render: (_m, loc) => errorCodeI18n.DOWNLINE_DISCOUNT_BELOW_FLOOR[loc],
    },
    {
      matchZh: /自定义卖价（¥([\d.]+)）不可低于您当前等级的拿货底价（¥([\d.]+)）/,
      render: (m, loc) =>
        ({
          'zh-CN': `防亏拦截：自定义卖价（¥${m[1]}）不可低于您当前等级的拿货底价（¥${m[2]}）`,
          'zh-TW': `防虧攔截：自訂賣價（¥${m[1]}）不可低於您目前等級的拿貨底價（¥${m[2]}）`,
          en: `Anti-loss guard: Custom retail price (¥${m[1]}) cannot be lower than your wholesale floor (¥${m[2]}).`,
          ja: `赤字防止ガード：カスタム販売価格（¥${m[1]}）は仕入底値（¥${m[2]}）を下回れません。`,
          ko: `손실 방지 차단: 사용자 지정 판매가(¥${m[1]})는 도매 원가 하한선(¥${m[2]})보다 낮을 수 없습니다.`,
        })[loc],
    },
    {
      matchZh:
        /独立域名格式无效|该独立域名已被(?:其他分站绑定|占用)|暂不支持绑定独立域名|该域名(?:授权)?已被(?:平台)?吊销/,
      render: (m, loc) => {
        const s = m[0];
        if (s.includes('吊销')) {
          return {
            'zh-CN': '该域名授权已被平台吊销，禁止重新绑定或覆盖激活，请联系平台客服处理',
            'zh-TW': '該網域授權已被平台撤銷，禁止重新綁定或覆蓋啟用，請聯絡平台客服處理',
            en: 'This domain authorization has been revoked by the platform. Please contact support.',
            ja: 'このドメインの承認はプラットフォームにより取り消されました。サポートにお問い合わせください。',
            ko: '이 도메인의 승인이 플랫폼에 의해 철회되었습니다. 고객센터에 문의해 주세요.',
          }[loc];
        }
        if (s.includes('已被')) {
          return {
            'zh-CN': '该独立域名已被占用，请更换其他域名',
            'zh-TW': '該獨立網域已被佔用，請更換其他網域',
            en: 'This custom domain is already bound to another storefront.',
            ja: 'この独自ドメインはすでに他のストアで使用されています。',
            ko: '이 커스텀 도메인은 이미 다른 스토어에 연결되어 있습니다.',
          }[loc];
        }
        return {
          'zh-CN': '独立域名格式无效或当前等级/授权状态不支持绑定该域名',
          'zh-TW': '獨立網域格式無效或目前等級／授權狀態不支援綁定該網域',
          en: 'Custom domain format is invalid or your current tier/authorization does not permit binding it.',
          ja: '独自ドメインの形式が無効であるか、現在のランクまたは承認状態ではバインドできません。',
          ko: '커스텀 도메인 형식이 올바르지 않거나 현재 등급/승인 상태에서 연결할 수 없습니다.',
        }[loc];
      },
    },
    {
      matchZh: /订单\s+([A-Za-z0-9_-]+)\s+已处于退款流程或已完成退款/,
      render: (m, loc) =>
        ({
          'zh-CN': `订单 ${m[1]} 已处于退款流程或已完成退款，无法再发起账号售后换新申请`,
          'zh-TW': `訂單 ${m[1]} 已處於退款流程或已完成退款，無法再發起帳號售後換新申請`,
          en: `Order ${m[1]} is already being refunded or has been refunded and cannot open a replacement ticket.`,
          ja: `注文 ${m[1]} は返金処理中または返金済みのため、交換申請を作成できません。`,
          ko: `주문 ${m[1]}은(는) 환불 진행 중이거나 환불 완료되어 교체 문의를 접수할 수 없습니다.`,
        })[loc],
    },
    {
      matchZh: /订单\s+([A-Za-z0-9_-]+)\s+状态已并发变更/,
      render: (m, loc) =>
        ({
          'zh-CN': `订单 ${m[1]} 状态已并发变更，请刷新后核对`,
          'zh-TW': `訂單 ${m[1]} 狀態已並發變更，請重新整理後核對`,
          en: `Order ${m[1]} status changed concurrently. Please refresh and verify.`,
          ja: `注文 ${m[1]} のステータスが同時に更新されました。再読み込みしてご確認ください。`,
          ko: `주문 ${m[1]}의 상태가 동시에 변경되었습니다. 새로고침 후 확인해 주세요.`,
        })[loc],
    },
    {
      matchZh: /管理员账号不支持跨站免登票据/,
      render: (_m, loc) =>
        ({
          'zh-CN': '管理员账号不支持跨站免登票据',
          'zh-TW': '管理員帳號不支援跨站免登票據',
          en: 'Administrator accounts cannot issue or redeem cross-tenant SSO tickets.',
          ja: '管理者アカウントではテナント間SSOチケットを利用できません。',
          ko: '관리자 계정은 교차 스토어 SSO 티켓을 사용할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /密码已发生变化，请重新登录|不可通过会员代重置接口修改管理员密码/,
      render: (m, loc) =>
        m[0].includes('管理员')
          ? {
              'zh-CN': '不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码',
              'zh-TW': '不可透過會員代重設介面修改管理員密碼，請使用個人改密介面驗證目前密碼',
              en: 'Administrator passwords cannot be reset via member reset; please use your own password-change flow.',
              ja: '管理者パスワードは会員リセット機能では変更できません。ご自身のパスワード変更画面をご利用ください。',
              ko: '관리자 비밀번호는 회원 재설정으로 변경할 수 없습니다. 본인 비밀번호 변경 메뉴를 이용해 주세요.',
            }[loc]
          : {
              'zh-CN': '密码已发生变化，请重新登录',
              'zh-TW': '密碼已發生變化，請重新登入',
              en: 'Your password was updated concurrently. Please sign in again.',
              ja: 'パスワードが変更されました。再度ログインしてください。',
              ko: '비밀번호가 변경되었습니다. 다시 로그인해 주세요.',
            }[loc],
    },
    {
      matchZh: /分站自有直收订单(?:不支持站内余额结算路由|资金未进入平台主账本)/,
      render: (_m, loc) =>
        ({
          'zh-CN': '分站自有直收订单资金未进入平台主账本，仅支持原收款渠道退款',
          'zh-TW': '分站自有直收訂單資金未進入平台主帳本，僅支援原收款管道退款',
          en: 'Partner direct-collect orders bypass the platform ledger and can only be refunded via the original payment gateway.',
          ja: 'パートナー直接決済の注文はプラットフォーム帳簿を経由しないため、元の決済チャネルでのみ返金可能です。',
          ko: '파트너 자체 수납 주문은 플랫폼 원장을 거치지 않으므로 원결제 수단으로만 환불할 수 있습니다.',
        })[loc],
    },
    {
      matchZh: /商品不存在|该商品在当前店铺已下架/,
      render: (_m, loc) =>
        ({
          'zh-CN': '商品不存在或已下架',
          'zh-TW': '商品不存在或已下架',
          en: 'Product not found or currently unlisted.',
          ja: '商品が見つからないか、公開終了しています。',
          ko: '상품을 찾을 수 없거나 판매가 중단되었습니다.',
        })[loc],
    },
    {
      matchZh:
        /订单正在创建|本次结账仍在处理|无法使用当前会话恢复这笔结账|本次结账参数已变化|游客结账重试缺少会话凭据/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前结账会话状态已更新或正在处理中，请刷新后重试',
          'zh-TW': '目前結帳工作階段狀態已更新或正在處理中，請重新整理後重試',
          en: 'Checkout session is in progress or its parameters changed. Please refresh and try again.',
          ja: '決済セッションが処理中であるか内容が変更されました。再読み込みしてやり直してください。',
          ko: '결제 세션이 처리 중이거나 매개변수가 변경되었습니다. 새로고침 후 다시 시도해 주세요.',
        })[loc],
    },
  ];
}
