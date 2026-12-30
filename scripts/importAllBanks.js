// See doc/DBTransferForResellers.md

const { importBanks } = require('./bankDataImport');
const path = require('path');
const db = require(path.join(__dirname, './dbMigrationConnect'));
const fs = require('fs');

// Imports all the exported banks of a server atomically: if one of them cannot be imported, none is.
async function importAllBanks(dbConnection, inputDirectory, resellerId) {
  const files = fs.readdirSync(inputDirectory).filter((file) => file.endsWith('.json'));
  if (files.length === 0) {
    throw new Error(`No json file found in ${inputDirectory}`);
  }
  const banksData = files.map((file) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(inputDirectory, file)));
    } catch (error) {
      throw new Error(`Could not read ${file}: ${error.message}`);
    }
  });
  await importBanks(banksData, dbConnection, resellerId);
}

async function main() {
  const inputDirectory = process.argv[2];
  if (!inputDirectory) {
    console.log('Input directory parameter missing.');
    console.log('Usage: node ./scripts/importAllBanks.js path/to/input/directory');
    process.exit(1);
  }
  const resellerId = process.argv[3];
  if (typeof resellerId !== 'string') {
    console.log('Reseller ID parameter missing.');
    console.log('Usage: node ./scripts/importAllBanks.js path/to/input/directory resellerId');
    process.exit(1);
  }
  await db.connect();
  try {
    await importAllBanks(db, inputDirectory, resellerId);
    console.log(
      'Import completed\n=========================\nDO NOT FORGET TO TRANSFER THE LICENCES TOO!\n=========================',
    );
  } catch (e) {
    console.error('Import failed, transaction rolled back. No bank was imported.');
    console.error(e);
    process.exitCode = 1;
  } finally {
    await db.release();
  }
}

if (require.main === module) {
  main();
}

module.exports = { importAllBanks };
