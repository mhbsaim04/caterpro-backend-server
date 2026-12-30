import nodemailer from "nodemailer";

/**
 * Best-effort email notifications.
 *
 * Configure via environment (see .env.example):
 *   SMTP_HOST (default smtp.gmail.com), SMTP_PORT (default 587),
 *   SMTP_SECURE (true only for port 465), SMTP_USER, SMTP_PASS (Gmail App
 *   Password), MAIL_FROM (optional, defaults to SMTP_USER).
 *
 * When SMTP is not configured, emails are logged instead of sent and no
 * error is thrown, so booking/payment flows never break because of mail.
 */

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;
  const user = process.env.SMTP_USER || process.env.MAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.MAIL_PASS;
  if (!user || !pass) return null;

  const port = Number(process.env.SMTP_PORT || 587);
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port,
    secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : port === 465,
    auth: { user, pass },
  });
  return transporter;
}

export function isEmailConfigured() {
  return Boolean(getTransporter());
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function money(amount) {
  return `৳${Number(amount || 0).toLocaleString("en-BD")}`;
}

export async function sendEmail({ to, subject, text, html }) {
  if (!to) return { sent: false, disabled: true };
  const mailer = getTransporter();
  if (!mailer) {
    console.log(`[mail:disabled] To: ${to} | Subject: ${subject}`);
    return { sent: false, disabled: true };
  }
  const from =
    process.env.MAIL_FROM ||
    `"CaterPro" <${process.env.SMTP_USER || process.env.MAIL_USER}>`;
  try {
    await mailer.sendMail({ from, to, subject, text, html });
    console.log(`[mail:sent] To: ${to} | Subject: ${subject}`);
    return { sent: true };
  } catch (error) {
    console.error(`[mail:failed] To: ${to} | ${error?.message || error}`);
    return { sent: false, error };
  }
}

function bookingDetailsText(booking) {
  return [
    `Booking Reference: ${booking.id}`,
    `Package: ${booking.packageTitle}`,
    `Event: ${booking.eventType} on ${booking.eventDate}`,
    `Location: ${booking.eventLocation}`,
    `Guests: ${booking.guestCount} × ${money(booking.pricePerGuest)} + ${money(booking.serviceFee)} service fee`,
    `Total Quotation: ${money(booking.totalAmount)}`,
    booking.specialRequirements ? `Special Requirements: ${booking.specialRequirements}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function bookingDetailsHtml(booking) {
  const rows = [
    ["Booking Reference", booking.id],
    ["Package", booking.packageTitle],
    ["Event", `${booking.eventType} on ${booking.eventDate}`],
    ["Location", booking.eventLocation],
    ["Guests", `${booking.guestCount} × ${money(booking.pricePerGuest)} + ${money(booking.serviceFee)} service fee`],
    ["Total Quotation", money(booking.totalAmount)],
  ];
  if (booking.specialRequirements) {
    rows.push(["Special Requirements", booking.specialRequirements]);
  }
  return `<table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">
    ${rows
      .map(
        ([label, value]) =>
          `<tr><td style="padding:4px 12px 4px 0;color:#666">${escapeHtml(label)}</td><td style="padding:4px 0;font-weight:bold">${escapeHtml(value)}</td></tr>`
      )
      .join("")}
  </table>`;
}

function wrapHtml(title, intro, booking) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px">
    <h2 style="color:#ea580c;margin:0 0 8px">CaterPro</h2>
    <h3 style="margin:0 0 8px">${escapeHtml(title)}</h3>
    <p style="color:#444;line-height:1.5">${escapeHtml(intro)}</p>
    ${bookingDetailsHtml(booking)}
    <p style="color:#888;font-size:12px;margin-top:16px">Manage this booking from your CaterPro dashboard.</p>
  </div>`;
}

/** 1) Booking request submitted — confirm to customer, alert the manager. */
export async function sendBookingRequestEmails(booking) {
  try {
    await Promise.all([
      sendEmail({
        to: booking.customerEmail,
        subject: `Booking request submitted — ${booking.id}`,
        text: `Hi ${booking.customerName},\n\nYour booking request has been submitted to ${booking.catererName}. We will email you when the catering manager confirms your quotation.\n\n${bookingDetailsText(booking)}`,
        html: wrapHtml(
          "Booking Request Submitted",
          `Your booking request has been sent to ${booking.catererName}. We will email you when the catering manager confirms your quotation.`,
          booking
        ),
      }),
      sendEmail({
        to: booking.catererEmail,
        subject: `New booking request — ${booking.id}`,
        text: `Hi ${booking.catererName},\n\nYou received a new booking request from ${booking.customerName}. Please review and accept or reject it from your dashboard.\n\n${bookingDetailsText(booking)}`,
        html: wrapHtml(
          "New Booking Request Received",
          `${booking.customerName} requested this package. Please review and accept or reject the request from your manager dashboard.`,
          booking
        ),
      }),
    ]);
  } catch (error) {
    console.error("[mail] booking request emails failed:", error?.message || error);
  }
}

/** 2) Quotation received — manager accepted, booking Confirmed (no payment yet). */
export async function sendQuotationConfirmedEmail(booking) {
  try {
    await sendEmail({
      to: booking.customerEmail,
      subject: `Quotation received — booking confirmed (${booking.id})`,
      text: `Hi ${booking.customerName},\n\nGreat news! ${booking.catererName} accepted your booking and confirmed the quotation below. No upfront payment is required — you will pay in full after the event is completed.\n\n${bookingDetailsText(booking)}`,
      html: wrapHtml(
        "Quotation Received — Booking Confirmed",
        `${booking.catererName} accepted your booking and confirmed the quotation below. No upfront payment is required — you pay in full after the event is Completed.`,
        booking
      ),
    });
  } catch (error) {
    console.error("[mail] quotation email failed:", error?.message || error);
  }
}

/** Event marked Completed — payment unlocked (customer action reminder). */
export async function sendEventCompletedEmail(booking) {
  try {
    await sendEmail({
      to: booking.customerEmail,
      subject: `Event completed — payment unlocked (${booking.id})`,
      text: `Hi ${booking.customerName},\n\n${booking.catererName} marked your event as Completed. You can now pay the full amount ${money(booking.totalAmount)} securely online from your booking page.\n\n${bookingDetailsText(booking)}`,
      html: wrapHtml(
        "Event Completed — Payment Unlocked",
        `${booking.catererName} marked your event as Completed. You can now pay ${money(booking.totalAmount)} in full from your booking page.`,
        booking
      ),
    });
  } catch (error) {
    console.error("[mail] event completed email failed:", error?.message || error);
  }
}

/** 3) Payment completed (verified) — confirm to customer, notify manager. */
export async function sendPaymentCompletedEmails(booking, transaction) {
  try {
    const reference = transaction?.paymentReference || transaction?.tranId || booking.id;
    const method = transaction?.paymentMethod || booking.paymentMethod || "SSLCommerz";
    await Promise.all([
      sendEmail({
        to: booking.customerEmail,
        subject: `Payment successful — ${booking.id}`,
        text: `Hi ${booking.customerName},\n\nYour payment of ${money(booking.totalAmount)} via ${method} has been verified successfully. Thank you for choosing CaterPro!\nReference: ${reference}\n\n${bookingDetailsText(booking)}`,
        html: wrapHtml(
          "Payment Successful",
          `Your payment of ${money(booking.totalAmount)} via ${method} has been verified successfully. Reference: ${reference}`,
          booking
        ),
      }),
      sendEmail({
        to: booking.catererEmail,
        subject: `Payment received — ${booking.id}`,
        text: `Hi ${booking.catererName},\n\nYou received ${money(booking.totalAmount)} from ${booking.customerName} for booking ${booking.id} via ${method}.\nReference: ${reference}\n\n${bookingDetailsText(booking)}`,
        html: wrapHtml(
          "Payment Received",
          `You received ${money(booking.totalAmount)} from ${booking.customerName} via ${method}. Reference: ${reference}`,
          booking
        ),
      }),
    ]);
  } catch (error) {
    console.error("[mail] payment emails failed:", error?.message || error);
  }
}
