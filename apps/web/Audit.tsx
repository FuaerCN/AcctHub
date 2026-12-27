import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { Export } from './Export';
import type { Props } from './fields';
import { api, issue } from './shop';

const groups = [
  'all',
  'member',
  'config',
  'branch',
  'catalog',
  'commission',
  'payout',
  'refund',
  'stock',
  'alert',
];
const actions = [
  'freeze',
  'resume',
  'revoke',
  'credit',
  'debit',
  'grant',
  'resale',
  'referral',
  'pause',
  'resumeTrade',
  'article',
  'hideArticle',
  'open',
  'brand',
  'edit',
  'publish',
  'hide',
  'locale',
  'create',
  'update',
  'import',
  'replace',
  'settle',
  'clawback',
  'offset',
  'withdraw',
  'approve',
  'reject',
  'pay',
  'refund',
  'reverse',
  'hold',
  'returned',
  'release',
  'issues',
];
const labels = {
  'zh-CN': [
    '操作审计|起始日|截止日（含）|操作人、对象或业务 UUID|加载更多|导出已加载记录|暂无记录|按 UTC 查询，最多 366 天。详情显示库存变化、费率或异常总数，异常只列出部分业务编号。|类别|操作|操作人|对象|业务编号|金额（分）|详情|异常样本',
    '全部|会员|业务配置|分店|上架|佣金|提现|退款|库存|对账异常',
    '冻结|恢复|撤销会话|调增|调减|授予代理|分销折扣|推荐比例|暂停交易|恢复交易|发布文章|撤下文章|开通分店|品牌设置|编辑商品|上架|下架|翻译审核|创建商品|更新商品|采购入库|质保换货|佣金结算|退佣应收|抵扣|提现申请|批准|拒绝|打款|钱包退款|撤销订单|冻结退款|原路退回|解除冻结|对账异常',
  ],
  'zh-TW': [
    '操作稽核|起始日|截止日（含）|操作人、對象或業務 UUID|載入更多|匯出已載入記錄|尚無記錄|按 UTC 查詢，最多 366 天。詳情顯示庫存變化、費率或異常總數，異常只列出部分業務編號。|類別|操作|操作人|對象|業務編號|金額（分）|詳情|異常樣本',
    '全部|會員|業務設定|分店|上架|佣金|提領|退款|庫存|對帳異常',
    '凍結|恢復|撤銷工作階段|調增|調減|授予代理|分銷折扣|推薦比例|暫停交易|恢復交易|發布文章|撤下文章|開通分店|品牌設定|編輯商品|上架|下架|翻譯審核|建立商品|更新商品|採購入庫|保固換貨|佣金結算|退佣應收|抵扣|提領申請|核准|拒絕|匯款|錢包退款|撤銷訂單|凍結退款|原路退回|解除凍結|對帳異常',
  ],
  en: [
    'Audit history|Start|End (inclusive)|Actor, target or transaction UUID|Load more|Export loaded records|No records|Up to 366 UTC days. Details show stock changes, rates or issue counts. Only sample IDs are shown for discrepancies.|Category|Action|Actor|Target|Reference|Amount (fen)|Details|Sample IDs',
    'All|Members|Settings|Branches|Listings|Commissions|Withdrawals|Refunds|Stock|Discrepancies',
    'Freeze|Resume|Revoke sessions|Credit|Debit|Grant agent|Reseller discount|Referral rate|Pause trading|Resume trading|Publish article|Hide article|Open branch|Brand settings|Edit listing|Publish|Unpublish|Review translation|Create product|Update product|Import stock|Replace|Settle commission|Clawback|Offset|Request payout|Approve|Reject|Pay|Wallet refund|Reverse order|Hold refund|Refund to source|Release hold|Discrepancies',
  ],
  ja: [
    '操作履歴|開始日|終了日（含む）|操作人・対象・取引 UUID|さらに表示|表示済みの記録を出力|記録なし|UTC で最大366日間。詳細には在庫の変化、料率または異常件数を表示します。異常 ID は一部のみです。|分類|操作|操作人|対象|取引番号|金額（分）|詳細|異常例',
    'すべて|会員|設定|支店|掲載|報酬|出金|返金|在庫|照合異常',
    '凍結|復帰|セッション取消|増額|減額|代理店付与|卸売割引|紹介率|取引停止|取引再開|記事公開|記事非公開|支店開設|ブランド設定|商品編集|公開|非公開|翻訳審査|商品作成|商品更新|入庫|保証交換|報酬精算|報酬返還請求|相殺|出金申請|承認|拒否|送金|ウォレット返金|注文取消|返金保留|元の決済へ返金|保留解除|照合異常',
  ],
  ko: [
    '감사 기록|시작일|종료일 포함|담당자, 대상 또는 거래 UUID|더 보기|불러온 기록 내보내기|기록 없음|UTC 기준 최대 366일. 상세 정보는 재고 변화, 요율 또는 이상 건수를 표시합니다. 이상 ID는 일부만 표시됩니다.|분류|작업|담당자|대상|거래 번호|금액(펀)|상세|이상 사례',
    '전체|회원|설정|지점|게시|수수료|출금|환불|재고|대사 오류',
    '정지|복구|세션 해지|증액|감액|대리점 승인|재판매 할인|추천 요율|거래 정지|거래 재개|게시글 공개|게시글 숨김|지점 개설|브랜드 설정|상품 편집|공개|숨김|번역 검토|상품 생성|상품 수정|입고|보증 교환|수수료 정산|수수료 환수|상계|출금 요청|승인|거절|지급|지갑 환불|주문 취소|환불 보류|결제 수단 환불|보류 해제|대사 오류',
  ],
};
const page = z.object({
  items: z.array(
    z.object({
      at: z.string(),
      key: z.string(),
      category: z.string(),
      action: z.string(),
      actor: z.uuid().nullable(),
      target: z.uuid().nullable(),
      ref: z.string(),
      cents: z.string().nullable(),
      detail: z.string().nullable(),
      samples: z.array(z.uuid()),
    })
  ),
  next: z.string().nullable(),
});
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export function auditCsv(rows: string[][]) {
  return rows
    .map((row) =>
      row
        .map((value) => {
          const clean = value.replace(/[\r\n\t]/g, ' ');
          return `"${/^\s*[=+@＝＋＠－-]/u.test(clean) ? "'" : ''}${clean.replaceAll('"', '""')}"`;
        })
        .join(',')
    )
    .join('\r\n');
}
function download(name: string, rows: string[][]) {
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(new Blob(['\uFEFF', auditCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
export function Audit({ session, t, lang }: Props & { lang: string }) {
  const [head, categories, names] = (labels[lang as keyof typeof labels] ?? labels.en).map((s) =>
    s.split('|')
  );
  const extra: Record<string, string[]> = {
    'zh-CN': [
      '读取',
      '申请导出',
      '轮换密钥',
      '履约限制',
      '采购额度',
      '等级设置',
      '代理升级',
      '消费金比例',
      '期间核对',
      '提交打款',
      '打款失败',
    ],
    'zh-TW': [
      '讀取',
      '申請匯出',
      '輪替金鑰',
      '交付限制',
      '採購額度',
      '等級設定',
      '代理升級',
      '消費金比例',
      '期間核對',
      '提交付款',
      '付款失敗',
    ],
    en: [
      'Read',
      'Export request',
      'Key rotation',
      'Delivery limits',
      'Budget',
      'Tier settings',
      'Upgrade',
      'Credit rate',
      'Period check',
      'Payout submitted',
      'Payout failed',
    ],
    ja: [
      '閲覧',
      '出力申請',
      '鍵更新',
      '配布制限',
      '仕入予算',
      'ランク設定',
      '昇格',
      '還元率',
      '期間照合',
      '振込依頼',
      '振込失敗',
    ],
    ko: [
      '조회',
      '내보내기 요청',
      '키 교체',
      '발급 한도',
      '구매 예산',
      '등급 설정',
      '승급',
      '적립률',
      '기간 대조',
      '지급 요청',
      '지급 실패',
    ],
  };
  const extraNames = extra[lang] ?? extra.en;
  const [title, start, end, find, more, save, empty, note, ...headers] = head;
  const [from, setFrom] = useState(() => date(Date.now() - 29 * 86400000)),
    [until, setUntil] = useState(() => date(Date.now()));
  const [group, setGroup] = useState('all'),
    [id, setId] = useState(''),
    [open, setOpen] = useState(false);
  const valid =
    from.length === 10 &&
    until.length === 10 &&
    until < '9999-12-31' &&
    from <= until &&
    Date.parse(until) - Date.parse(from) < 366 * 86400000 &&
    (!id || z.uuid().safeParse(id).success);
  const query = useInfiniteQuery({
    queryKey: ['audit', group, from, until, id],
    enabled: open && valid,
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ from, to: date(Date.parse(until) + 86400000), group });
      if (id) params.set('id', id);
      if (pageParam) params.set('before', pageParam);
      return api(page, session, `/audit?${params}`, { signal });
    },
    getNextPageParam: (data) => data.next,
    retry: false,
  });
  const rows =
    query.data?.pages.flatMap((p) =>
      p.items.map((r) => [
        r.at,
        categories[groups.indexOf(r.category)] ?? r.category,
        names[actions.indexOf(r.action)] ??
          extraNames[
            [
              'read',
              'export',
              'rotate',
              'limit',
              'budget',
              'tier',
              'upgrade',
              'creditRate',
              'period',
              'dispatch',
              'dispatchFailed',
            ].indexOf(r.action)
          ] ??
          r.action,
        r.actor ?? '',
        r.target ?? '',
        r.ref,
        r.cents ?? '',
        r.detail ?? '',
        r.samples.join(' '),
      ])
    ) ?? [];
  const header = ['UTC', ...headers];
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      <p>{note}</p>
      <div className="inline">
        <label>
          {start}
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          {end}
          <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
        </label>
        <label>
          {headers[0]}
          <select value={group} onChange={(e) => setGroup(e.target.value)}>
            {groups.map((k, i) => (
              <option key={k} value={k}>
                {categories[i]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {find}
          <input value={id} maxLength={36} onChange={(e) => setId(e.target.value.trim())} />
        </label>
        <button type="button" disabled={!valid || query.isFetching} onClick={() => query.refetch()}>
          {t.refresh}
        </button>
      </div>
      {!valid ? (
        <p role="alert">{t.INVALID}</p>
      ) : query.error ? (
        <p role="alert">{t[issue(query.error)]}</p>
      ) : !query.data ? (
        <p>{t.busy}</p>
      ) : !rows.length ? (
        <p>{empty}</p>
      ) : (
        <>
          <Export
            session={session}
            t={t}
            area="audit"
            count={rows.length}
            label={`${save} CSV (${rows.length})`}
            disabled={query.isFetching}
            save={() => download(`audit-${from}-${until}.csv`, [header, ...rows])}
          />
          <div style={{ overflow: 'auto', maxHeight: '28rem' }}>
            <table style={{ borderSpacing: '1em 0.5em', whiteSpace: 'nowrap' }}>
              <thead>
                <tr>
                  {header.map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={JSON.stringify(r)}>
                    {r.map((value, i) => (
                      <td
                        key={header[i]}
                        style={{ maxWidth: '24rem', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                      >
                        {value || '—'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {query.hasNextPage && (
            <button type="button" disabled={query.isFetching} onClick={() => query.fetchNextPage()}>
              {more}
            </button>
          )}
        </>
      )}
    </details>
  );
}
