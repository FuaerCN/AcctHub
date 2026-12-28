-- 商城只读取指定展示字段，后台弹窗历史、分店政策及任意扩展字段不出店。
CREATE VIEW storefront_preferences WITH (security_barrier=true) AS
 SELECT tenant,jsonb_object_agg(field.key,field.value) AS presentation
 FROM branch_preferences CROSS JOIN LATERAL jsonb_each_text(settings) field
 WHERE field.key IN (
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
 'show_api_docs'
 )
 GROUP BY tenant;
GRANT SELECT ON storefront_preferences TO accthub_runtime;
