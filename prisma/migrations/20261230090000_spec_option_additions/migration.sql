-- Additive: choices listed in docs/business-requirements.md (§3.3, §3.4, §3.6)
-- that the first seed lacked. Each row is skipped when the owner already added
-- the same choice (same code, or the same normalized Arabic / English label).
-- Mirrors SPEC_OPTION_ADDITIONS in src/lib/options/categories.ts.
INSERT INTO "option_values" ("id", "category", "code", "label_ar", "label_en", "normalized_label", "is_system", "sort_order", "updated_at")
SELECT gen_random_uuid(), v.category, v.code, v.label_ar, v.label_en, v.normalized_label, true,
       COALESCE((SELECT max(o.sort_order) FROM "option_values" o WHERE o.category = v.category), 0) + v.n,
       CURRENT_TIMESTAMP
FROM (VALUES
  ('THREAD_TYPE', 'SILK',  'خيط حرير',  'Silk',     'خيط حرير',  'silk',     1),
  ('VINYL_COLOR', 'BLUE',  'أزرق',      'Blue',     'ازرق',      'blue',     1),
  ('VINYL_COLOR', 'GREEN', 'أخضر',      'Green',    'اخضر',      'green',    2),
  ('FIT',         'BOXY',  'بوكسي فيت', 'Boxy Fit', 'بوكسي فيت', 'boxy fit', 1)
) AS v(category, code, label_ar, label_en, normalized_label, normalized_en, n)
WHERE NOT EXISTS (
  SELECT 1 FROM "option_values" e
  WHERE e.category = v.category
    AND (e.code = v.code OR (e.parent_id IS NULL AND e.normalized_label IN (v.normalized_label, v.normalized_en)))
);
