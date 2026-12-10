// Re-runs the idempotent category library seed (services/catalogSeed.service.js)
// against the configured database. Safe on a live server: it never duplicates,
// overwrites or deletes anything.
require("../src/config/env");
const { sequelize } = require("../src/database");
const { seedCatalog } = require("../src/services/catalogSeed.service");

seedCatalog(sequelize)
  .then((report) => { console.log(JSON.stringify(report, null, 2)); return sequelize.close(); })
  .catch((error) => { console.error(error.message); process.exit(1); });
