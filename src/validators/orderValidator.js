const Joi = require('joi');

const orderSchema = Joi.object({
  userEmail: Joi.string().email().required(),
  userName: Joi.string().required().min(2).max(100),
  phone: Joi.string().required().min(7).max(25),
  items: Joi.array().items(Joi.object({
    productId: Joi.any().required(),
    name: Joi.string().required(),
    price: Joi.number().required().min(0),
    quantity: Joi.number().integer().required().min(1),
    size: Joi.string().optional().allow(''),
    color: Joi.string().optional().allow(''),
    img: Joi.string().optional().allow('')
  })).min(1).required(),
  subtotalAmount: Joi.number().optional().min(0),
  shippingAmount: Joi.number().optional().min(0),
  discountAmount: Joi.number().optional().min(0),
  promoCode: Joi.string().optional().allow(''),
  totalAmount: Joi.number().required().min(0),
  shippingAddress: Joi.object({
    address: Joi.string().required().min(5).max(500),
    city: Joi.string().required().min(2).max(100),
    postalCode: Joi.string().required().min(3).max(10),
    country: Joi.string().default('Sri Lanka')
  }).required(),
  paymentMethod: Joi.string().optional().allow(''),
  notes: Joi.string().optional().allow('').max(500)
});

const orderStatusUpdateSchema = Joi.object({
  status: Joi.string().required().valid('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled')
});

const paymentStatusUpdateSchema = Joi.object({
  status: Joi.string().required().valid('pending', 'completed', 'failed', 'refunded', 'paid')
});

const validateOrder = (req, res, next) => {
  const { error, value } = orderSchema.validate(req.body);
  
  if (error) {
    return res.status(400).json({
      success: false,
      error: error.details[0].message
    });
  }
  
  req.body = value;
  next();
};

const validateOrderStatusUpdate = (req, res, next) => {
  const { error, value } = orderStatusUpdateSchema.validate(req.body);
  
  if (error) {
    return res.status(400).json({
      success: false,
      error: error.details[0].message
    });
  }
  
  req.body = value;
  next();
};

const validatePaymentStatusUpdate = (req, res, next) => {
  const { error, value } = paymentStatusUpdateSchema.validate(req.body);
  
  if (error) {
    return res.status(400).json({
      success: false,
      error: error.details[0].message
    });
  }
  
  req.body = value;
  next();
};

module.exports = {
  validateOrder,
  validateOrderStatusUpdate,
  validatePaymentStatusUpdate
};
