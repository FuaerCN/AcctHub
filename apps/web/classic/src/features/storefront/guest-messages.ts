import type { SupportedLocale } from '../../i18n';

const messages = {
  'zh-CN': {
    email: '无需注册。本设备会保存查单凭据，使用公共设备时请妥善保管。',
    password: '选填，8 至 128 位，请勿使用账号密码',
    policy: '请勿填写密码、验证码或密钥。',
    unavailablePrice: '当前价格或优惠组合不可用，请调整优惠或刷新商品后重试。',
    invalid: '请检查购买信息后重试。',
    reload: '重新加载购买信息',
    storage: '请允许浏览器存储查单凭据后重试。',
    pending: '未能确认支付状态，请先查单再重试。',
  },
  'zh-TW': {
    email: '無需註冊。本裝置會儲存查單憑據，使用公共裝置時請妥善保管。',
    password: '選填，8 至 128 位，請勿使用帳號密碼',
    policy: '請勿填寫密碼、驗證碼或金鑰。',
    unavailablePrice: '目前價格或優惠組合無法使用，請調整優惠或重新整理商品後再試。',
    invalid: '請檢查購買資訊後重試。',
    reload: '重新載入購買資訊',
    storage: '請允許瀏覽器儲存查單憑據後重試。',
    pending: '未能確認付款狀態，請先查單再重試。',
  },
  en: {
    email: 'No account needed. Order access is saved on this device. Take care on shared devices.',
    password: 'Optional, 8–128 characters. Do not reuse your account password.',
    policy: 'Never enter passwords, one-time codes or keys.',
    unavailablePrice:
      'This price or discount combination is unavailable. Adjust your discounts or refresh the product and try again.',
    invalid: 'Check your purchase details and try again.',
    reload: 'Reload purchase details',
    storage: 'Allow browser storage for order access and try again.',
    pending: 'Payment status is unknown. Check your orders before retrying.',
  },
  ja: {
    email: '会員登録は不要です。この端末に注文照会用の情報を保存します。共有端末ではご注意ください。',
    password: '任意、8～128文字。アカウントのパスワードは使わないでください。',
    policy: 'パスワード、認証コード、鍵を入力しないでください。',
    unavailablePrice:
      '現在の価格または割引の組み合わせは利用できません。割引を変更するか、商品を再読み込みしてください。',
    invalid: '購入情報を確認して再試行してください。',
    reload: '購入情報を再読み込み',
    storage: 'ブラウザで注文照会情報の保存を許可して再試行してください。',
    pending: '決済状況を確認できません。再試行前に注文を確認してください。',
  },
  ko: {
    email: '가입 없이 구매할 수 있습니다. 주문 조회 정보가 이 기기에 저장되므로 공용 기기에서는 주의하세요.',
    password: '선택 사항, 8~128자. 계정 비밀번호를 사용하지 마세요.',
    policy: '비밀번호, 인증번호, 키를 입력하지 마세요.',
    unavailablePrice:
      '현재 가격 또는 할인 조합을 사용할 수 없습니다. 할인을 변경하거나 상품을 새로고침하세요.',
    invalid: '구매 정보를 확인하고 다시 시도하세요.',
    reload: '구매 정보 새로 고침',
    storage: '주문 조회 정보를 저장할 수 있도록 브라우저 저장소를 허용한 후 다시 시도하세요.',
    pending: '결제 상태를 확인할 수 없습니다. 다시 시도하기 전에 주문을 확인하세요.',
  },
};
export function guestMessages(locale: SupportedLocale) {
  return messages[locale];
}
