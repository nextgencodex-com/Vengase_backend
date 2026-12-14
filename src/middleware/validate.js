/**
 * Unified Joi schema validation middleware.
 * Validates req[source] and writes Joi-coerced/defaulted values back onto req[source].
 */
const validate = (schema, source = 'body', options = {}) => (req, res, next) => {
  const { error, value } = schema.validate(req[source], options);

  if (error) {
    return res.status(400).json({
      success: false,
      error: error.details[0].message
    });
  }

  req[source] = value;
  return next();
};

module.exports = validate;
