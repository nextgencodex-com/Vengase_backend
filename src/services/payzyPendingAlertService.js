const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');
const { toTimestampMs } = require('../utils/timestamps');
const { escapeHtml, getResendApiKey, sendResendEmail } = require('../utils/mailer');

// Payzy confirms a payment only through the customer's browser, and we have no webhook or
// status API for it. If the customer pays and closes the tab, nothing tells the backend.
// So the admin is asked, once per order, to check Payzy. Orders are never marked paid here:
// setting "Paid" in admin confirms the payment and sends the usual confirmation emails.
const INTERVAL_MS = Number(process.env.PAYZY_ALERT_INTERVAL_MS) || 15 * 60 * 1000;
const MIN_AGE_MS = Number(process.env.PAYZY_ALERT_DELAY_MS) || 30 * 60 * 1000;
const MAX_AGE_MS = 72 * 60 * 60 * 1000;

let running = false;

const buildAlertHtml = (orders) => `
  <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; color: #333;">
    <h2>Payzy orders to check</h2>
    <p>These customers started a Payzy payment, but no result came back to the website.
    They may have paid and closed the page, or left without paying.</p>
    <table style="width: 100%; border-collapse: collapse;">
      <tr style="text-align: left; border-bottom: 2px solid #333;"><th>Order</th><th>Customer</th><th>Phone</th><th>Amount</th></tr>
      ${orders.map(({ id, order }) => `<tr style="border-bottom: 1px solid #ddd;">
        <td style="padding: 8px 4px;">${escapeHtml(id)}</td>
        <td>${escapeHtml(order.userName || order.userEmail || 'Not provided')}</td>
        <td>${escapeHtml(order.phone || 'Not provided')}</td>
        <td>LKR ${escapeHtml((Number(order.totalAmount) || 0).toFixed(2))}</td>
      </tr>`).join('')}
    </table>
    <p><strong>What to do:</strong> look up each order in your Payzy merchant account. If it was paid,
    set its payment status to "Paid" in the admin panel. The confirmation emails are then sent automatically.
    If it was not paid, no action is needed.</p>
  </div>`;

const alertPendingPayzyOrders = async (now = Date.now()) => {
  if (running) return { skipped: true };
  if (!getResendApiKey()) return { skipped: true, reason: 'no_resend_key' };
  running = true;
  try {
    const snapshot = await getFirestore().collection('orders')
      .where('paymentMethod', '==', 'payzy')
      .where('paymentStatus', '==', 'pending')
      .get();

    const due = snapshot.docs
      .map((doc) => ({ ref: doc.ref, order: doc.data(), id: doc.data().orderId || doc.id }))
      .filter(({ order }) => {
        const age = now - toTimestampMs(order.createdAt);
        return order.paymentMeta?.x_order_id && !order.payzyAlertSentAt &&
          order.orderStatus !== 'cancelled' && age >= MIN_AGE_MS && age <= MAX_AGE_MS;
      });
    if (due.length === 0) return { alerted: 0 };

    const { result } = await sendResendEmail({
      to: process.env.ADMIN_EMAIL || 'wevengase@gmail.com',
      subject: `Check Payzy: ${due.length} unconfirmed order${due.length === 1 ? '' : 's'}`,
      html: buildAlertHtml(due)
    });
    if (!result || result.error || !result.data?.id) {
      throw new Error(result?.error?.message || 'Resend did not accept the alert');
    }

    // Flag only after the email is accepted, so a failed send is retried next run.
    await Promise.all(due.map(({ ref }) => ref.update({ payzyAlertSentAt: new Date(now) })));
    logger.info(`[PayzyAlert] Asked admin to check ${due.length} order(s)`);
    return { alerted: due.length };
  } catch (err) {
    logger.error(`[PayzyAlert] Run failed: ${err.message}`);
    return { alerted: 0, failed: true };
  } finally {
    running = false;
  }
};

const startPayzyPendingAlerts = () => {
  if (!process.env.PAYZY_SECRET_KEY || !getResendApiKey()) {
    logger.warn('[PayzyAlert] Payzy or Resend not configured; alerts not started');
    return null;
  }
  const timer = setInterval(() => alertPendingPayzyOrders(), INTERVAL_MS);
  timer.unref();
  // Also run shortly after startup: the host may put an idle app to sleep between visits.
  setTimeout(() => alertPendingPayzyOrders(), 45 * 1000).unref();
  return timer;
};

module.exports = { alertPendingPayzyOrders, startPayzyPendingAlerts };
