//2026-12-01_10-00-00_add_deactivated_to_banks

exports.up = function (db) {
  return db.query('ALTER TABLE banks ADD COLUMN IF NOT EXISTS deactivated BOOLEAN');
};

exports.down = function (db) {
  return db.query('ALTER TABLE banks DROP COLUMN IF EXISTS deactivated');
};
