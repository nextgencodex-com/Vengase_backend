require('dotenv').config();
const { initializeFirebase } = require('./config/firebase');
const logger = require('./src/utils/logger');
const { createApp, parseTrustProxy } = require('./src/app');

const PORT = process.env.PORT || 5000;

// Initialize Firebase
initializeFirebase();

const app = createApp({ rootDir: __dirname });
app.parseTrustProxy = parseTrustProxy;

// Start server (skip auto-listen when imported by test runner)
if (require.main === module) {
  app.listen(PORT, () => {
    logger.info(`🚀 Server running on port ${PORT}`);
    logger.info(`📱 Environment: ${process.env.NODE_ENV}`);
    logger.info(`🔗 Health check: http://localhost:${PORT}/health`);
    require('./src/services/mintpayReconciler').startMintpayReconciler();
    require('./src/services/payzyPendingAlertService').startPayzyPendingAlerts();
    require('./src/services/abandonedCartService').startAbandonedCartScheduler();
    require('./src/services/reviewRequestService').startReviewRequestScheduler();
  });
}

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info('SIGTERM received. Shutting down gracefully...');
  process.exit(0);
});

process.on('SIGINT', () => {
  logger.info('SIGINT received. Shutting down gracefully...');
  process.exit(0);
});

module.exports = app;
