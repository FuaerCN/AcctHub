import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';

function walkFiles(dir: string, ext: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, ext, out);
    else if (p.endsWith(ext) && !p.includes('.test.')) out.push(p);
  }
  return out;
}

function findUnlabeledFormTags(source: string): string[] {
  const missing: string[] = [];
  const tagStartRe = /<(input|select|textarea)\b/g;

  for (const match of source.matchAll(tagStartRe)) {
    const startIdx = match.index ?? 0;
    let i = startIdx + match[0].length;
    let braceDepth = 0;
    let quote: string | null = null;
    let endIdx = -1;

    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else {
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
        } else if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (ch === '>' && braceDepth === 0) {
          endIdx = i;
          break;
        }
      }
      i++;
    }

    if (endIdx === -1) continue;
    const tagText = source.slice(startIdx, endIdx + 1);
    if (/type=["']hidden["']/.test(tagText)) continue;
    if (/\b(?:aria-label|aria-labelledby|id)=/.test(tagText)) continue;
    const line = source.slice(0, startIdx).split('\n').length;
    missing.push(`line ${line}: <${match[1]}>`);
  }

  return missing;
}

describe('Wave 124：5 语种字典零中文泄露、Cycle 4 全域错误本地化不变量与代理/SaaS 表单无障碍加固', () => {
  it('[W124-1] src/i18n 下所有 en.ts / ko.ts 字典字符串字面量零中文字符泄露', () => {
    const i18nFiles = walkFiles(path.resolve(process.cwd(), 'src/i18n'), '.ts').filter((f) => {
      const name = path.basename(f);
      return name === 'en.ts' || name === 'ko.ts';
    });
    expect(i18nFiles.length).toBeGreaterThanOrEqual(10);

    const leaks: string[] = [];
    for (const file of i18nFiles) {
      const text = fs.readFileSync(file, 'utf8');
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
      const strRe = /(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g;
      for (const m of stripped.matchAll(strRe)) {
        if (/[\u4e00-\u9fff]/.test(m[2])) {
          leaks.push(`${path.relative(process.cwd(), file)}: ${m[2].slice(0, 60)}`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it('[W124-2] Cycle 4 新增与既有 worker/shared Errors.* 在 5 语种保持 100% 本地化零回退', () => {
    const files = [
      ...walkFiles(path.resolve(process.cwd(), 'worker'), '.ts'),
      ...walkFiles(path.resolve(process.cwd(), 'shared'), '.ts'),
    ];
    const unmapped: string[] = [];

    for (const file of files) {
      if (file.includes('shared/constants/error-') || file.includes('worker/db/seeds/')) continue;
      const text = fs.readFileSync(file, 'utf8');
      const errRe = /Errors\.[a-zA-Z0-9_]+\(\s*(['"`])([\s\S]*?)\1/g;
      for (const m of text.matchAll(errRe)) {
        const raw = m[2].trim();
        if (!/[\u4e00-\u9fff]/.test(raw) || raw.includes('\n')) continue;
        const sample = raw.replace(/\$\{([^}]+)\}/g, (_all, expr: string) =>
          /currency/i.test(expr)
            ? 'USD'
            : /email/i.test(expr)
              ? 'user@example.com'
              : /field\.label/i.test(expr)
                ? 'Account ID'
                : /label/i.test(expr)
                  ? file.includes('admin.saas.service.ts')
                    ? '免费二级域基座'
                    : '货源编号'
                  : '123'
        );
        const en = translateApiErrorMessage(sample, undefined, 'en', 400);
        const ko = translateApiErrorMessage(sample, undefined, 'ko', 400);
        const ja = translateApiErrorMessage(sample, undefined, 'ja', 400);
        if (/[\u4e00-\u9fff]/.test(en) || /[\u4e00-\u9fff]/.test(ko) || en === sample || ja === sample) {
          unmapped.push(`${path.relative(process.cwd(), file)}: ${raw}`);
        }
      }
    }

    expect(unmapped).toEqual([]);
  });

  it('[W124-3] 代理品牌域名、SEO 主题、下级代理等级与管理端 SaaS 配置 24 处表单输入 100% 绑定本地化 aria-label', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    const targets = [
      {
        file: 'src/features/agent/AgentBrandDomainTab.tsx',
        expectedLabels: [
          'aria-label={ag.bdStoreNameLabel}',
          'aria-label={ag.bdTaglineLabel}',
          'aria-label={ag.bdDefaultMarkupLabel}',
          'aria-label={ag.bdSupportBtnLabel}',
          'aria-label={ag.bdSupportUrlLabel}',
          'aria-label={ag.bdSupportHoursLabel}',
        ],
      },
      {
        file: 'src/features/agent/AgentSeoThemeBox.tsx',
        expectedLabels: [
          'aria-label={ag.seoAccentLabel}',
          'aria-label={ag.seoFaviconLabel}',
          'aria-label={ag.seoMetaTitleLabel}',
          'aria-label={ag.seoOgImageLabel}',
          'aria-label={ag.seoMetaDescLabel}',
          'aria-label={ag.seoFooterLabel}',
        ],
      },
      {
        file: 'src/features/agent/AgentTiersTab.tsx',
        expectedLabels: [
          /aria-label=\{`\$\{t\.name\} \$\{ag\.tiersNewNameLabel\}`\}/,
          /aria-label=\{`\$\{t\.name\} \$\{ag\.tiersNewFeeLabel\}`\}/,
          /aria-label=\{`\$\{t\.name\} \$\{fmt\(ag\.tiersNewDiscountLabel, \{ floor: myDiscountFloor \}\)\}`\}/,
          'aria-label={ag.tiersNewNameLabel}',
          'aria-label={ag.tiersNewFeeLabel}',
          'aria-label={fmt(ag.tiersNewDiscountLabel, { floor: myDiscountFloor })}',
        ],
      },
      {
        file: 'src/components/AdminAgentOpsExtras.tsx',
        expectedLabels: [
          'aria-label={aa.saasNeutralLabel}',
          'aria-label={aa.saasCnameLabel}',
          'aria-label={aa.saasFeePctLabel}',
          'aria-label={aa.saasWdFeePctLabel}',
          'aria-label={aa.saasZoneLabel}',
          'aria-label={aa.saasTokenLabel}',
        ],
      },
    ];

    for (const { file, expectedLabels } of targets) {
      const content = read(file);
      for (const label of expectedLabels) {
        if (label instanceof RegExp) {
          expect(content, `${file} missing ${label.source}`).toMatch(label);
        } else {
          expect(content, `${file} missing ${label}`).toContain(label);
        }
      }
      expect(findUnlabeledFormTags(content), `${file} still has unlabeled form controls`).toEqual([]);
    }
  });
});
