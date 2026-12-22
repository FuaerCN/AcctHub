import type { SupportedLocale } from './enums';
import type { ErrorCode, ErrorI18nEntry } from './error-codes';
import type { ErrorPatternRule } from './error-patterns';

function pick(loc: SupportedLocale, zhCN: string, zhTW: string, en: string, ja: string, ko: string): string {
  return { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja, ko }[loc];
}

function mapOAuthProviderLabel(raw: string, loc: SupportedLocale): string {
  if (/微信/i.test(raw)) return pick(loc, '微信', '微信', 'WeChat', 'WeChat', 'WeChat');
  if (/QQ/i.test(raw)) return 'QQ';
  if (/GitHub/i.test(raw)) return 'GitHub';
  return 'Google';
}

/**
 * 治理安全多语种错误规则表（工单售后并发锁、OAuth 租户回调守卫与管理端 RBAC 守恒保护）
 */
export function buildGovernanceMultilingualErrorPatterns(
  _errorCodeI18n: Record<ErrorCode, ErrorI18nEntry>
): ErrorPatternRule[] {
  return [
    {
      matchZh: /^关联订单已进入退款流程，售后工单已锁定/,
      render: (_m, loc) =>
        pick(
          loc,
          '关联订单已进入退款流程，售后工单已锁定，无法继续追加回复',
          '關聯訂單已進入退款流程，售後工單已鎖定，無法繼續追加回覆',
          'The linked order is in the refund process. This support ticket is locked and cannot accept new replies.',
          '関連注文が返金処理中のため、このサポートチケットはロックされており返信できません。',
          '연결된 주문이 환불 절차에 들어가 문의 티켓이 잠겼으며 추가 답변을 남길 수 없습니다.'
        ),
    },
    {
      matchZh: /^关联订单已有另一张处理中的售后工单（([^）]+)）/,
      render: (m, loc) =>
        pick(
          loc,
          `关联订单已有另一张处理中的售后工单（${m[1]}），请在该工单中继续跟进`,
          `關聯訂單已有另一張處理中的售後工單（${m[1]}），請在該工單中繼續跟進`,
          `Another active support ticket (${m[1]}) already exists for this order. Please follow up there.`,
          `この注文には進行中のサポートチケット（${m[1]}）が既に存在します。該当チケットでご対応ください。`,
          `이 주문에 진행 중인 다른 문의 티켓(${m[1]})이 이미 있습니다. 해당 티켓에서 이어서 진행해 주세요.`
        ),
    },
    {
      matchZh: /^关联订单已有另一张处理中的售后工单或已处于退款流程，禁止(?:升级)?重开为活跃售后状态/,
      render: (_m, loc) =>
        pick(
          loc,
          '关联订单已有另一张处理中的售后工单或已处于退款流程，禁止重开为活跃售后状态',
          '關聯訂單已有另一張處理中的售後工單或已處於退款流程，禁止重開為活躍售後狀態',
          'Cannot reopen this ticket because the order already has another active ticket or an ongoing refund.',
          '関連注文に別の進行中チケットまたは返金処理が存在するため、チケットを再開できません。',
          '연결된 주문에 다른 진행 중 티켓이나 환불 절차가 있어 활성 상태로 다시 열 수 없습니다.'
        ),
    },
    {
      matchZh: /^该工单存在待确认的售后换新采购/,
      render: (_m, loc) =>
        pick(
          loc,
          '该工单存在待确认的售后换新采购，请等待换新结果落定后再关闭工单',
          '該工單存在待確認的售後換新採購，請等待換新結果落定後再關閉工單',
          'An after-sales replacement procurement is still pending on this ticket. Please wait until it settles before closing.',
          'このチケットには確認待ちの交換調達があります。結果が確定してからクローズしてください。',
          '이 티켓에 확인 대기 중인 사후 교체 발주가 있습니다. 교체 결과가 확정된 후 티켓을 닫아 주세요.'
        ),
    },
    {
      matchZh: /^该订单累计换新数量已达上限（最多\s*(\d+)\s*件，已受理\s*(\d+)\s*件）/,
      render: (m, loc) =>
        pick(
          loc,
          `该订单累计换新数量已达上限（最多 ${m[1]} 件，已受理 ${m[2]} 件）`,
          `該訂單累計換新數量已達上限（最多 ${m[1]} 件，已受理 ${m[2]} 件）`,
          `Replacement limit reached for this order (max ${m[1]} items, ${m[2]} already processed).`,
          `この注文の累計交換上限に達しました（最大 ${m[1]} 点、受付済み ${m[2]} 点）。`,
          `이 주문의 누적 교체 한도에 도달했습니다(최대 ${m[1]}건, 처리됨 ${m[2]}건).`
        ),
    },
    {
      matchZh: /^单次换新数量须为\s*1\s*至\s*(\d+)\s*的整数/,
      render: (m, loc) =>
        pick(
          loc,
          `单次换新数量须为 1 至 ${m[1]} 的整数`,
          `單次換新數量須為 1 至 ${m[1]} 的整數`,
          `Replacement quantity must be an integer between 1 and ${m[1]}.`,
          `1回の交換数量は 1 から ${m[1]} までの整数で指定してください。`,
          `1회 교체 수량은 1에서 ${m[1]} 사이의 정수여야 합니다.`
        ),
    },
    {
      matchZh: /^原规格暂时没有可换新的货源|^原订单或工单状态已并发变更，本地换新卡密已安全回库/,
      render: (m, loc) =>
        /回库/.test(m[0])
          ? pick(
              loc,
              '原订单或工单状态已并发变更，本地换新卡密已安全回库',
              '原訂單或工單狀態已併發變更，本地換新卡密已安全回庫',
              'Order or ticket status changed concurrently. Local replacement stock has been safely restored.',
              '注文またはチケットの状態が同時に変更されたため、交換在庫は安全に庫内へ戻されました。',
              '주문 또는 티켓 상태가 동시에 변경되어 교체용 로컬 재고가 안전하게 복구되었습니다.'
            )
          : pick(
              loc,
              '原规格暂时没有可换新的货源',
              '原規格暫時沒有可換新的貨源',
              'No replacement stock is currently available for this specification.',
              '元の仕様に対して交換可能な在庫が現在ありません。',
              '원래 규격에 현재 교체 가능한 재고가 없습니다.'
            ),
    },
    {
      matchZh: /^该订单存在进行中或已完成的退款记录，禁止(人工补发凭证|发起售后换新采购|重新发起上游采购)/,
      render: (_m, loc) =>
        pick(
          loc,
          '该订单存在进行中或已完成的退款记录，禁止继续执行发货或换新采购',
          '該訂單存在進行中或已完成的退款記錄，禁止繼續執行發貨或換新採購',
          'This order has an ongoing or completed refund. Fulfillment or replacement procurement is blocked.',
          'この注文には進行中または完了済みの返金記録があるため、再発送や交換調達はできません。',
          '이 주문에 진행 중이거나 완료된 환불 내역이 있어 재발송 또는 교체 발주가 차단되었습니다.'
        ),
    },
    {
      matchZh: /^OAuth 回调基础域名(?:格式无效|仅支持纯 http\(s\):\/\/ Origin)/,
      render: (_m, loc) =>
        pick(
          loc,
          'OAuth 回调基础域名格式无效，请填写纯 http(s):// 站点地址（不含路径、查询参数或凭据）',
          'OAuth 回呼基礎網域格式無效，請填寫純 http(s):// 站點網址（不含路徑、查詢參數或憑據）',
          'Invalid OAuth callback base origin. Provide a clean http(s):// origin without paths, query parameters, or credentials.',
          'OAuth コールバック基本オリジンの形式が無効です。パスやクエリを含まない http(s):// オリジンを指定してください。',
          'OAuth 콜백 기본 도메인 형식이 올바르지 않습니다. 경로·쿼리·자격 증명이 없는 순수 http(s):// 주소를 입력해 주세요.'
        ),
    },
    {
      matchZh: /^生产环境 OAuth 回调基础域名必须使用 https:\/\/ 协议/,
      render: (_m, loc) =>
        pick(
          loc,
          '生产环境 OAuth 回调基础域名必须使用 https:// 协议',
          '正式環境 OAuth 回呼基礎網域必須使用 https:// 協定',
          'Production OAuth callback base origin must use https://.',
          '本番環境の OAuth コールバック基本ドメインには https:// が必要です。',
          '운영 환경의 OAuth 콜백 기본 도메인은 반드시 https:// 프로토콜을 사용해야 합니다.'
        ),
    },
    {
      matchZh: /^不能将平台 CNAME 接入域配置为 OAuth 回调地址/,
      render: (_m, loc) =>
        pick(
          loc,
          '不能将平台 CNAME 接入域配置为 OAuth 回调地址',
          '不能將平台 CNAME 接入網域設定為 OAuth 回呼網址',
          'The platform CNAME ingress domain cannot be configured as an OAuth callback origin.',
          'プラットフォームの CNAME 接続用ドメインは OAuth コールバック先に設定できません。',
          '플랫폼 CNAME 연결 도메인은 OAuth 콜백 주소로 설정할 수 없습니다.'
        ),
    },
    {
      matchZh: /^OAuth 回调基础域名必须是当前分站已授权激活的自有独立域名或专属二级域/,
      render: (_m, loc) =>
        pick(
          loc,
          'OAuth 回调基础域名必须是当前分站已授权激活的自有独立域名或专属二级域',
          'OAuth 回呼基礎網域必須是目前分站已授權啟用的自有獨立網域或專屬二級網域',
          'OAuth callback base origin must belong to an authorized active custom domain or dedicated subdomain of this storefront.',
          'OAuth コールバック基本ドメインは、このストアで承認・有効化された独自ドメインまたは専用サブドメインである必要があります。',
          'OAuth 콜백 기본 도메인은 현재 스토어에 승인·활성화된 독립 도메인 또는 전용 서브도메인이어야 합니다.'
        ),
    },
    {
      matchZh: /^主站 OAuth 回调基础域名(不能指向分站域名|必须命中平台主站白名单)/,
      render: (m, loc) =>
        m[1].includes('分站')
          ? pick(
              loc,
              '主站 OAuth 回调基础域名不能指向分站域名',
              '主站 OAuth 回呼基礎網域不能指向分站網域',
              'Main site OAuth callback base origin cannot point to a partner storefront domain.',
              'メインサイトの OAuth コールバック基本ドメインにパートナーストアのドメインは指定できません。',
              '메인 사이트 OAuth 콜백 기본 도메인은 파트너 스토어 도메인을 가리킬 수 없습니다.'
            )
          : pick(
              loc,
              '主站 OAuth 回调基础域名必须命中平台主站白名单',
              '主站 OAuth 回呼基礎網域必須命中平台主站白名單',
              'Main site OAuth callback base origin must match the platform main-hostname allowlist.',
              'メインサイトの OAuth コールバック基本ドメインはメインホスト許可リストに一致する必要があります。',
              '메인 사이트 OAuth 콜백 기본 도메인은 플랫폼 메인 도메인 허용 목록과 일치해야 합니다.'
            ),
    },
    {
      matchZh: /^当前站点关联的 OAuth 回调或回跳域名已失效、过期或不再归属本站/,
      render: (_m, loc) =>
        pick(
          loc,
          '当前站点关联的 OAuth 回调或回跳域名已失效、过期或不再归属本站，请重新配置后登录',
          '目前站點關聯的 OAuth 回呼或回跳網域已失效、過期或不再歸屬本站，請重新設定後登入',
          'The OAuth callback or return domain for this site has expired or is no longer bound to this storefront. Please reconfigure before signing in.',
          'このサイトの OAuth コールバックまたはリダイレクト先ドメインが失効・期限切れのため遮断されました。再設定後にログインしてください。',
          '현재 사이트에 연결된 OAuth 콜백 또는 복귀 도메인이 만료되었거나 소유권이 해제되었습니다. 재설정 후 로그인해 주세요.'
        ),
    },
    {
      matchZh: /^OAuth 回调(请求必须命中当前站点已配置的回调基础域名|域名与发起授权的站点域名不一致)/,
      render: (_m, loc) =>
        pick(
          loc,
          'OAuth 回调域名与站点授权配置不一致，已安全拦截',
          'OAuth 回呼網域與站點授權設定不一致，已安全攔截',
          'OAuth callback domain mismatch detected and blocked for tenant isolation.',
          'OAuth コールバックドメインが認可元サイトと一致しないため、安全のため遮断しました。',
          'OAuth 콜백 도메인이 인증을 시작한 사이트 설정과 일치하지 않아 안전하게 차단되었습니다.'
        ),
    },
    {
      matchZh: /^管理员账号仅支持密码与两步验证登录，不支持(绑定)?第三方快捷登录/,
      render: (_m, loc) =>
        pick(
          loc,
          '管理员账号仅支持密码与两步验证登录，不支持第三方快捷登录',
          '管理員帳號僅支援密碼與兩步驗證登入，不支援第三方快捷登入',
          'Administrator accounts require password and 2FA sign-in; third-party social login is disabled.',
          '管理者アカウントはパスワードと二段階認証のみ対応しており、外部ソーシャルログインは利用できません。',
          '관리자 계정은 비밀번호 및 2단계 인증 로그인만 지원하며 소셜 간편 로그인은 허용되지 않습니다.'
        ),
    },
    {
      matchZh: /^当前站点尚未启用该第三方登录渠道|^绑定第三方账号前请先登录|^第三方授权服务返回异常重定向/,
      render: (m, loc) =>
        m[0].startsWith('绑定')
          ? pick(
              loc,
              '绑定第三方账号前请先登录',
              '綁定第三方帳號前請先登入',
              'Please sign in before linking a third-party account.',
              '外部アカウントを連携する前にログインしてください。',
              '외부 계정을 연동하기 전에 먼저 로그인해 주세요.'
            )
          : m[0].startsWith('第三方')
            ? pick(
                loc,
                '第三方授权服务返回异常重定向，已安全拦截',
                '第三方授權服務回傳異常重新導向，已安全攔截',
                'Unexpected redirect from OAuth provider was blocked for security.',
                '外部認可プロバイダーからの異常なリダイレクトを安全のため遮断しました。',
                '외부 인증 제공자의 비정상 리디렉션이 감지되어 안전하게 차단되었습니다.'
              )
            : pick(
                loc,
                '当前站点尚未启用该第三方登录渠道或未完成密钥配置',
                '目前站點尚未啟用該第三方登入管道或未完成金鑰設定',
                'This social sign-in provider is not enabled or configured on this site.',
                'このサイトでは該当の外部ログインチャネルが有効化または設定されていません。',
                '현재 사이트에서 해당 소셜 로그인 채널이 활성화되지 않았거나 키 설정이 완료되지 않았습니다.'
              ),
    },
    {
      matchZh: /(Google|GitHub|QQ(?:\s*互联)?|微信).*?(授权令牌交换失败|用户信息失败|OpenID 失败)/,
      render: (m, loc) => {
        const p = mapOAuthProviderLabel(m[1], loc);
        return pick(
          loc,
          `${p} 第三方授权验证失败，请重试`,
          `${p} 第三方授權驗證失敗，請重試`,
          `Failed to verify ${p} authorization. Please try again.`,
          `${p} の外部認証に失敗しました。もう一度お試しください。`,
          `${p} 인증 확인에 실패했습니다. 다시 시도해 주세요.`
        );
      },
    },
    {
      matchZh: /^不可通过会员调账接口修改管理员账号余额/,
      render: (_m, loc) =>
        pick(
          loc,
          '不可通过会员调账接口修改管理员账号余额',
          '不可透過會員調帳介面修改管理員帳號餘額',
          'Administrator account balances cannot be modified through member balance adjustment.',
          '会員残高調整 API から管理者アカウントの残高は変更できません。',
          '회원 잔액 조정 인터페이스로 관리자 계정 잔액을 변경할 수 없습니다.'
        ),
    },
    {
      matchZh: /^不可通过会员管理接口强制下线管理员会话|^不可拉黑管理员账号|^不可删除管理员账号/,
      render: (m, loc) =>
        m[0].includes('下线')
          ? pick(
              loc,
              '不可通过会员管理接口强制下线管理员会话',
              '不可透過會員管理介面強制下線管理員工作階段',
              'Administrator sessions cannot be revoked through member management.',
              '会員管理インターフェースから管理者セッションを強制終了することはできません。',
              '회원 관리 인터페이스에서 관리자 세션을 강제 종료할 수 없습니다.'
            )
          : m[0].includes('拉黑')
            ? pick(
                loc,
                '不可拉黑管理员账号',
                '不可封鎖管理員帳號',
                'Administrator accounts cannot be blacklisted.',
                '管理者アカウントをブラックリストに登録することはできません。',
                '관리자 계정은 차단 목록에 추가할 수 없습니다.'
              )
            : pick(
                loc,
                '不可删除管理员账号',
                '不可刪除管理員帳號',
                'Administrator accounts cannot be deleted.',
                '管理者アカウントは削除できません。',
                '관리자 계정은 삭제할 수 없습니다.'
              ),
    },
    {
      matchZh: /^该会员(?:账户仍有未结余额|已开通代理分站|存在历史订单或资金流水).*不可(?:直接)?物理删除/,
      render: (_m, loc) =>
        pick(
          loc,
          '该会员存在余额、代理分站或历史资金流水，为保障财务对账守恒不可物理删除，请改用「拉黑」',
          '該會員存在餘額、代理分站或歷史資金流水，為保障財務對帳守恆不可物理刪除，請改用「封鎖」',
          'Cannot permanently delete a member with remaining balance, partner storefront, or ledger history. Blacklist the account instead.',
          '残高・パートナーストア・取引履歴がある会員は会計整合性保護のため物理削除できません。「ブラックリスト」をご利用ください。',
          '잔액, 파트너 스토어 또는 거래 내역이 있는 회원은 재무 무결성 보호를 위해 영구 삭제할 수 없습니다. 차단 기능을 사용해 주세요.'
        ),
    },
    {
      matchZh:
        /^调账失败，账户余额已变动或不足|^当前管理员账号尚未开启 2FA 两步验证|^2FA 状态已变更，请刷新后重试/,
      render: (m, loc) =>
        m[0].startsWith('调账')
          ? pick(
              loc,
              '调账失败，账户余额已变动或不足，请刷新后重试',
              '調帳失敗，帳戶餘額已變動或不足，請重新整理後重試',
              'Balance adjustment failed because the account balance changed or is insufficient. Refresh and retry.',
              '残高の変動または不足により調整に失敗しました。更新して再試行してください。',
              '계정 잔액이 변경되었거나 부족하여 조정에 실패했습니다. 새로고침 후 다시 시도해 주세요.'
            )
          : m[0].includes('尚未开启')
            ? pick(
                loc,
                '当前管理员账号尚未开启 2FA 两步验证',
                '目前管理員帳號尚未開啟 2FA 兩步驗證',
                'Two-factor authentication (2FA) is not enabled on this administrator account.',
                'この管理者アカウントでは 2FA（二段階認証）がまだ有効になっていません。',
                '현재 관리자 계정에 2FA 2단계 인증이 활성화되어 있지 않습니다.'
              )
            : pick(
                loc,
                '2FA 状态已变更，请刷新后重试',
                '2FA 狀態已變更，請重新整理後重試',
                '2FA status changed concurrently. Please refresh and try again.',
                '2FA の状態が変更されました。ページを更新して再試行してください。',
                '2FA 상태가 변경되었습니다. 새로고침 후 다시 시도해 주세요.'
              ),
    },
    {
      matchZh: /^两步验证连续错误已达上限，已临时锁定\s*(\d+)\s*秒$/,
      render: (m, loc) =>
        pick(
          loc,
          `两步验证连续错误已达上限，已临时锁定 ${m[1]} 秒`,
          `兩步驗證連續錯誤已達上限，已臨時鎖定 ${m[1]} 秒`,
          `Too many invalid 2FA attempts. Temporarily locked for ${m[1]} seconds.`,
          `2FA 認証の失敗回数が上限に達しました。${m[1]} 秒間ロックされます。`,
          `2FA 인증 실패 횟수가 한도를 초과했습니다. ${m[1]}초 동안 잠금 처리됩니다.`
        ),
    },
    {
      matchZh: /^TOTP 密钥格式非法或熵长度不足，请重新生成绑定密钥$/,
      render: (_m, loc) =>
        pick(
          loc,
          'TOTP 密钥格式非法或熵长度不足，请重新生成绑定密钥',
          'TOTP 金鑰格式非法或熵長度不足，請重新產生綁定金鑰',
          'Invalid TOTP secret format or insufficient entropy. Please generate a new binding secret.',
          'TOTP シークレットの形式が不正またはエントロピー不足です。新しい鍵を再生成してください。',
          'TOTP 비밀 키 형식이 잘못되었거나 엔트로피가 부족합니다. 새 키를 다시 생성해 주세요.'
        ),
    },
    {
      matchZh: /^已开启两步验证，请勿重复覆盖$/,
      render: (_m, loc) =>
        pick(
          loc,
          '已开启两步验证，请勿重复覆盖',
          '已開啟兩步驗證，請勿重複覆蓋',
          'Two-factor authentication is already enabled and cannot be overwritten.',
          '二段階認証はすでに有効化されているため上書きできません。',
          '2단계 인증이 이미 활성화되어 있어 덮어쓸 수 없습니다.'
        ),
    },
    {
      matchZh: /^当前动态验证码不正确，无法关闭 2FA$/,
      render: (_m, loc) =>
        pick(
          loc,
          '当前动态验证码不正确，无法关闭 2FA',
          '目前動態驗證碼不正確，無法關閉 2FA',
          'Invalid verification code. Unable to disable 2FA.',
          '認証コードが正しくないため 2FA を無効化できません。',
          '인증 코드가 올바르지 않아 2FA를 비활성화할 수 없습니다.'
        ),
    },
    {
      matchZh: /^管理员账号不存在$/,
      render: (_m, loc) =>
        pick(
          loc,
          '管理员账号不存在',
          '管理員帳號不存在',
          'Administrator account not found.',
          '管理者アカウントが見つかりません。',
          '관리자 계정을 찾을 수 없습니다.'
        ),
    },
    {
      matchZh: /^当前网络 IP 已被列入平台安全黑名单，禁止(?:发起|执行|完成)(?:密码重置|登录或注册|登录)$/,
      render: (_m, loc) =>
        pick(
          loc,
          '当前网络 IP 已被列入平台安全黑名单，禁止执行此操作',
          '目前網路 IP 已被列入平台安全黑名單，禁止執行此操作',
          'Your current IP address is blocked by platform security policy.',
          '現在の IP アドレスはセキュリティブラックリストに登録されているため操作できません。',
          '현재 네트워크 IP가 플랫폼 보안 차단 목록에 등록되어 이 작업을 수행할 수 없습니다.'
        ),
    },
    {
      matchZh:
        /^(?:该账号已被(?:列入平台黑名单，禁止重置密码|限制访问，禁止重置密码|平台拉黑限制登录)|该邮箱已被列入平台黑名单，禁止登录)$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该账号或邮箱已被列入平台安全黑名单，限制访问',
          '該帳號或信箱已被列入平台安全黑名單，限制存取',
          'This account or email is restricted by platform security policy.',
          'このアカウントまたはメールアドレスはセキュリティ制限により利用できません。',
          '해당 계정 또는 이메일은 플랫폼 보안 정책에 의해 접근이 제한되었습니다.'
        ),
    },
    {
      matchZh: /^验证码不正确，请核对后重试$/,
      render: (_m, loc) =>
        pick(
          loc,
          '验证码不正确，请核对后重试',
          '驗證碼不正確，請核對後重試',
          'Incorrect verification code. Please check and try again.',
          '確認コードが正しくありません。ご確認のうえ再試行してください。',
          '인증 코드가 올바르지 않습니다. 확인 후 다시 시도해 주세요.'
        ),
    },
    {
      matchZh: /^该验证码已被使用，请重新获取$/,
      render: (_m, loc) =>
        pick(
          loc,
          '该验证码已被使用，请重新获取',
          '該驗證碼已被使用，請重新取得',
          'This verification code has already been used. Please request a new one.',
          'この確認コードは使用済みです。新しいコードを取得してください。',
          '이미 사용된 인증 코드입니다. 새 코드를 다시 발급받아 주세요.'
        ),
    },
    {
      matchZh: /^请先登录后再修改密码$/,
      render: (_m, loc) =>
        pick(
          loc,
          '请先登录后再修改密码',
          '請先登入後再修改密碼',
          'Please sign in before changing your password.',
          'パスワードを変更するには先にログインしてください。',
          '비밀번호를 변경하려면 먼저 로그인해 주세요.'
        ),
    },
    {
      matchZh: /^当前密码输入不正确$/,
      render: (_m, loc) =>
        pick(
          loc,
          '当前密码输入不正确',
          '目前密碼輸入不正確',
          'Current password is incorrect.',
          '現在のパスワードが正しくありません。',
          '현재 비밀번호가 올바르지 않습니다.'
        ),
    },
    {
      matchZh: /^不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码$/,
      render: (_m, loc) =>
        pick(
          loc,
          '不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码',
          '不可透過會員代重設介面修改管理員密碼，請使用個人改密介面驗證目前密碼',
          'Administrator passwords cannot be reset via the member reset endpoint. Use personal password change instead.',
          '管理者パスワードは会員リセット API では変更できません。個人のパスワード変更画面をご利用ください。',
          '관리자 비밀번호는 회원 재설정 API로 변경할 수 없습니다. 개인 비밀번호 변경을 이용해 주세요.'
        ),
    },
  ];
}
