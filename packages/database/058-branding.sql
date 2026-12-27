ALTER TABLE shop_articles ADD COLUMN popup boolean NOT NULL DEFAULT false,
 ADD CHECK (NOT popup OR kind='notice');
ALTER TABLE tenants ADD COLUMN theme text NOT NULL DEFAULT 'indigo' CHECK(theme IN ('indigo','jade','plum','copper')),
 ADD COLUMN seo_title text NOT NULL DEFAULT '' CHECK(length(seo_title)<=80),
 ADD COLUMN seo_description text NOT NULL DEFAULT '' CHECK(length(seo_description)<=200);
