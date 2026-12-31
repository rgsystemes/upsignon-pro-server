//2026-12-31_10-00-00_add_receives_shamir_alerts_to_admins

exports.up = function (db) {
  return db.query(
    'ALTER TABLE admins ADD COLUMN IF NOT EXISTS receives_shamir_alerts BOOLEAN NOT NULL DEFAULT true',
  );
};

exports.down = function (db) {
  return db.query('ALTER TABLE admins DROP COLUMN IF EXISTS receives_shamir_alerts');
};
