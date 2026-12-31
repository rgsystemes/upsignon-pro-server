// See doc/DBTransfer.md

const path = require('path');
const db = require(path.join(__dirname, './dbMigrationConnect'));
const fs = require('fs');

async function exportDbAndSetRedirection(bankId, dbConnection) {
  try {
    console.log(`Exporting bank ${bankId}...`);
    const bankRes = await dbConnection.query('SELECT * FROM banks WHERE id=$1', [bankId]);
    const bank = bankRes.rows[0];
    const admins = await dbConnection.query('SELECT * FROM admins');
    const admin_banks = await dbConnection.query('SELECT * FROM admin_banks WHERE bank_id=$1', [
      bankId,
    ]);
    const bank_sso_config = await dbConnection.query(
      'SELECT * FROM bank_sso_config WHERE bank_id=$1',
      [bankId],
    );
    const changed_emails = await dbConnection.query(
      'SELECT * FROM changed_emails WHERE bank_id=$1',
      [bankId],
    );
    const allowed_emails = await dbConnection.query(
      'SELECT * FROM allowed_emails WHERE bank_id=$1',
      [bankId],
    );
    // const data_stats = await dbConnection.query('SELECT * FROM data_stats WHERE bank_id=$1', [bankId]);
    // const password_reset_request = await dbConnection.query(
    //   'SELECT * FROM password_reset_request WHERE bank_id=$1',
    //   [bankId],
    // );
    const users = await dbConnection.query('SELECT * FROM users WHERE bank_id=$1', [bankId]);
    const shared_vault_recipients = await dbConnection.query(
      'SELECT * FROM shared_vault_recipients WHERE bank_id=$1',
      [bankId],
    );
    const shared_vaults = await dbConnection.query('SELECT * FROM shared_vaults WHERE bank_id=$1', [
      bankId,
    ]);
    const url_list = await dbConnection.query('SELECT * FROM url_list WHERE bank_id=$1', [bankId]);
    const user_devices = await dbConnection.query('SELECT * FROM user_devices WHERE bank_id=$1', [
      bankId,
    ]);
    const shamir_configs = await dbConnection.query(
      'SELECT * FROM shamir_configs WHERE bank_id=$1',
      [bankId],
    );
    const shamir_holders = await dbConnection.query(
      'SELECT sh.* FROM shamir_holders sh INNER JOIN shamir_configs sc ON sh.shamir_config_id = sc.id WHERE sc.bank_id=$1',
      [bankId],
    );
    const shamir_shares = await dbConnection.query(
      'SELECT ss.* FROM shamir_shares ss INNER JOIN shamir_configs sc ON ss.shamir_config_id = sc.id WHERE sc.bank_id=$1',
      [bankId],
    );
    const shamir_recovery_requests = await dbConnection.query(
      'SELECT srr.* FROM shamir_recovery_requests srr INNER JOIN users u ON srr.vault_id = u.id WHERE u.bank_id=$1',
      [bankId],
    );

    const data = {
      bank,
      admins: admins.rows,
      admin_banks: admin_banks.rows,
      allowed_emails: allowed_emails.rows,
      // data_stats: data_stats.rows,
      // password_reset_request: password_reset_request.rows,
      shared_vault_recipients: shared_vault_recipients.rows,
      shared_vaults: shared_vaults.rows,
      user_devices: user_devices.rows,
      users: users.rows,
      url_list: url_list.rows,
      bank_sso_config: bank_sso_config.rows,
      changed_emails: changed_emails.rows,
      shamir_configs: shamir_configs.rows,
      shamir_holders: shamir_holders.rows,
      shamir_shares: shamir_shares.rows,
      shamir_recovery_requests: shamir_recovery_requests.rows,
    };
    await dbConnection.query(
      'UPDATE banks SET redirect_url = $1, stop_this_instance=true WHERE id = $2',
      ['https://pro.upsignon.eu/' + bank.public_id, bank.id],
    );
    return data;
  } catch (e) {
    console.error(`Error exporting bank ${bankId}:`, e);
  }
}

// Returns the names of the other banks that share a Shamir config with this bank, either because one of their users is
// a shareholder of this bank's configs or because one of this bank's users is a shareholder of theirs.
async function getBanksLinkedByShamir(bankId, dbConnection) {
  const res = await dbConnection.query(
    `SELECT DISTINCT b.id, b.name
    FROM shamir_holders sh
    INNER JOIN shamir_configs sc ON sc.id = sh.shamir_config_id
    INNER JOIN users u ON u.id = sh.vault_id
    INNER JOIN banks b ON b.id IN (sc.bank_id, u.bank_id)
    WHERE sc.bank_id != u.bank_id AND $1::int IN (sc.bank_id, u.bank_id) AND b.id != $1::int
    ORDER BY b.id`,
    [bankId],
  );
  return res.rows.map((b) => `${b.name} (id ${b.id})`);
}

async function main() {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const bankId = parseInt(process.argv[2]);
  const filePath = process.argv[3];

  if (typeof bankId !== 'number') {
    console.log('BankId parameter missing.');
    console.log('Usage: node ./scripts/bankDataExportAndSetRedirection.js 2 path/to/data/file');
    process.exit(1);
  }
  if (!filePath) {
    console.log('File path parameter missing.');
    console.log('Usage: node ./scripts/bankDataExportAndSetRedirection.js 2 path/to/data/file');
    process.exit(1);
  }

  await db.connect();
  // Check this before the export, which shuts the bank down on this server.
  const linkedBanks = await getBanksLinkedByShamir(bankId, db);
  if (linkedBanks.length > 0) {
    console.error(
      `Export aborted, nothing was changed. This bank shares Shamir configs with: ${linkedBanks.join(', ')}.\n` +
        'It cannot be migrated alone: migrate all the banks of this server instead (see doc/DBTransferForResellers.md).',
    );
    await db.release();
    process.exit(1);
  }
  const data = await exportDbAndSetRedirection(bankId, db);
  fs.writeFileSync(filePath, JSON.stringify(data));
  await db.release();
}

if (require.main === module) {
  main();
}

module.exports = { exportDbAndSetRedirection, getBanksLinkedByShamir };
