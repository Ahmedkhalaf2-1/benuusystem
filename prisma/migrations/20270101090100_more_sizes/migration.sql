-- Larger garment sizes (skipped when the same size already exists, e.g. added by hand).
INSERT INTO "option_values" ("id", "category", "code", "label_ar", "label_en", "normalized_label", "is_system", "sort_order", "updated_at")
SELECT gen_random_uuid(), 'SIZE', v.code, v.label, v.label, lower(v.label), true,
       COALESCE((SELECT MAX(sort_order) FROM "option_values" WHERE category = 'SIZE'), 0) + v.n, now()
FROM (VALUES ('XXXL', '3XL', 1), ('XXXXL', '4XL', 2)) AS v(code, label, n)
WHERE NOT EXISTS (SELECT 1 FROM "option_values" o WHERE o.category = 'SIZE' AND (o.code = v.code OR lower(o.normalized_label) = lower(v.label)));
