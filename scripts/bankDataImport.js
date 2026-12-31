// See doc/DBTransfer.md

const path = require('path');
const fs = require('fs');
const db = require(path.join(__dirname, './dbMigrationConnect'));

// Imports a whole bank atomically: if any insert fails, nothing is kept.
async function importBank(data, dbConnection, resellerId = null) {
  await importBanks([data], dbConnection, resellerId);
}

// Imports several banks of the same source server atomically: if any insert fails, no bank is kept.
// The Shamir data are imported once the users of all the banks have been imported, because the shareholders of
// a bank's Shamir config can belong to another bank.
async function importBanks(banksData, dbConnection, resellerId = null) {
  checkImportedUsers(banksData);
  await dbConnection.query('BEGIN');
  try {
    // ids of the source server => ids of the target server, for all the banks
    const idMaps = { users: new Map(), devices: new Map(), shamirConfigs: new Map() };
    const bankIds = [];
    for (const data of banksData) {
      bankIds.push(await importBankData(data, dbConnection, resellerId, idMaps));
    }
    for (let i = 0; i < banksData.length; i++) {
      await importShamirConfigs(banksData[i], dbConnection, bankIds[i], idMaps);
    }
    for (const data of banksData) {
      await importShamirConfigsDependencies(data, dbConnection, idMaps);
    }
    await dbConnection.query('COMMIT');
  } catch (e) {
    await dbConnection.query('ROLLBACK');
    throw e;
  }
}

// Throws if the users cannot be identified without ambiguity by their source id, or if the Shamir data reference users
// that are not part of the import. Ignoring a missing shareholder is not an option: the minimum number of shares
// could become unreachable.
function checkImportedUsers(banksData) {
  const userIds = new Set();
  for (const data of banksData) {
    for (const u of data.users) {
      if (userIds.has(u.id)) {
        throw new Error(
          `User id ${u.id} is present several times. All the banks must come from the same server and be imported once.`,
        );
      }
      userIds.add(u.id);
    }
  }

  const errors = [];
  for (const data of banksData) {
    const missingIds = new Set(
      [
        ...(data.shamir_holders || []).map((sh) => sh.vault_id),
        ...(data.shamir_shares || []).flatMap((ss) => [ss.vault_id, ss.holder_vault_id]),
      ].filter((id) => !userIds.has(id)),
    );
    if (missingIds.size > 0) {
      errors.push(`- bank "${data.bank.name}": missing vault ids ${[...missingIds].join(', ')}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `Some Shamir configs involve vaults of banks that are not part of this import:\n${errors.join('\n')}\n` +
        'Migrate all the banks of the source server together instead (see doc/DBTransferForResellers.md).',
    );
  }
}

// Converts a list of ids from the source database to the ids of the target database.
// Ids without a match (vault or device not imported) are dropped, because they could
// otherwise designate an unrelated row in the target database.
function mapIds(ids, idMap) {
  return (ids || []).filter((id) => idMap.has(id)).map((id) => idMap.get(id));
}

// Imports a bank without its Shamir data, adds its users and devices to idMaps and returns its new id.
async function importBankData(data, dbConnection, resellerId, idMaps) {
  // BANK
  const bank = data.bank;
  const insertedBank = await dbConnection.query(
    "INSERT INTO banks (name, settings, created_at, ms_entra_config, redirect_url, stop_this_instance, public_id, reseller_id) VALUES ($1,$2,$3,$4,'',false,$5,$6) RETURNING id",
    [bank.name, bank.settings, bank.created_at, bank.ms_entra_config, bank.public_id, resellerId],
  );

  if (insertedBank.rowCount === 0) {
    throw new Error('Bank not created');
  }
  const bankId = insertedBank.rows[0].id;
  console.log(`Import bank ${bank.name} with id ${bankId}`);

  // ADMINS
  const adminIdMap = new Map();
  for (var i = 0; i < data.admins.length; i++) {
    const row = data.admins[i];
    let adminId;
    if (row.admin_role === 'superadmin') {
      const insertedAdmin = await dbConnection.query(
        'INSERT INTO admins (id, email, password_hash, created_at, reseller_id) VALUES (gen_random_uuid(), $1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
        [row.email, row.password_hash, row.created_at, resellerId],
      );
      if (insertedAdmin.rowCount > 0) {
        adminId = insertedAdmin.rows[0].id;
      }
    } else {
      const insertedAdmin = await dbConnection.query(
        'INSERT INTO admins (id, email, password_hash, created_at) VALUES (gen_random_uuid(), $1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
        [row.email, row.password_hash, row.created_at],
      );
      if (insertedAdmin.rowCount > 0) {
        adminId = insertedAdmin.rows[0].id;
      }
    }

    if (!adminId) {
      const existingAdmin = await dbConnection.query('SELECT id FROM admins WHERE email = $1', [
        row.email,
      ]);
      if (existingAdmin.rowCount === 0) {
        throw new Error(`Admin not found after insert for email ${row.email}`);
      }
      adminId = existingAdmin.rows[0].id;
    }

    adminIdMap.set(row.id, adminId);
  }

  // ADMIN BANKS
  for (var i = 0; i < data.admin_banks.length; i++) {
    const row = data.admin_banks[i];
    const mappedAdminId = adminIdMap.get(row.admin_id);
    if (!mappedAdminId) {
      throw new Error(`Admin mapping not found for imported admin id ${row.admin_id}`);
    }
    await dbConnection.query('INSERT INTO admin_banks (admin_id, bank_id) VALUES ($1,$2)', [
      mappedAdminId,
      bankId,
    ]);
  }

  // ALLOWED EMAILS
  for (var i = 0; i < data.allowed_emails.length; i++) {
    const row = data.allowed_emails[i];
    await dbConnection.query('INSERT INTO allowed_emails (pattern, bank_id) VALUES ($1,$2)', [
      row.pattern,
      bankId,
    ]);
  }

  // USERS
  for (var i = 0; i < data.users.length; i++) {
    const u = data.users[i];
    const insertedUser = await dbConnection.query(
      `INSERT INTO users (
        email,
        created_at,
        updated_at,
        bank_id,
        nb_accounts,
        nb_codes,
        nb_accounts_strong,
        nb_accounts_medium,
        nb_accounts_weak,
        nb_accounts_with_duplicated_password,
        nb_accounts_with_no_password,
        nb_accounts_red,
        nb_accounts_orange,
        nb_accounts_green,
        encrypted_data_2,
        sharing_public_key_2,
        allowed_to_export,
        allowed_offline_mobile,
        allowed_offline_desktop,
        settings_override,
        ms_entra_id,
        deactivated,
        archived,
        signing_public_key
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING id`,
      [
        u.email,
        u.created_at,
        u.updated_at,
        bankId,
        u.nb_accounts,
        u.nb_codes,
        u.nb_accounts_strong,
        u.nb_accounts_medium,
        u.nb_accounts_weak,
        u.nb_accounts_with_duplicated_password,
        u.nb_accounts_with_no_password,
        u.nb_accounts_red,
        u.nb_accounts_orange,
        u.nb_accounts_green,
        u.encrypted_data_2,
        u.sharing_public_key_2,
        u.allowed_to_export,
        u.allowed_offline_mobile,
        u.allowed_offline_desktop,
        u.settings_override,
        u.ms_entra_id,
        u.deactivated,
        u.archived,
        u.signing_public_key,
      ],
    );
    const newId = insertedUser.rows[0].id;
    idMaps.users.set(u.id, newId);

    // data.data_stats = data.data_stats.map((row) => {
    //   if (row.user_id === u.id) {
    //     return {
    //       ...row,
    //       newUserId: newId,
    //     };
    //   } else {
    //     return row;
    //   }
    // });
    data.shared_vault_recipients = data.shared_vault_recipients.map((row) => {
      if (row.user_id === u.id) {
        return {
          ...row,
          newUserId: newId,
        };
      } else {
        return row;
      }
    });
    data.user_devices = data.user_devices.map((row) => {
      if (row.user_id === u.id) {
        return {
          ...row,
          newUserId: newId,
        };
      } else {
        return row;
      }
    });
    data.changed_emails = data.changed_emails.map((row) => {
      if (row.user_id === u.id) {
        return {
          ...row,
          newUserId: newId,
        };
      } else {
        return row;
      }
    });
  }

  // URL LIST
  for (var i = 0; i < data.url_list.length; i++) {
    const url = data.url_list[i];
    await dbConnection.query(
      'INSERT INTO url_list (displayed_name, signin_url, bank_id, uses_basic_auth) VALUES ($1,$2,$3,$4)',
      [url.displayed_name, url.signin_url, bankId, url.uses_basic_auth],
    );
  }

  // SHARED VAULTS
  for (var i = 0; i < data.shared_vaults.length; i++) {
    const sv = data.shared_vaults[i];
    const insertedVault = await dbConnection.query(
      `INSERT INTO shared_vaults (
        bank_id,
        name,
        encrypted_data,
        last_updated_at,
        created_at,
        nb_accounts,
        nb_codes,
        nb_accounts_strong,
        nb_accounts_with_duplicated_password,
        nb_accounts_with_no_password,
        nb_accounts_red,
        nb_accounts_orange,
        nb_accounts_green,
        content_details,
        nb_accounts_medium,
        nb_accounts_weak
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [
        bankId,
        sv.name,
        sv.encrypted_data,
        sv.last_updated_at,
        sv.created_at,
        sv.nb_accounts,
        sv.nb_codes,
        sv.nb_accounts_strong,
        sv.nb_accounts_with_duplicated_password,
        sv.nb_accounts_with_no_password,
        sv.nb_accounts_red,
        sv.nb_accounts_orange,
        sv.nb_accounts_green,
        sv.content_details,
        sv.nb_accounts_medium,
        sv.nb_accounts_weak,
      ],
    );
    const newId = insertedVault.rows[0].id;
    data.shared_vault_recipients = data.shared_vault_recipients.map((svr) => {
      if (svr.shared_vault_id === sv.id) {
        return {
          ...svr,
          newSharedVaultId: newId,
        };
      } else {
        return svr;
      }
    });
    // data.data_stats = data.data_stats.map((ds) => {
    //   if (ds.shared_vault_id === sv.id) {
    //     return {
    //       ...ds,
    //       newSharedVaultId: newId,
    //     };
    //   } else {
    //     return ds;
    //   }
    // });
  }

  // SHARED VAULT RECIPIENTS
  for (var i = 0; i < data.shared_vault_recipients.length; i++) {
    const svr = data.shared_vault_recipients[i];
    await dbConnection.query(
      'INSERT INTO shared_vault_recipients (shared_vault_id, user_id, encrypted_shared_vault_key, is_manager, access_level, bank_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [
        svr.newSharedVaultId,
        svr.newUserId,
        svr.encrypted_shared_vault_key,
        svr.is_manager,
        svr.access_level,
        bankId,
        svr.created_at,
      ],
    );
  }
  // USER DEVICES
  for (var i = 0; i < data.user_devices.length; i++) {
    const ud = data.user_devices[i];
    const insertedRes = await dbConnection.query(
      `INSERT INTO user_devices (
          user_id,
          device_name,
          device_unique_id,
          authorization_status,
          created_at,
          device_type,
          os_version,
          revocation_date,
          app_version,
          bank_id,
          encrypted_password_backup_2,
          device_public_key_2,
          last_sync_date,
          install_type,
          os_family,
          use_safe_browser_setup,
          enrollment_method
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id`,
      [
        ud.newUserId,
        ud.device_name,
        ud.device_unique_id,
        ud.authorization_status,
        ud.created_at,
        ud.device_type,
        ud.os_version,
        ud.revocation_date,
        ud.app_version,
        bankId,
        ud.encrypted_password_backup_2,
        ud.device_public_key_2,
        ud.last_sync_date,
        ud.install_type,
        ud.os_family,
        ud.use_safe_browser_setup,
        ud.enrollment_method,
      ],
    );

    idMaps.devices.set(ud.id, insertedRes.rows[0].id);
  }

  // BANK SSO CONFIG
  for (var i = 0; i < data.bank_sso_config.length; i++) {
    const row = data.bank_sso_config[i];
    await dbConnection.query(
      'INSERT INTO bank_sso_config (bank_id, openid_configuration_url, client_id) VALUES ($1,$2,$3)',
      [bankId, row.openid_configuration_url, row.client_id],
    );
  }

  // CHANGED EMAILS
  for (var i = 0; i < data.changed_emails.length; i++) {
    const row = data.changed_emails[i];
    await dbConnection.query(
      'INSERT INTO changed_emails (old_email, new_email, user_id, aware_devices, created_at, bank_id) VALUES ($1,$2,$3,to_json($4::int[]),$5,$6)',
      [
        row.old_email,
        row.new_email,
        row.newUserId,
        mapIds(row.aware_devices, idMaps.devices),
        row.created_at,
        bankId,
      ],
    );
  }

  // DATA STATS
  // let's drop this import since the curve will change from before due to potential missing refrences for deleted users and shared_vaults
  // for (var i = 0; i < data.data_stats.length; i++) {
  //   const row = data.data_stats[i];
  //   await dbConnection.query(
  //     `INSERT INTO data_stats (
  //       user_id,
  //       date,
  //       nb_accounts,
  //       nb_codes,
  //       nb_accounts_strong,
  //       nb_accounts_medium,
  //       nb_accounts_weak,
  //       nb_accounts_with_duplicated_password,
  //       nb_accounts_with_no_password,
  //       nb_accounts_red,
  //       nb_accounts_orange,
  //       nb_accounts_green,
  //       bank_id,
  //       shared_vault_id
  //     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
  //     [
  //       row.newUserId,
  //       row.date,
  //       row.nb_accounts,
  //       row.nb_codes,
  //       row.nb_accounts_strong,
  //       row.nb_accounts_medium,
  //       row.nb_accounts_weak,
  //       row.nb_accounts_with_duplicated_password,
  //       row.nb_accounts_with_no_password,
  //       row.nb_accounts_red,
  //       row.nb_accounts_orange,
  //       row.nb_accounts_green,
  //       bankId,
  //       row.newSharedVaultId,
  //     ],
  //   );
  // }

  return bankId;
}

async function importShamirConfigs(data, dbConnection, bankId, idMaps) {
  if (data.shamir_configs) {
    for (var i = 0; i < data.shamir_configs.length; i++) {
      const sc = data.shamir_configs[i];
      const insertedConfig = await dbConnection.query(
        'INSERT INTO shamir_configs (name, min_shares, is_active, support_email, creator_email, bank_id, created_at, change, change_signatures, shareholder_emails) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
        [
          sc.name,
          sc.min_shares,
          sc.is_active,
          sc.support_email,
          sc.creator_email,
          bankId,
          sc.created_at,
          sc.change,
          // pg would serialize a JS array as a Postgres array (not as JSON) for the jsonb column
          sc.change_signatures == null ? null : JSON.stringify(sc.change_signatures),
          // Keyed by source vault ids on purpose: it is looked up with the vault ids of the signed
          // `change`, which cannot be converted without invalidating its signatures.
          sc.shareholder_emails ?? '{}',
        ],
      );
      idMaps.shamirConfigs.set(sc.id, insertedConfig.rows[0].id);
    }
  }
}

// Imports the Shamir holders, shares and recovery requests.
// The users and the Shamir configs of all the banks must have been imported before.
async function importShamirConfigsDependencies(data, dbConnection, idMaps) {
  // SHAMIR HOLDERS
  if (data.shamir_holders) {
    for (var i = 0; i < data.shamir_holders.length; i++) {
      const sh = data.shamir_holders[i];
      await dbConnection.query(
        'INSERT INTO shamir_holders (vault_id, shamir_config_id, nb_shares, created_at) VALUES ($1,$2,$3,$4) RETURNING id',
        [
          idMaps.users.get(sh.vault_id),
          idMaps.shamirConfigs.get(sh.shamir_config_id),
          sh.nb_shares,
          sh.created_at,
        ],
      );
    }
  }

  // SHAMIR SHARES
  if (data.shamir_shares) {
    for (var i = 0; i < data.shamir_shares.length; i++) {
      const ss = data.shamir_shares[i];
      await dbConnection.query(
        'INSERT INTO shamir_shares (vault_id, holder_vault_id, shamir_config_id, closed_shares, open_shares, created_at, open_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [
          idMaps.users.get(ss.vault_id),
          idMaps.users.get(ss.holder_vault_id),
          idMaps.shamirConfigs.get(ss.shamir_config_id),
          ss.closed_shares,
          ss.open_shares,
          ss.created_at,
          ss.open_at,
        ],
      );
    }
  }

  // SHAMIR RECOVERY REQUESTS
  if (data.shamir_recovery_requests) {
    for (var i = 0; i < data.shamir_recovery_requests.length; i++) {
      const srr = data.shamir_recovery_requests[i];
      await dbConnection.query(
        'INSERT INTO shamir_recovery_requests (vault_id, public_key, protected_recovery_key_pair, shamir_config_id, created_at, completed_at, status, expiry_date, denied_by, approved_by, creator_device_id, has_expiry_mail_been_sent) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [
          idMaps.users.get(srr.vault_id),
          srr.public_key,
          srr.protected_recovery_key_pair,
          idMaps.shamirConfigs.get(srr.shamir_config_id),
          srr.created_at,
          srr.completed_at,
          srr.status,
          srr.expiry_date,
          mapIds(srr.denied_by, idMaps.users),
          mapIds(srr.approved_by, idMaps.users),
          srr.creator_device_id == null ? null : idMaps.devices.get(srr.creator_device_id),
          srr.has_expiry_mail_been_sent ?? false,
        ],
      );
    }
  }
}

async function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.log('File path parameter missing.');
    console.log('Usage: node ./scripts/bankDataImport.js path/to/data/file');
    process.exit(1);
  }

  const dataString = fs.readFileSync(filePath);
  const data = JSON.parse(dataString);

  await db.connect();
  try {
    await importBank(data, db);
    console.log(
      'Import completed\n=========================\nDO NOT FORGET TO TRANSFER THE LICENCES TOO!\n=========================',
    );
  } catch (e) {
    console.error('Import failed, transaction rolled back. Nothing was imported.');
    console.error(e);
    process.exitCode = 1;
  } finally {
    await db.release();
  }
}

if (require.main === module) {
  main();
}

module.exports = { importBank, importBanks };
