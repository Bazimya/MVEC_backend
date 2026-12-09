"use strict";

/**
 * Admin team: restricts an administrator to a role's permissions.
 * Additive only. An admin with no row keeps full access, so nothing changes
 * for the administrators that exist today.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const S = Sequelize;
    await queryInterface.createTable("admin_members", {
      id: { type: S.CHAR(24), primaryKey: true, allowNull: false },
      userId: { type: S.CHAR(24), allowNull: false, unique: true, references: { model: "users", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
      roleKey: { type: S.STRING(40), allowNull: false, defaultValue: "CUSTOM" },
      roleName: { type: S.STRING(80), allowNull: true, defaultValue: "" },
      permissions: { type: S.JSON, allowNull: true },
      status: { type: S.ENUM("ACTIVE", "SUSPENDED"), allowNull: false, defaultValue: "ACTIVE" },
      lastActiveAt: { type: S.DATE(3), allowNull: true },
      createdById: { type: S.CHAR(24), allowNull: true },
      updatedById: { type: S.CHAR(24), allowNull: true },
      createdAt: { type: S.DATE(3), allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP(3)") },
      updatedAt: { type: S.DATE(3), allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP(3)") },
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable("admin_members");
  },
};
