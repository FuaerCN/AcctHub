import type { ErrorPatternRule } from './error-patterns';

/**
 * 供应链换新、自定义域名授权、OAuth/SSO、工单升级与支付恢复 5 语种错误匹配规则表
 */
export function buildOperationalMultilingualErrorPatterns(): ErrorPatternRule[] {
  return [
    {
      matchZh: /分站私有商品订单仅支持所属分站人工售后/,
      render: (_m, loc) =>
        ({
          'zh-CN': '分站私有商品订单仅支持所属分站人工售后，不可调用主站上游货源换新',
          'zh-TW': '分站私有商品訂單僅支援所屬分站人工售後，不可呼叫主站上游貨源換新',
          en: 'Orders for storefront-private products require manual support from that storefront and cannot trigger main-site upstream replacement.',
          ja: '分店独自商品の注文は該当分店の手動サポートのみ対応しており、本店の仕入れ先交換は利用できません。',
          ko: '분점 전용 상품 주문은 해당 분점의 수동 고객지원만 가능하며 본점 공급처 교체는 호출할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /该工单已结单或已关闭，已中止售后换新采购/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该工单已结单或已关闭，已中止售后换新采购',
          'zh-TW': '該工單已結單或已關閉，已中止售後換新採購',
          en: 'This ticket is already resolved or closed. Replacement procurement has been aborted.',
          ja: 'このチケットは解決済みまたはクローズ済みのため、交換仕入れを中止しました。',
          ko: '해당 티켓이 이미 완료되었거나 종료되어 교체 조달이 중단되었습니다.',
        })[loc],
    },
    {
      matchZh: /换新采购锁定失败/,
      render: (_m, loc) =>
        ({
          'zh-CN': '换新采购锁定失败，请核对原工单',
          'zh-TW': '換新採購鎖定失敗，請核對原工單',
          en: 'Failed to lock replacement procurement. Please verify the original ticket.',
          ja: '交換仕入れのロックに失敗しました。元のチケットをご確認ください。',
          ko: '교체 조달 잠금에 실패했습니다. 원래 티켓을 확인해 주세요.',
        })[loc],
    },
    {
      matchZh: /^上游补采换新失败$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '上游补采换新失败',
          'zh-TW': '上游補採換新失敗',
          en: 'Upstream replacement procurement failed.',
          ja: '仕入れ先からの交換再取得に失敗しました。',
          ko: '공급처 교체 재조달에 실패했습니다.',
        })[loc],
    },
    {
      matchZh: /^预拉卡密失败$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '预拉卡密失败',
          'zh-TW': '預拉卡密失敗',
          en: 'Failed to pre-pull credentials from upstream.',
          ja: '仕入れ先からの事前キー取得に失敗しました。',
          ko: '공급처 키 사전 가져오기에 실패했습니다.',
        })[loc],
    },
    {
      matchZh: /^主动查单失败$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '主动查单失败',
          'zh-TW': '主動查單失敗',
          en: 'Active upstream order poll failed.',
          ja: '仕入れ先注文の能動照会に失敗しました。',
          ko: '공급처 주문 능동 조회에 실패했습니다.',
        })[loc],
    },
    {
      matchZh: /^换新尚未交付$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '换新尚未交付',
          'zh-TW': '換新尚未交付',
          en: 'Replacement credentials have not been delivered yet.',
          ja: '交換品はまだ納品されていません。',
          ko: '교체 상품이 아직 전달되지 않았습니다.',
        })[loc],
    },
    {
      matchZh: /^原订单当前无法补发邮件$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '原订单当前无法补发邮件',
          'zh-TW': '原訂單目前無法補發郵件',
          en: 'Delivery email cannot be resent for this original order right now.',
          ja: '元の注文には現在メールを再送できません。',
          ko: '원래 주문에는 현재 이메일을 재발송할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^上游采购记录不存在$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '上游采购记录不存在',
          'zh-TW': '上游採購紀錄不存在',
          en: 'Upstream procurement record not found.',
          ja: '仕入れ先の発注記録が見つかりません。',
          ko: '공급처 조달 기록을 찾을 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^该域名已在您的绑定列表中$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该域名已在您的绑定列表中',
          'zh-TW': '該網域已在您的綁定清單中',
          en: 'This domain is already in your bound domain list.',
          ja: 'このドメインはすでにバインド一覧に登録されています。',
          ko: '이 도메인은 이미 연결된 도메인 목록에 있습니다.',
        })[loc],
    },
    {
      matchZh: /^未找到该(?:绑定域名|域名绑定)记录$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '未找到该域名绑定记录',
          'zh-TW': '未找到該網域綁定紀錄',
          en: 'Domain binding record not found.',
          ja: '該当のドメインバインド記録が見つかりません。',
          ko: '해당 도메인 연결 기록을 찾을 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /该域名授权已过期，请联系平台续期后再触发校验/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该域名授权已过期，请联系平台续期后再触发校验',
          'zh-TW': '該網域授權已過期，請聯絡平台續期後再觸發校驗',
          en: 'This domain authorization has expired. Please contact the platform to renew before re-verifying.',
          ja: 'このドメインの承認は期限切れです。プラットフォームで更新後に再検証してください。',
          ko: '이 도메인 승인이 만료되었습니다. 플랫폼에 갱신을 요청한 후 다시 검증해 주세요.',
        })[loc],
    },
    {
      matchZh: /该域名授权已过期，请先续期或重新批准授权/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该域名授权已过期，请先续期或重新批准授权，不可直接同步覆盖状态',
          'zh-TW': '該網域授權已過期，請先續期或重新核准授權，不可直接同步覆寫狀態',
          en: 'This domain authorization has expired. Renew or re-approve it before syncing status.',
          ja: 'このドメインの承認は期限切れです。状態を上書き同期する前に更新または再承認してください。',
          ko: '이 도메인 승인이 만료되었습니다. 상태를 덮어쓰기 전에 먼저 갱신하거나 재승인해 주세요.',
        })[loc],
    },
    {
      matchZh: /已保存域名，但调用 Cloudflare for SaaS 时发生异常重定向/,
      render: (_m, loc) =>
        ({
          'zh-CN': '已保存域名，但调用 Cloudflare for SaaS 时发生异常重定向，已安全中止。',
          'zh-TW': '已儲存網域，但呼叫 Cloudflare for SaaS 時發生異常重新導向，已安全中止。',
          en: 'Domain saved, but the Cloudflare for SaaS API returned an unexpected redirect and was safely aborted.',
          ja: 'ドメインは保存されましたが、Cloudflare for SaaS API で予期しないリダイレクトが発生したため安全に中止しました。',
          ko: '도메인은 저장되었으나 Cloudflare for SaaS API에서 예기치 않은 리디렉션이 발생해 안전하게 중단되었습니다.',
        })[loc],
    },
    {
      matchZh: /^已保存域名，但调用 Cloudflare for SaaS 失败[：:]s*(.+)$/,
      render: (m, loc) =>
        ({
          'zh-CN': `已保存域名，但调用 Cloudflare for SaaS 失败：${m[1]}`,
          'zh-TW': `已儲存網域，但呼叫 Cloudflare for SaaS 失敗：${m[1]}`,
          en: `Domain saved, but Cloudflare for SaaS provisioning failed: ${m[1]}`,
          ja: `ドメインは保存されましたが、Cloudflare for SaaS 連携に失敗しました：${m[1]}`,
          ko: `도메인은 저장되었으나 Cloudflare for SaaS 연동에 실패했습니다: ${m[1]}`,
        })[loc],
    },
    {
      matchZh: /^该邮箱正在注册中，请稍后重试登录$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该邮箱正在注册中，请稍后重试登录',
          'zh-TW': '該信箱正在註冊中，請稍後重試登入',
          en: 'This email is currently being registered. Please retry signing in shortly.',
          ja: 'このメールアドレスは登録処理中です。しばらくしてから再度ログインしてください。',
          ko: '해당 이메일은 현재 가입 처리 중입니다. 잠시 후 다시 로그인해 주세요.',
        })[loc],
    },
    {
      matchZh: /^第三方授权登录失败$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '第三方授权登录失败',
          'zh-TW': '第三方授權登入失敗',
          en: 'Third-party OAuth sign-in failed.',
          ja: 'サードパーティ認証ログインに失敗しました。',
          ko: '서드파티 OAuth 로그인에 실패했습니다.',
        })[loc],
    },
    {
      matchZh: /^未找到该第三方绑定记录$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '未找到该第三方绑定记录',
          'zh-TW': '未找到該第三方綁定紀錄',
          en: 'Third-party account binding not found.',
          ja: '該当のサードパーティ連携記録が見つかりません。',
          ko: '해당 서드파티 계정 연결 기록을 찾을 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /您尚未开通活跃代理分站，无法签发分站免登票据/,
      render: (_m, loc) =>
        ({
          'zh-CN': '您尚未开通活跃代理分站，无法签发分站免登票据',
          'zh-TW': '您尚未開通活躍代理分站，無法簽發分站免登票據',
          en: 'No active partner storefront found. Unable to issue a single sign-on ticket.',
          ja: '有効なパートナー分店が開設されていないため、SSO チケットを発行できません。',
          ko: '활성 파트너 분점이 없어 SSO 티켓을 발급할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^该账户不再具备当前分站站长权限$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该账户不再具备当前分站站长权限',
          'zh-TW': '該帳戶不再具備目前分站站長權限',
          en: 'This account no longer holds owner privileges for the current storefront.',
          ja: 'このアカウントは現在の分店オーナー権限を保持していません。',
          ko: '이 계정은 더 이상 현재 분점의 운영자 권한을 보유하지 않습니다.',
        })[loc],
    },
    {
      matchZh: /^(?:账号|对应账户|对应会员账号)不存在$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '对应会员账号不存在',
          'zh-TW': '對應會員帳號不存在',
          en: 'Account not found.',
          ja: '該当するアカウントが見つかりません。',
          ko: '해당 계정을 찾을 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^该工单已升级转交平台总控，请勿重复提交$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该工单已升级转交平台总控，请勿重复提交',
          'zh-TW': '該工單已升級轉交平台總控，請勿重複提交',
          en: 'This ticket has already been escalated to platform operations. Please do not submit again.',
          ja: 'このチケットはすでにプラットフォーム本部へエスカレーション済みです。重複送信しないでください。',
          ko: '해당 티켓은 이미 플랫폼 본부로 이관되었습니다. 중복 제출하지 마세요.',
        })[loc],
    },
    {
      matchZh: /^订单不存在或非本店成交订单$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '订单不存在或非本店成交订单',
          'zh-TW': '訂單不存在或非本店成交訂單',
          en: 'Order not found or does not belong to this storefront.',
          ja: '注文が存在しないか、この分店の注文ではありません。',
          ko: '주문이 존재하지 않거나 이 분점의 주문이 아닙니다.',
        })[loc],
    },
    {
      matchZh: /^工单不存在或非本店工单$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '工单不存在或非本店工单',
          'zh-TW': '工單不存在或非本店工單',
          en: 'Ticket not found or does not belong to this storefront.',
          ja: 'チケットが存在しないか、この分店のチケットではありません。',
          ko: '티켓이 존재하지 않거나 이 분점의 티켓이 아닙니다.',
        })[loc],
    },
    {
      matchZh: /^保存分站发卡邮箱配置失败$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '保存分站发卡邮箱配置失败',
          'zh-TW': '儲存分站發卡信箱設定失敗',
          en: 'Failed to save storefront delivery email configuration.',
          ja: '分店の自動配信メール設定の保存に失敗しました。',
          ko: '분점 발송 이메일 설정 저장에 실패했습니다.',
        })[loc],
    },
    {
      matchZh: /^履约失败，已自动取消扣款$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '履约失败，已自动取消扣款',
          'zh-TW': '履約失敗，已自動取消扣款',
          en: 'Fulfillment failed. Your payment deduction has been automatically reversed.',
          ja: '納品処理に失敗したため、引き落としを自動的に取り消しました。',
          ko: '이행에 실패하여 결제 차감이 자동으로 취소되었습니다.',
        })[loc],
    },
    {
      matchZh: /^余额订单已交给后台恢复，请查询原订单$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '余额订单已交给后台恢复，请查询原订单',
          'zh-TW': '餘額訂單已交由背景恢復，請查詢原訂單',
          en: 'Your wallet order has been queued for background recovery. Please check the original order.',
          ja: '残高決済の注文はバックグラウンド復旧に引き継がれました。元の注文をご確認ください。',
          ko: '잔액 결제 주문이 백그라운드 복구로 이관되었습니다. 원래 주문을 확인해 주세요.',
        })[loc],
    },
    {
      matchZh: /^此支付单不允许在当前环境履约$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '此支付单不允许在当前环境履约',
          'zh-TW': '此支付單不允許在目前環境履約',
          en: 'This payment intent cannot be fulfilled in the current environment.',
          ja: 'この決済トランザクションは現在の環境では履行できません。',
          ko: '이 결제 건은 현재 환경에서 이행할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^支付履约(?:未持有租约|租约已失效)$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '支付履约租约已失效，请稍后重试',
          'zh-TW': '支付履約租約已失效，請稍後重試',
          en: 'Payment fulfillment lease has expired. Please try again shortly.',
          ja: '決済履行のリース期限が切れました。しばらくしてから再試行してください。',
          ko: '결제 이행 임대가 만료되었습니다. 잠시 후 다시 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /^异步支付单关联订单不存在[（(](.+)[）)]$/,
      render: (m, loc) =>
        ({
          'zh-CN': `异步支付单关联订单不存在（${m[1]}）`,
          'zh-TW': `非同步支付單關聯訂單不存在（${m[1]}）`,
          en: `Associated order (${m[1]}) for this async payment intent was not found.`,
          ja: `非同期決済に紐づく注文（${m[1]}）が見つかりません。`,
          ko: `비동기 결제에 연결된 주문(${m[1]})을 찾을 수 없습니다.`,
        })[loc],
    },
    {
      matchZh: /^(?:支付订单补偿条件已变更|订单履约状态已变更)$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '订单履约状态已变更，请刷新后核对',
          'zh-TW': '訂單履約狀態已變更，請重新整理後核對',
          en: 'Order fulfillment state has changed. Please refresh to verify.',
          ja: '注文の履行ステータスが変更されました。再読み込みしてご確認ください。',
          ko: '주문 이행 상태가 변경되었습니다. 새로고침하여 확인해 주세요.',
        })[loc],
    },
    {
      matchZh: /^(?:钱包充值|代理升级)入账条件未满足$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '支付单入账条件尚未满足，请刷新后核对',
          'zh-TW': '支付單入帳條件尚未滿足，請重新整理後核對',
          en: 'Settlement preconditions for this payment intent are not met. Please refresh to check.',
          ja: 'この決済の計上条件が満たされていません。再読み込みしてご確認ください。',
          ko: '이 결제의 정산 조건이 충족되지 않았습니다. 새로고침 후 확인해 주세요.',
        })[loc],
    },
    {
      matchZh: /上游回调单号已被同源其他采购记录占用/,
      render: (_m, loc) =>
        ({
          'zh-CN': '上游回调单号已被同源其他采购记录占用，已拦截防重放串单',
          'zh-TW': '上游回呼單號已被同源其他採購紀錄佔用，已攔截防重放串單',
          en: 'Upstream callback order number is already bound to another purchase on this source. Blocked to prevent replay or cross-order delivery.',
          ja: '仕入れ先コールバック注文番号は同一仕入れ先の別発注で既に使用されているため、リプレイ・誤配信防止のため遮断しました。',
          ko: '공급처 콜백 주문번호가 동일 공급처의 다른 발주에 이미 사용되어 재전송 및 오배송 방지를 위해 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /回调正文 timestamp 与 ts 时间戳不一致/,
      render: (_m, loc) =>
        ({
          'zh-CN': '回调正文 timestamp 与 ts 时间戳不一致（疑似防重放绕过拦截）',
          'zh-TW': '回呼內文 timestamp 與 ts 時間戳不一致（疑似防重放繞過攔截）',
          en: 'Webhook payload timestamp and ts fields do not match. Blocked to prevent replay bypass.',
          ja: 'コールバック本文の timestamp と ts が一致しません（リプレイ回避防止のため遮断）。',
          ko: '콜백 본문의 timestamp와 ts 필드가 일치하지 않아 재전송 우회 방지를 위해 차단되었습니다.',
        })[loc],
    },
    {
      matchZh: /^USDT-TRC20 提现地址格式无效/,
      render: (_m, loc) =>
        ({
          'zh-CN': 'USDT-TRC20 提现地址格式无效（须为 T 开头的 34 位 TRON Base58 地址）',
          'zh-TW': 'USDT-TRC20 提現地址格式無效（須為 T 開頭的 34 位 TRON Base58 地址）',
          en: 'Invalid USDT-TRC20 withdrawal address (must be a 34-character TRON Base58 address starting with T).',
          ja: 'USDT-TRC20 の出金アドレス形式が無効です（T で始まる 34 文字の TRON Base58 アドレスを入力してください）。',
          ko: 'USDT-TRC20 출금 주소 형식이 올바르지 않습니다(T로 시작하는 34자리 TRON Base58 주소여야 합니다).',
        })[loc],
    },
    {
      matchZh: /^收款账号或收款人姓名包含非法控制字符$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '收款账号或收款人姓名包含非法控制字符',
          'zh-TW': '收款帳號或收款人姓名包含非法控制字元',
          en: 'Payout account or recipient name contains invalid control characters.',
          ja: '受取口座または受取人名に無効な制御文字が含まれています。',
          ko: '수취 계좌 또는 수취인 이름에 허용되지 않는 제어 문자가 포함되어 있습니다.',
        })[loc],
    },
    {
      matchZh: /^您的代理资格已被冻结/,
      render: (_m, loc) =>
        ({
          'zh-CN': '您的代理资格已被冻结，请联系平台客服处理',
          'zh-TW': '您的代理資格已被凍結，請聯絡平台客服處理',
          en: 'Your reseller status has been frozen. Please contact platform support.',
          ja: '代理店ステータスが凍結されています。プラットフォームのサポートへお問い合わせください。',
          ko: '대리점 자격이 동결되었습니다. 플랫폼 고객센터로 문의해 주세요.',
        })[loc],
    },
    {
      matchZh: /^您尚未开通认证代理分站$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '您尚未开通认证代理分站',
          'zh-TW': '您尚未開通認證代理分站',
          en: 'You have not activated a verified reseller storefront yet.',
          ja: '認証済みの代理店ストアフロントがまだ開設されていません。',
          ko: '인증된 대리점 스토어를 아직 개설하지 않았습니다.',
        })[loc],
    },
    {
      matchZh: /^不能在自己的分站为自己开通代理$/,
      render: (_m, loc) =>
        ({
          'zh-CN': '不能在自己的分站为自己开通代理',
          'zh-TW': '不能在自己的分站為自己開通代理',
          en: 'You cannot register yourself as a reseller under your own storefront.',
          ja: 'ご自身のストアフロントで自分を代理店として登録することはできません。',
          ko: '본인 스토어에서 자신을 대리점으로 등록할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^当前上级分站已被暂停服务/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前上级分站已被暂停服务，无法在此开通或升级代理',
          'zh-TW': '目前上級分站已被暫停服務，無法在此開通或升級代理',
          en: 'The parent storefront is currently suspended and cannot accept reseller signups or upgrades.',
          ja: '上位ストアフロントは現在一時停止中のため、代理店の開設やアップグレードはできません。',
          ko: '상위 스토어가 현재 일시 중지되어 대리점 개설 또는 업그레이드를 진행할 수 없습니다.',
        })[loc],
    },
    {
      matchZh: /^当前站点暂未开放该代理等级/,
      render: (_m, loc) =>
        ({
          'zh-CN': '当前站点暂未开放该代理等级，请联系站长配置。',
          'zh-TW': '目前站點暫未開放該代理等級，請聯絡站長設定。',
          en: 'This reseller tier is not open on the current site. Please contact the site administrator.',
          ja: 'このサイトでは該当の代理店ランクが開放されていません。管理者へお問い合わせください。',
          ko: '현재 사이트에서 해당 대리점 등급이 개방되지 않았습니다. 사이트 관리자에게 문의해 주세요.',
        })[loc],
    },
    {
      matchZh: /^该网址前缀刚刚被其他店铺抢先注册/,
      render: (_m, loc) =>
        ({
          'zh-CN': '该网址前缀刚刚被其他店铺抢先注册，请换一个再试',
          'zh-TW': '該網址前綴剛剛被其他店鋪搶先註冊，請換一個再試',
          en: 'That URL slug was just claimed by another store. Please choose a different one.',
          ja: 'その URL スラッグは他の店舗に先に登録されました。別の名前でお試しください。',
          ko: '해당 URL 슬러그가 방금 다른 스토어에 의해 선점되었습니다. 다른 이름으로 다시 시도해 주세요.',
        })[loc],
    },
    {
      matchZh: /^主题色格式无效/,
      render: (_m, loc) =>
        ({
          'zh-CN': '主题色格式无效，请使用如 #2D6A57 的 6 位十六进制颜色代码',
          'zh-TW': '主題色格式無效，請使用如 #2D6A57 的 6 位十六進位顏色代碼',
          en: 'Invalid theme color format. Please use a 6-digit hex color code such as #2D6A57.',
          ja: 'テーマカラーの形式が無効です。#2D6A57 のような 6 桁の 16 進カラーコードを入力してください。',
          ko: '테마 색상 형식이 올바르지 않습니다. #2D6A57 같은 6자리 16진수 색상 코드를 사용해 주세요.',
        })[loc],
    },
    {
      matchZh: /^默认加价率必须为 0/,
      render: (_m, loc) =>
        ({
          'zh-CN': '默认加价率必须为 0 – 200 之间的有效数字',
          'zh-TW': '預設加價率必須為 0 – 200 之間的有效數字',
          en: 'Default markup rate must be a valid number between 0 and 200.',
          ja: 'デフォルト上乗せ率は 0 ～ 200 の有効な数値で指定してください。',
          ko: '기본 마진율은 0에서 200 사이의 유효한 숫자여야 합니다.',
        })[loc],
    },
    {
      matchZh: /^多规格商品必须指定具体的有效规格 ID/,
      render: (_m, loc) =>
        ({
          'zh-CN': '多规格商品必须指定具体的有效规格 ID，不支持通用 default 定价',
          'zh-TW': '多規格商品必須指定具體的有效規格 ID，不支援通用 default 定價',
          en: 'Multi-variant products require a specific valid variant ID instead of the generic default price.',
          ja: '複数バリエーション商品では汎用 default ではなく、具体的な有効バリエーション ID を指定してください。',
          ko: '다중 옵션 상품은 기본 default 대신 구체적인 유효 옵션 ID를 지정해야 합니다.',
        })[loc],
    },
    {
      matchZh: /^检测到内置演示样本卡密/,
      render: (_m, loc) =>
        ({
          'zh-CN': '检测到内置演示样本卡密，请导入真实自有卡密',
          'zh-TW': '偵測到內建展示樣本卡密，請匯入真實自有卡密',
          en: 'Built-in demo sample credentials were detected. Please import real inventory credentials.',
          ja: '組み込みのデモ用サンプルコードが検出されました。実際の在庫コードをインポートしてください。',
          ko: '내장 데모 샘플 카드 키가 감지되었습니다. 실제 보유 재고 키를 가져와 주세요.',
        })[loc],
    },
  ];
}
