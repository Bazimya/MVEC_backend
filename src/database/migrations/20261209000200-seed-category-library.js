"use strict";

// The default category library, attributes and templates, and the mapping of
// categories that existed before them (services/catalogSeed.service.js).
// Idempotent; `npm run catalog:seed` runs the same code again at any time.
// Nothing is removed on the way down: the library becomes the admin's data.
const { seedCatalog } = require("../../services/catalogSeed.service");

module.exports = {
  async up(queryInterface) {
    await seedCatalog(queryInterface.sequelize, { log: (r) => console.log("Category library:", JSON.stringify(r)) });
  },
  async down() {},
};
