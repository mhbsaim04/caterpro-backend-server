import SSLCommerzPayment from "sslcommerz-lts";

import { getDb } from "./db.js";

export function frontendOrigin() {
  return new URL(process.env.FRONTEND_ORIGIN || process.env.BETTER_AUTH_URL).origin;
}

export function backendBaseUrl() {
  const base = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`;
  return base.replace(/\/+$/, "");
}

export function getSslcz() {
  const storeId = process.env.SSLCOMMERZ_STORE_ID;
  const storePassword = process.env.SSLCOMMERZ_STORE_PASSWORD;
  if (!storeId || !storePassword) return null;
  const isLive = process.env.SSLCOMMERZ_IS_LIVE === "true";
  return new SSLCommerzPayment(storeId, storePassword, isLive);
}

export async function findTransactionByTranId(tranId) {
  if (!tranId) return null;
  return getDb().collection("transactions").findOne({ tranId: String(tranId) });
}

export async function markTransactionFailed(tranId, reason) {
  if (!tranId) return null;
  return getDb()
    .collection("transactions")
    .findOneAndUpdate(
      { tranId: String(tranId), status: "Pending" },
      {
        $set: {
          status: "Failed",
          failureReason: reason,
          updatedAt: new Date().toISOString(),
        },
      },
      { returnDocument: "after" }
    );
}

/**
 * Verifies a gateway payment server-side via SSLCommerz order validation and,
 * only on success, atomically marks the booking Paid. Safe to call from both
 * the browser success callback and the IPN webhook (idempotent): a booking
 * that is already Paid never gets a second successful transaction.
 */
export async function verifyAndSettle(tranId, valId) {
  const db = getDb();
  const transaction = await findTransactionByTranId(tranId);
  if (!transaction) {
    return { ok: false, reason: "Transaction not found.", transaction: null };
  }
  if (transaction.status === "Paid") {
    return { ok: true, reason: "Already settled.", transaction };
  }

  const sslcz = getSslcz();
  if (!sslcz) {
    return { ok: false, reason: "Payment gateway is not configured.", transaction };
  }
  if (!valId) {
    await markTransactionFailed(tranId, "Missing validation id from gateway.");
    return { ok: false, reason: "Missing validation id from gateway.", transaction };
  }

  let validation;
  try {
    validation = await sslcz.validate({ val_id: valId });
  } catch (error) {
    console.error("SSLCommerz validation request failed:", error?.message || error);
    return { ok: false, reason: "Gateway validation request failed.", transaction };
  }

  const status = String(validation?.status ?? "").toUpperCase();
  const amount = Number(validation?.amount);
  const tranMatches =
    validation?.tran_id == null || String(validation.tran_id) === String(tranId);
  const amountMatches =
    Number.isFinite(amount) && Math.abs(amount - Number(transaction.amount)) < 0.01;
  const currencyMatches =
    validation?.currency == null || String(validation.currency).toUpperCase() === "BDT";

  if (status !== "VALID" && status !== "VALIDATED") {
    await markTransactionFailed(tranId, `Gateway validation status: ${status || "unknown"}.`);
    return { ok: false, reason: "Payment was not validated by the gateway.", transaction };
  }
  if (!tranMatches || !amountMatches || !currencyMatches) {
    await markTransactionFailed(tranId, "Gateway response does not match this transaction.");
    return { ok: false, reason: "Gateway response does not match this transaction.", transaction };
  }

  const now = new Date().toISOString();
  const bookingUpdate = await db.collection("bookings").updateOne(
    { id: transaction.bookingId, paymentStatus: { $ne: "Paid" } },
    {
      $set: {
        status: "Paid",
        paymentStatus: "Paid",
        paidAt: now,
        paymentMethod: validation.card_type || validation.bank_tran_id ? validation.card_type || "SSLCommerz" : "SSLCommerz",
        paymentReference: validation.bank_tran_id || transaction.tranId,
        transactionId: transaction.id,
        tranId: transaction.tranId,
      },
    }
  );

  if (bookingUpdate.modifiedCount === 0) {
    const booking = await db.collection("bookings").findOne({ id: transaction.bookingId });
    if (booking?.paymentStatus === "Paid") {
      await markTransactionFailed(
        tranId,
        "Duplicate payment rejected: this booking already has a successful payment."
      );
      return {
        ok: false,
        reason: "This booking has already been paid.",
        transaction,
      };
    }
    return { ok: false, reason: "Booking could not be updated.", transaction };
  }

  const settled = await db
    .collection("transactions")
    .findOneAndUpdate(
      { tranId: String(tranId), status: { $ne: "Paid" } },
      {
        $set: {
          status: "Paid",
          paidAt: now,
          updatedAt: now,
          paymentMethod: validation.card_type || "SSLCommerz",
          paymentReference: validation.bank_tran_id || transaction.tranId,
          gateway: {
            valId: String(valId),
            bankTranId: validation.bank_tran_id ?? null,
            cardType: validation.card_type ?? null,
            cardIssuer: validation.card_issuer ?? null,
            storeAmount: validation.store_amount ?? null,
            validationStatus: status,
          },
        },
      },
      { returnDocument: "after" }
    );

  return { ok: true, reason: "Payment verified and settled.", transaction: settled };
}
