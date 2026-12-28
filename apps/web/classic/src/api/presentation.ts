import { z } from 'zod';
import { api } from '../../../shop';
import { getAuthRevision } from './http';

const fields = new Set([
  'brand_logo_url',
  'brand_tagline',
  'hero_title',
  'hero_subtitle',
  'theme_accent',
  'default_view_mode',
  'show_smart_bar',
  'legal_terms',
  'legal_privacy',
  'legal_refund',
  'header_links_json',
  'support_label',
  'support_url',
  'support_note',
  'support_media_json',
  'support_links_json',
  'ticker_enabled',
  'ticker_mode',
  'ticker_include_notices',
  'popup_enabled',
  'popup_frequency',
  'popup_title',
  'popup_content',
  'popup_version',
  'favicon_url',
  'og_image_url',
  'footer_text',
  'show_api_docs',
]);
export function displaySettings(input: Record<string, string | boolean | number>) {
  return Object.fromEntries(
    Object.entries(input)
      .filter(([name]) => fields.has(name))
      .map(([name, value]) => [name, String(value)])
  );
}
type Preview = (values?: Record<string, string>) => Record<string, string>;
let preview: Preview | undefined;
export function setPreviewSettings(adapter: Preview) {
  preview = adapter;
}
export function currentPresentation() {
  return __ACCTHUB_SANDBOX__ ? (preview?.() ?? {}) : {};
}
type Version = { version: number; brand: string; announcement: string };
let view: { auth: number; revision: number; site: Version } | undefined;
export function rememberPresentation(site: Version, revision: number) {
  view = {
    auth: getAuthRevision(),
    revision,
    site: { version: site.version, brand: site.brand, announcement: site.announcement },
  };
}
export async function savePresentation(token: string, input: Record<string, string>) {
  const snapshot = view;
  if (!snapshot || snapshot.auth !== getAuthRevision()) throw new Error('STALE');
  const { brand_name, announcement_banner, seo_title, seo_description, ...raw } = input;
  const settings = displaySettings(raw);
  if (Object.keys(raw).some((k) => !fields.has(k) && !k.startsWith('downline_popup_')))
    throw new Error('INVALID');
  if (__ACCTHUB_SANDBOX__ && preview) {
    preview({
      ...settings,
      ...(brand_name !== undefined ? { brand_name } : {}),
      ...(announcement_banner !== undefined ? { announcement_banner } : {}),
    });
    return { ok: true };
  }
  const command = {
    type: 'brand',
    version: snapshot.site.version,
    brand: brand_name ?? snapshot.site.brand,
    announcement: announcement_banner ?? snapshot.site.announcement,
    seoTitle: seo_title,
    seoDescription: seo_description,
  };
  const result = await api(z.object({ ok: z.literal(true) }), token, '/branches/desk/customize', {
    method: 'POST',
    body: JSON.stringify({ kind: 'brand', revision: snapshot.revision, settings, command }),
  });
  if (snapshot === view) {
    snapshot.revision++;
    snapshot.site = {
      version: command.version + 1,
      announcement: command.announcement,
      brand: command.brand,
    };
  }
  return result;
}
