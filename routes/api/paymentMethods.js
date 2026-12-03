const express = require('express');
const ctrl = require('../../controllers/orders');

const router = express.Router();

// GET /api/payment-methods — які способи оплати магазин приймає зараз.
//
// ⚠️ Публічна навмисно: її читає checkout клієнта ще до створення замовлення.
// Віддає лише прапорці, нічого з решти налаштувань.
router.get('/', ctrl.getPaymentMethodsPublic);

module.exports = router;
