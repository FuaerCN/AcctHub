const rows = {
  'zh-CN': [
    '邀请注册',
    '已邀请',
    '通过邀请注册将记录邀请人，代理邀请可能产生佣金。',
    '取消邀请',
    '仅代理可获得新邀请订单的毛利分成，设为 0 关闭新绑定。',
    '仅记录邀请人数，无分成。',
  ],
  'zh-TW': [
    '邀請註冊',
    '已邀請',
    '透過邀請註冊將記錄邀請人，代理邀請可能產生佣金。',
    '取消邀請',
    '僅代理可獲得新邀請訂單的毛利分成，設為 0 關閉新綁定。',
    '僅記錄邀請人數，無分成。',
  ],
  en: [
    'Invite friends',
    'Signups',
    'Registration records your inviter. Agents may earn commission.',
    'Remove invite',
    'Only agents earn a share of gross profit on new referrals. Set 0 to disable new links to agents.',
    'Signups are counted without commission.',
  ],
  ja: [
    '登録の招待',
    '登録数',
    '招待者が記録され、代理店に報酬が発生する場合があります。',
    '招待を解除',
    '新規紹介の粗利を分配するのは代理店のみです。0で新規連携を停止します。',
    '登録数のみ。報酬はありません。',
  ],
  ko: [
    '가입 초대',
    '가입 수',
    '초대한 사람이 기록되며 대리점에 수수료가 지급될 수 있습니다.',
    '초대 해제',
    '대리점만 신규 추천의 매출총이익을 배분받습니다. 0으로 설정하면 신규 연결이 중단됩니다.',
    '가입 수만 기록되며 수수료는 없습니다.',
  ],
};
export function referralText(lang: string) {
  const [title, count, invited, remove, hint, none] = rows[lang as keyof typeof rows] ?? rows.en;
  return { title, count, invited, remove, hint, none };
}
