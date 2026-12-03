"use strict";

// One live delivery job per parcel, enforced by the database.
//
// `deliveries.jobKey` = "<orderId>:<sellerId>" while the job is live, and NULL once it is
// cancelled. A unique index on it means two accept requests (or a retry, or a worker run twice)
// can never both create a job for the same parcel: the second insert is refused and the code
// uses the first. NULLs don't collide, so cancelled jobs are kept as history.
//
// Additive only. Existing live jobs get their key (one per parcel; if old data somehow had two
// live jobs for one parcel, only the earliest gets the key and the other is left untouched).
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("deliveries", "jobKey", { type: Sequelize.STRING(60), allowNull: true });
    await queryInterface.sequelize.query(`
      UPDATE deliveries d
      JOIN (SELECT MIN(id) AS keep FROM deliveries WHERE status <> 'CANCELLED' GROUP BY orderId, vendorId) k ON k.keep = d.id
      SET d.jobKey = CONCAT(d.orderId, ':', d.vendorId)
    `);
    await queryInterface.addIndex("deliveries", ["jobKey"], { unique: true, name: "deliveries_job_key_unique" });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex("deliveries", "deliveries_job_key_unique");
    await queryInterface.removeColumn("deliveries", "jobKey");
  },
};
