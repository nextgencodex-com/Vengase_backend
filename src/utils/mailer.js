const { Resend } = require('resend');
const logger = require('./logger');

let cachedApiKey = null;
let resendClient = null;

const getResendApiKey = () => String(process.env.RESEND_API_KEY || '').trim();

const getResendClient = () => {
  const apiKey = getResendApiKey();
  if (!apiKey) return null;
  if (!resendClient || cachedApiKey !== apiKey) {
    resendClient = new Resend(apiKey);
    cachedApiKey = apiKey;
  }
  return resendClient;
};

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const getResendErrorMessage = (result) => {
  if (!result) return 'Unknown error';
  if (result.error && typeof result.error === 'string') return result.error;
  if (result.error && result.error.message) return result.error.message;
  return 'Unknown error';
};

const sendResendEmail = async (payload, options = {}) => {
  const resend = getResendClient();
  if (!resend) {
    throw new Error('RESEND_API_KEY is not configured');
  }

  const primaryFrom = options.from || process.env.FROM_EMAIL || 'Vengase <orders@vengase.com>';
  const fallbackFrom = options.fallbackFrom || process.env.RESEND_FALLBACK_FROM || 'onboarding@resend.dev';
  const fallbackOnAnyError = Boolean(options.fallbackOnAnyError);

  const primaryResult = await resend.emails.send({
    ...payload,
    from: primaryFrom
  });

  const primaryErrorMsg = primaryResult?.error ? getResendErrorMessage(primaryResult) : '';
  const shouldFallback = Boolean(primaryResult?.error) && (
    fallbackOnAnyError ||
    primaryErrorMsg.toLowerCase().includes('domain is not verified')
  );

  if (!shouldFallback) {
    return { result: primaryResult, usedFrom: primaryFrom, usedFallback: false };
  }

  logger.warn(`Primary Resend sender failed (${primaryFrom}): ${primaryErrorMsg}. Retrying with fallback sender.`);
  const fallbackResult = await resend.emails.send({
    ...payload,
    from: fallbackFrom
  });

  if (fallbackOnAnyError && fallbackResult?.error) {
    throw new Error(
      `Primary sender failed: ${primaryErrorMsg} | Fallback sender failed: ${getResendErrorMessage(fallbackResult)}`
    );
  }

  return { result: fallbackResult, usedFrom: fallbackFrom, usedFallback: true };
};

module.exports = {
  getResendApiKey,
  getResendClient,
  escapeHtml,
  getResendErrorMessage,
  sendResendEmail
};
