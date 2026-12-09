"use strict";

// Supplier Team / Staff, brought level with the seller's:
//   supplier_team_members      + permissions (JSON, NULL = the role's preset), lastActiveAt
//   supplier_team_activities   new: team changes and what team members do, per supplier
//
// Additive only: existing members keep their role's access (permissions stays NULL).
module.exports = {
  async up(queryInterface, S) {
    await queryInterface.addColumn("supplier_team_members", "permissions", { type: S.JSON, allowNull: true });
    await queryInterface.addColumn("supplier_team_members", "lastActiveAt", { type: S.DATE(3), allowNull: true });
    await queryInterface.createTable("supplier_team_activities", {
      id: { type: S.CHAR(24), primaryKey: true, allowNull: false },
      supplierId: { type: S.CHAR(24), allowNull: false, references: { model: "suppliers", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
      userId: { type: S.CHAR(24), allowNull: false },
      actorMemberId: { type: S.CHAR(24), allowNull: true },
      memberId: { type: S.CHAR(24), allowNull: true },
      action: { type: S.STRING(150), allowNull: false },
      detail: { type: S.STRING(300), allowNull: false, defaultValue: "" },
      method: { type: S.STRING(10), allowNull: false, defaultValue: "" },
      path: { type: S.STRING(300), allowNull: false, defaultValue: "" },
      createdAt: { type: S.DATE(3), allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP(3)") },
      updatedAt: { type: S.DATE(3), allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP(3)") },
    });
    await queryInterface.addIndex("supplier_team_activities", ["supplierId", "createdAt"]);
    await queryInterface.addIndex("supplier_team_activities", ["memberId", "createdAt"]);
  },

  async down(queryInterface) {
    await queryInterface.dropTable("supplier_team_activities");
    await queryInterface.removeColumn("supplier_team_members", "lastActiveAt");
    await queryInterface.removeColumn("supplier_team_members", "permissions");
  },
};
