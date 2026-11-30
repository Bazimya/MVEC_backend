"use strict";

// The order → vendor → delivery person → buyer workflow.
//
// Additive only: nothing is dropped or reset, and no history is invented.
//  - orders: when the seller accepted, prepared and packaged the order.
//  - deliveries: the smallest vehicle the seller needs, the pickup code the
//    seller verifies, and where the money stands after the buyer's code.
//  - riders: vehicles become bicycle / motorcycle / car. MOTORBIKE is renamed
//    MOTORCYCLE; ON_FOOT is gone (those riders become BICYCLE, the smallest
//    vehicle, so they can still sign in; they should confirm their vehicle).
//  - order_events: an append-only record of everything that happens to an order.
module.exports = {
  async up(queryInterface, Sequelize) {
    const S = Sequelize;
    const date = { type: S.DATE(3), allowNull: true };
    const q = (sql) => queryInterface.sequelize.query(sql);

    await queryInterface.addColumn("orders", "acceptedAt", date);
    await queryInterface.addColumn("orders", "preparedAt", date);
    await queryInterface.addColumn("orders", "packagedAt", date);

    await queryInterface.addColumn("deliveries", "minVehicle", { type: S.ENUM("BICYCLE", "MOTORCYCLE", "CAR"), allowNull: false, defaultValue: "BICYCLE" });
    await queryInterface.addColumn("deliveries", "pickupCode", { type: S.STRING(8), allowNull: true });
    await queryInterface.addColumn("deliveries", "pickupCodeExpiresAt", date);
    await queryInterface.addColumn("deliveries", "pickupCodeAttempts", { type: S.INTEGER, allowNull: false, defaultValue: 0 });
    await queryInterface.addColumn("deliveries", "pickupVerifiedAt", date);
    await queryInterface.addColumn("deliveries", "pickupVerifiedById", { type: S.CHAR(24), allowNull: true });
    await queryInterface.addColumn("deliveries", "settlementStatus", { type: S.ENUM("NONE", "PENDING", "SETTLING", "SETTLED", "FAILED"), allowNull: false, defaultValue: "NONE" });
    await queryInterface.addColumn("deliveries", "settlementError", { type: S.STRING(300), allowNull: true });
    await queryInterface.addColumn("deliveries", "settledAt", date);
    await queryInterface.addColumn("deliveries", "releaseReason", { type: S.STRING(300), allowNull: true });
    await queryInterface.addColumn("deliveries", "arrivingAlertedAt", date);
    // Parcels delivered before this were paid out inside the same step as the buyer's code.
    await q("UPDATE deliveries SET settlementStatus = 'SETTLED', settledAt = deliveredAt WHERE status = 'DELIVERED'");

    // Vehicles: widen, convert, narrow.
    await q("ALTER TABLE riders MODIFY vehicleType ENUM('MOTORBIKE','MOTORCYCLE','BICYCLE','CAR','ON_FOOT') NOT NULL DEFAULT 'MOTORBIKE'");
    await q("UPDATE riders SET vehicleType = 'MOTORCYCLE' WHERE vehicleType = 'MOTORBIKE'");
    await q("UPDATE riders SET vehicleType = 'BICYCLE' WHERE vehicleType = 'ON_FOOT'");
    await q("ALTER TABLE riders MODIFY vehicleType ENUM('MOTORCYCLE','BICYCLE','CAR') NOT NULL DEFAULT 'MOTORCYCLE'");

    await queryInterface.createTable("order_events", {
      id: { type: S.CHAR(24), primaryKey: true, allowNull: false },
      orderId: { type: S.CHAR(24), allowNull: false },
      deliveryId: { type: S.CHAR(24), allowNull: true },
      event: { type: S.STRING(40), allowNull: false },
      fromStatus: { type: S.STRING(40), allowNull: true },
      toStatus: { type: S.STRING(40), allowNull: true },
      actorId: { type: S.CHAR(24), allowNull: true },
      actorRole: { type: S.STRING(30), allowNull: true },
      reason: { type: S.STRING(500), allowNull: true },
      reference: { type: S.STRING(80), allowNull: true },
      meta: { type: S.JSON, allowNull: true },
      createdAt: { type: S.DATE(3), allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP(3)") },
    });
    await queryInterface.addIndex("order_events", ["orderId", "createdAt"]);
    await queryInterface.addIndex("order_events", ["event", "createdAt"]);
    // Best effort: where the database user may create triggers, rows can't be edited afterwards.
    // (Deleting is left alone so test databases can be emptied.)
    await q("CREATE TRIGGER order_events_no_update BEFORE UPDATE ON order_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'order_events rows are never edited'")
      .catch((e) => console.warn(`[migration] order_events is append-only in code only (no trigger: ${e.message})`));
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q("DROP TRIGGER IF EXISTS order_events_no_update").catch(() => {});
    await queryInterface.dropTable("order_events");
    await q("ALTER TABLE riders MODIFY vehicleType ENUM('MOTORBIKE','MOTORCYCLE','BICYCLE','CAR','ON_FOOT') NOT NULL DEFAULT 'MOTORCYCLE'");
    await q("UPDATE riders SET vehicleType = 'MOTORBIKE' WHERE vehicleType = 'MOTORCYCLE'");
    await q("ALTER TABLE riders MODIFY vehicleType ENUM('MOTORBIKE','BICYCLE','CAR','ON_FOOT') NOT NULL DEFAULT 'MOTORBIKE'");
    for (const column of ["arrivingAlertedAt", "releaseReason", "settledAt", "settlementError", "settlementStatus", "pickupVerifiedById", "pickupVerifiedAt", "pickupCodeAttempts", "pickupCodeExpiresAt", "pickupCode", "minVehicle"]) {
      await queryInterface.removeColumn("deliveries", column);
    }
    for (const column of ["packagedAt", "preparedAt", "acceptedAt"]) await queryInterface.removeColumn("orders", column);
  },
};
