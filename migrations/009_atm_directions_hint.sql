-- How to find an ATM on the spot, e.g. "Inside Shoprite, next to the entrance". Shown in the
-- public app under the ATM's location. NULL when the bank has not written one.

ALTER TABLE atms ADD COLUMN directions_hint TEXT;
