import { z } from 'zod';

const id = z.int().positive().max(2147483647);
const common = z.strictObject({
  id,
  name: z.string().trim().min(1).max(100),
  name_en: z.string().trim().max(150),
  slug: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  sort_order: z.int(),
  is_active: z.union([z.literal(0), z.literal(1)]).default(1),
});
export const section = common.extend({
  source: z.string().max(50),
  icon: z.string().max(100),
  badge_text: z.string().max(80),
  schema_type: z.string().max(80),
});
export const navigation = z
  .array(common.extend({ categories: z.array(section).max(500) }))
  .max(200)
  .refine((rows) => {
    const categories = rows.flatMap((g) => g.categories);
    return (
      categories.length <= 2000 &&
      [
        rows.map((g) => g.id),
        rows.map((g) => g.slug),
        categories.map((c) => c.id),
        categories.map((c) => c.slug),
        categories.map((c) => c.source),
      ].every((values) => new Set<string | number>(values).size === values.length)
    );
  });
export type Navigation = z.infer<typeof navigation>;
export const layout = z.strictObject({
  revision: z.int().nonnegative().max(2147483646),
  sections: navigation,
});
