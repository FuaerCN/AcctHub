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
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const missing: string[] = [];
  const tagStartRe = /<(input|select|textarea)\b/g;

  for (const match of cleaned.matchAll(tagStartRe)) {
    const startIdx = match.index ?? 0;
    let i = startIdx + match[0].length;
    let braceDepth = 0;
    let quote: string | null = null;
    let endIdx = -1;

    while (i < cleaned.length) {
      const ch = cleaned[i];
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
    const tagText = cleaned.slice(startIdx, endIdx + 1);
    if (/type=["']hidden["']/.test(tagText)) continue;
    if (/\b(?:aria-label|aria-labelledby|id)=/.test(tagText)) continue;
    const line = cleaned.slice(0, startIdx).split('\n').length;
    missing.push(`line ${line}: <${match[1]}>`);
  }

  return missing;
}

function extractTopLevelKeys(source: string): Set<string> {
  const keys = new Set<string>();
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  const keyRe = /^\s{2}([a-zA-Z0-9_]+)\s*:/gm;
  for (const m of stripped.matchAll(keyRe)) {
    keys.add(m[1]);
  }
  return keys;
}

describe('Wave 132：商品/客服/导航编辑器 42 处表单无障碍加固、5 语种字典键值完整性与 Cycle 5 错误本地化不变量', () => {
  it('[W132-1] 商品编辑器与客服/导航编辑器 42 处表单控件 100% 绑定本地化 aria-label 且具备 aria-pressed/role=alert', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

    const targets: Array<{ file: string; expectedSnippets: Array<string | RegExp> }> = [
      {
        file: 'src/features/admin-catalog/product-editor/ProductMarketingSection.tsx',
        expectedSnippets: [
          'aria-label={cm.editorIsHiddenLabel}',
          'aria-label={cm.editorAccessPwdLabel}',
          'aria-label={cm.editorFlashPriceLabel}',
          'aria-label={cm.editorFlashLimitLabel}',
          'aria-label={cm.editorFlashStartLabel}',
          'aria-label={cm.editorFlashEndLabel}',
          /aria-label=\{`\$\{cm\.editorBundleProductIdLabel\} #\$\{idx \+ 1\}`\}/,
          /aria-label=\{`\$\{cm\.editorBundleSpecIdLabel\} #\$\{idx \+ 1\}`\}/,
          /aria-label=\{`\$\{cm\.editorBundleQtyLabel\} #\$\{idx \+ 1\}`\}/,
          'aria-label={cm.editorGroupBuyEnableLabel}',
          'aria-label={cm.editorGroupBuySizeLabel}',
          'aria-label={cm.editorGroupBuyPriceLabel}',
          'aria-label={cm.editorGroupBuyHoursLabel}',
          'aria-label={pc.editorMemberPriceLabel}',
          'aria-label={pc.editorCardSelectFeeLabel}',
          'aria-label={pc.editorAllowCardSelectLabel}',
        ],
      },
      {
        file: 'src/features/admin-catalog/product-editor/ProductBasicSection.tsx',
        expectedSnippets: [
          'aria-label={ape.peTitleLabel}',
          'aria-label={ape.peSubtitleLabel}',
          'aria-label={ape.peSortLabel}',
          'aria-pressed={selected}',
          'aria-label={ape.peBasePriceLabel}',
          'aria-label={ape.peCostLabel}',
          'aria-label={ape.peOrigPriceLabel}',
          'aria-label={ape.peManualStockLabel}',
          'aria-label={ape.peSeatTotalLabel}',
          'aria-label={ape.peSeatUsedLabel}',
          'aria-label={ape.peMinQtyLabel}',
          'aria-label={ape.peMaxQtyLabel}',
          'aria-label={ape.peRequireLoginLabel}',
          'aria-label={ape.peTagsLabel}',
          'aria-label={ape.peFeaturedCheckbox}',
          'aria-label={ape.peActiveCheckbox}',
        ],
      },
      {
        file: 'src/components/SupportConfigEditor.tsx',
        expectedSnippets: [
          'role="alert"',
          'aria-label={ui.supportUploadBtn}',
          'aria-label={ui.supportImgTitlePh}',
          'aria-label={ui.supportImgUrlPh}',
          /aria-label=\{`\$\{ui\.supportImgCaptionPh\} #\$\{idx \+ 1\}`\}/,
          'aria-label={ui.supportLinkLabelPh}',
          /aria-label=\{`\$\{ui\.supportLinksSectionTitle\} URL`\}/,
        ],
      },
      {
        file: 'src/components/HeaderLinksEditor.tsx',
        expectedSnippets: [
          /aria-label=\{`\$\{m\.hdrLinksLabelPh\} #\$\{idx \+ 1\}`\}/,
          /aria-label=\{`\$\{m\.hdrLinksUrlPh\} #\$\{idx \+ 1\}`\}/,
          /aria-label=\{`\$\{m\.hdrLinksGroupLabelPh\} #\$\{idx \+ 1\}`\}/,
          /aria-label=\{`\$\{m\.hdrLinksLabelPh\} #\$\{idx \+ 1\}\.\$\{subIdx \+ 1\}`\}/,
          /aria-label=\{`\$\{m\.hdrLinksUrlPh\} #\$\{idx \+ 1\}\.\$\{subIdx \+ 1\}`\}/,
        ],
      },
    ];

    for (const { file, expectedSnippets } of targets) {
      const content = read(file);
      for (const snippet of expectedSnippets) {
        if (snippet instanceof RegExp) {
          expect(content, `${file} missing ${snippet.source}`).toMatch(snippet);
        } else {
          expect(content, `${file} missing ${snippet}`).toContain(snippet);
        }
      }
      expect(findUnlabeledFormTags(content), `${file} still has unlabeled form controls`).toEqual([]);
    }
  });

  it('[W132-2] src/i18n/namespaces 全量命名空间 5 语种键集对齐且零硬编码中文 aria-label / title', () => {
    const nsRoot = path.resolve(process.cwd(), 'src/i18n/namespaces');
    const locales = ['zh-TW.ts', 'en.ts', 'ja.ts', 'ko.ts'] as const;
    const missingKeys: string[] = [];

    for (const ent of fs.readdirSync(nsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(nsRoot, ent.name);
      const zhCnPath = path.join(dir, 'zh-CN.ts');
      if (!fs.existsSync(zhCnPath)) continue;
      const baseKeys = extractTopLevelKeys(fs.readFileSync(zhCnPath, 'utf8'));
      expect(baseKeys.size, `namespace ${ent.name} should have keys`).toBeGreaterThan(0);

      for (const localeFile of locales) {
        const targetPath = path.join(dir, localeFile);
        expect(fs.existsSync(targetPath), `missing ${ent.name}/${localeFile}`).toBe(true);
        const targetKeys = extractTopLevelKeys(fs.readFileSync(targetPath, 'utf8'));
        for (const k of baseKeys) {
          if (!targetKeys.has(k)) {
            missingKeys.push(`${ent.name}/${localeFile}: missing ${k}`);
          }
        }
      }
    }

    expect(missingKeys).toEqual([]);

    const tsxFiles = walkFiles(path.resolve(process.cwd(), 'src'), '.tsx');
    const hardcodedA11yZh: string[] = [];
    for (const file of tsxFiles) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\b(?:aria-label|title)=["']([^"']*[\u4e00-\u9fff][^"']*)["']/g)) {
        hardcodedA11yZh.push(`${path.relative(process.cwd(), file)}: ${m[0]}`);
      }
    }
    expect(hardcodedA11yZh).toEqual([]);
  });

  it('[W132-3] Cycle 5 全域 worker/shared Errors.* 在 zh-TW/en/ja/ko 均完成本地化零回退', () => {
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
        const zhTw = translateApiErrorMessage(sample, undefined, 'zh-TW', 400);
        if (
          /[\u4e00-\u9fff]/.test(en) ||
          /[\u4e00-\u9fff]/.test(ko) ||
          en === sample ||
          ja === sample ||
          !zhTw
        ) {
          unmapped.push(`${path.relative(process.cwd(), file)}: ${raw}`);
        }
      }
    }

    expect(unmapped).toEqual([]);
  });
});
