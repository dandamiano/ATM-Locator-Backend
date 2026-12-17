-- A bank's own colour in the back office. NULL means the standard colour.
ALTER TABLE banks
  ADD COLUMN brand_color TEXT CHECK (brand_color ~ '^#[0-9a-f]{6}$');
