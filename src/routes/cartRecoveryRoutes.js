const express = require('express');
const Joi = require('joi');
const router = express.Router();
const validate = require('../middleware/validate');
const { optionalAuth } = require('../middleware/auth');
const { saveCartCheckpoint } = require('../services/abandonedCartService');
const logger = require('../utils/logger');

const checkpointSchema = Joi.object({
  email: Joi.string().trim().email().max(254).required(),
  userName: Joi.string().trim().max(80).allow('').optional(),
  subtotalAmount: Joi.number().min(0).optional(),
  items: Joi.array()
    .items(
      Joi.object({
        productId: Joi.alternatives().try(Joi.string(), Joi.number()).optional(),
        id: Joi.alternatives().try(Joi.string(), Joi.number()).optional(),
        name: Joi.string().trim().max(150).required(),
        price: Joi.number().min(0).required(),
        quantity: Joi.number().integer().min(1).max(100).default(1),
        size: Joi.string().trim().max(20).allow('').optional(),
        color: Joi.string().trim().max(40).allow('').optional(),
        img: Joi.string().trim().max(500).allow('').optional()
      })
    )
    .min(1)
    .max(20)
    .required()
});

router.post('/checkpoint', optionalAuth, validate(checkpointSchema), async (req, res) => {
  try {
    await saveCartCheckpoint({
      email: req.body.email,
      userName: req.body.userName,
      userId: req.user?.uid || null,
      items: req.body.items,
      subtotalAmount: req.body.subtotalAmount
    });
    return res.status(200).json({ success: true });
  } catch (error) {
    logger.warn(`[CartRecovery] Checkpoint save failed: ${error.message}`);
    return res.status(200).json({ success: false });
  }
});

module.exports = router;
