import type { AdminUpstreamDrawerDict } from './zh-CN';

/** 上游货源连接器配置抽屉与适配器常量（English） */
export const adminUpstreamDrawerEn: AdminUpstreamDrawerDict = {
  adapterMockLabel: __ACCTHUB_SANDBOX__ ? 'Built-in Full-Flow Sandbox Adapter' : '',
  adapterMockShort: __ACCTHUB_SANDBOX__ ? 'Sandbox' : '',
  adapterMockDesc: __ACCTHUB_SANDBOX__
    ? 'Zero external dependencies to test multi-spec sync, instant card delivery, balance deduction, failover, async webhooks, and timeout polling.'
    : '',

  adapterAcgLabel: 'AcgFaka Standard Protocol',
  adapterAcgShort: 'AcgFaka',
  adapterAcgDesc:
    'Built-in AppId + Secret lexicographical MD5 signature for products, balance, order creation, polling, and async callbacks.',

  adapterDujiaokaLabel: 'Dujiaoka / Caihong Compatible Protocol',
  adapterDujiaokaShort: 'Dujiaoka',
  adapterDujiaokaDesc:
    'Natively supports gd_name / actual_price / in_stock / goods_id and standard procurement & order polling endpoints.',

  adapterAccthubLabel: 'AcctHub Homomorphic B2B Link (v1)',
  adapterAccthubShort: 'AcctHub B2B',
  adapterAccthubDesc:
    'Connects directly to another AcctHub /api/v1/reseller/* to sync wholesale multi-specs, balance, and instant card delivery.',

  adapterGenericLabel: 'Visual Custom HTTP / Signature Adapter',
  adapterGenericShort: 'Custom HTTP',
  adapterGenericDesc:
    'Configure JSON field paths, auth signing, body templates, and response card extraction paths for any supplier.',

  authHeaderLabel: 'HTTP Header Key (Bearer / X-API-Key)',
  authHeaderHint: 'Most common: carry API Key in request headers',
  authAcgLabel: 'AppId + Secret ASCII MD5 Sign (AcgFaka)',
  authAcgHint: 'Auto-appends timestamp/nonce and computes ASCII-sorted MD5 sign',
  authHmacLabel: 'AppId + Secret HMAC-SHA256 Sign',
  authHmacHint: 'Computes HMAC-SHA256 over sorted parameter string using Secret',
  authQueryLabel: 'URL Query Parameter Key',
  authQueryHint: 'Automatically appends API Key to query string (e.g. ?api_key=xxx)',
  authBodyLabel: 'POST Body Credentials (app_id / api_key / api_secret)',
  authBodyHint: 'For suppliers expecting auth credentials inside the POST body',

  presetMockLabel: __ACCTHUB_SANDBOX__ ? 'Sandbox Template (data.items)' : '',
  presetListLabel: 'Standard List (data.list)',
  presetRootLabel: 'Flat Root Array',

  errNoName: 'Please enter a source name',
  errNoUrl: 'Please enter the upstream catalog API URL',
  errInvalidBodyTpl: 'Custom order JSON template is invalid. Check quotes and commas.',
  savedAndSyncToast: 'Config encrypted & saved · {msg}',
  createdToast: 'Added upstream source "{name}" (keys AES-256 encrypted)',
  updatedToast: 'Updated upstream source "{name}"',
  saveFailedFallback: 'Failed to save upstream config',
  tabConnection: '1. Connection · Auth & Relay',
  tabProtocol: '2. Order · Poll & Webhook',
  tabFilters: '3. Import Filters',
  tabPricing: '4. Pricing & Risk Alerts',
  drawerTitleNew: 'New Upstream Adapter',
  drawerTitleEdit: 'Config Source · {name}',
  cancelBtn: 'Cancel',
  savingBtn: 'Saving...',
  saveOnlyBtn: 'Save Config Only',
  saveSyncingBtn: 'Saving & Syncing...',
  saveSyncBtn: 'Save & Sync Now',

  connNameLabel: 'Source Name *',
  connNamePh: 'e.g., Primary AcgFaka Hub / Global Stock API',
  connAdapterLabel: 'Protocol Adapter Type',
  connAuthLabel: 'Auth & Signing Mode',
  connBaseUrlLabel: 'Catalog Fetch API URL',
  connAppIdLabel: 'AppId / Merchant ID (Optional)',
  connAppIdPh: 'e.g. 10086',
  connApiKeyLabel: 'API Key / Token (AES-256 Encrypted)',
  connApiKeySavedPh: 'Encrypted ({masked}), leave blank to keep',
  connApiKeyEmptyPh: 'Enter upstream API Key',
  connApiSecretLabel: 'AppSecret / Signing Secret (Encrypted)',
  connApiSecretSavedPh: 'Encrypted ({masked}), leave blank to keep',
  connApiSecretEmptyPh: 'AcgFaka / HMAC signing secret',
  connHeaderLabel: 'Header Name & Prefix',
  connRelayTitle: 'Fixed-IP HTTP Relay Proxy (Optional · Bypass IP Whitelists)',
  connRelayDesc:
    'Cloudflare Workers egress IPs are dynamic. If a supplier requires whitelisted static IPs, provide your cloud relay URL to route catalog/order/poll requests.',
  connRelayUrlPh: 'https://relay.yourdomain.com/forward (blank = direct)',
  connRelayTokenSavedPh: 'Relay token saved (blank to keep)',
  connRelayTokenEmptyPh: 'X-Relay-Token secret (optional)',
  connSandboxTitle: __ACCTHUB_SANDBOX__ ? 'Sandbox Simulation Mode (For Failover Drills)' : '',
  connSandboxNormal: __ACCTHUB_SANDBOX__ ? 'Normal: instant sync delivery & sandbox balance deduction' : '',
  connSandboxFail: __ACCTHUB_SANDBOX__
    ? 'Simulate Failure: explicit reject/OOS (tests failover & exception queue)'
    : '',
  connSandboxAsync: __ACCTHUB_SANDBOX__
    ? 'Simulate Async: order returns pending (tests webhook & polling)'
    : '',
  connSandboxTimeout: __ACCTHUB_SANDBOX__
    ? 'Simulate Timeout: gateway 504 unknown (tests idempotent lock & poll recovery)'
    : '',

  protoOrderUrlLabel: 'Order Create API URL (blank = auto-derive)',
  protoQueryUrlLabel: 'Order Poll API URL (timeout/async recovery)',
  protoBalUrlLabel: 'Account Balance API URL',
  protoWebhookLabel: 'Webhook Signing Secret (Encrypted)',
  protoWebhookSavedPh: 'Saved (leave blank to keep)',
  protoWebhookEmptyPh: 'Blank reuses AppSecret/API Key',
  protoMappingTitle: 'Catalog JSON Field Mapping (generic_json only)',
  fieldListPath: 'List Path',
  fieldId: 'ID Field',
  fieldTitle: 'Title Field',
  fieldPrice: 'Cost Field',
  fieldStock: 'Stock Field',
  fieldStatus: 'Status Field',
  fieldSpecs: 'Specs Field',
  fieldDesc: 'Description Field',
  protoRespTitle: 'Order Response Paths & Custom Body Template (Optional)',
  respOrderNoPath: 'Upstream Order No. Path (data.trade_no)',
  respCardsPath: 'Cards Array Path (data.cards)',
  respCostPath: 'Actual Cost Path (data.amount)',
  respBalancePath: 'Balance Path (data.balance)',
  respStatusPath: 'Order Status Path (data.status)',
  respErrorPath: 'Error Message Path (msg)',
  protoBodyTplHintPrefix: 'Custom JSON Body Template (optional, vars: ',
  protoBodyTplHintSuffix: ')',

  filterIncludeLabel: 'Whitelist Keywords (blank = allow all)',
  filterIncludePh: 'Press Enter to add keywords (comma-separated)',
  addBtn: 'Add',
  filterExcludeLabel: 'Blacklist Keywords (auto-skip matches)',
  filterExcludePh: 'e.g., test, internal_disabled',
  filterMinCostLabel: 'Min Cost ¥ (0 = no limit)',
  filterMaxCostLabel: 'Max Cost ¥ (0 = no limit)',

  pricingMarkupPctLabel: 'Markup (%)',
  pricingMarkupFixedLabel: 'Fixed Markup (¥)',
  pricingRoundingLabel: 'Price Rounding',
  pricingRoundPoint9: 'Charm Pricing (.9)',
  pricingRoundInteger: 'Ceil to Integer',
  pricingRoundNone: 'Exact Cents',
  pricingSpikeGuardLabel: 'Price Spike Breaker (%)',
  pricingLowBalLabel: 'Low Balance Alert (¥)',
  pricingDefaultCatLabel: 'Default Category',
  pricingOosActionLabel: 'Out-of-Stock Policy',
  pricingOosMarkSoldOut: 'Mark Sold Out (keep page)',
  pricingOosUnpublish: 'Auto-Unpublish when no backup',
  pricingSyncIntervalLabel: 'Cron Sync Interval (min)',
  pricingStatusLabel: 'Status',
  pricingStatusActive: 'Active',
  pricingStatusDisabled: 'Disabled',
  pricingAgentGuardStrong: 'Multi-tier Agent Margin Guard Active:',
  pricingAgentGuardDesc:
    'Unlocked items automatically ensure retail prices cover the lowest agent floor; locked items trip the circuit breaker and send Telegram/Webhook alerts if cost breaches agent floor.',
  pricingAutoSyncLabel: 'Enable Cron scheduled catalog & balance sync',
  pricingAutoRepublishLabel: 'Auto-relist when upstream restocks',
};
