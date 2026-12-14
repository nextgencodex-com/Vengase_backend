#!/usr/bin/env node
/**
 * Send Verified Buyer review request emails to eligible past Vengase customers via Resend.
 *
 * Usage:
 *   node scripts/sendReviewRequests.js --dry-run
 *   node scripts/sendReviewRequests.js --send --limit=50
 *   node scripts/sendReviewRequests.js --send --delivered-only --promo=THANKYOU10
 */
require('dotenv').config();
const { initializeFirebase } = require('../config/firebase');
const { runReviewRequestCampaign } = require('../src/services/reviewRequestService');

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(`--${name}`);
const getArgValue = (name, fallback) => {
  const prefix = `--${name}=`;
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : fallback;
};

const shouldSend = hasFlag('send');
const dryRun = !shouldSend || hasFlag('dry-run');
const deliveredOnly = hasFlag('delivered-only');
const limit = parseInt(getArgValue('limit', '50'), 10) || 50;
const promoCode = getArgValue('promo', '');

(async () => {
  try {
    initializeFirebase();
    console.log(
      dryRun
        ? `[DRY RUN] Scanning up to ${limit} eligible past orders (deliveredOnly=${deliveredOnly})...`
        : `[LIVE SEND] Sending review requests to up to ${limit} eligible past buyers (deliveredOnly=${deliveredOnly}${promoCode ? `, promo=${promoCode}` : ''})...`
    );

    const result = await runReviewRequestCampaign({
      dryRun,
      limit,
      includeConfirmedPaid: !deliveredOnly,
      promoCode
    });

    console.log(`\nEligible recipients: ${result.eligibleCount}`);
    if (result.recipients.length > 0) {
      result.recipients.forEach((r, idx) => {
        const itemNames = r.items.map((i) => i.name).join(', ');
        console.log(`  ${idx + 1}. ${r.customerName} <${r.email}> | Order #${r.orderId} (${r.orderStatus}) | ${itemNames}`);
      });
    }

    if (dryRun) {
      console.log('\nDry run complete. Re-run with --send to actually send these emails.');
    } else {
      console.log(`\nDone! Sent: ${result.sent}, Failed: ${result.failed}`);
      if (result.errors?.length) {
        console.error('Errors:', result.errors);
      }
    }
    process.exit(0);
  } catch (err) {
    console.error('Review request campaign failed:', err.message);
    process.exit(1);
  }
})();
