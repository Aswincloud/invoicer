-- The sender printed in FROM on the 4x6 shipping label (2026-12-19): name,
-- address and phone, each falling back to the business's own when blank.
-- The owner ships from his own name and number, with a shorter address than
-- the invoice letterhead carries.
ALTER TABLE businesses ADD COLUMN def_label_sender TEXT DEFAULT '';
ALTER TABLE businesses ADD COLUMN def_label_addr TEXT DEFAULT '';
ALTER TABLE businesses ADD COLUMN def_label_phone TEXT DEFAULT '';
