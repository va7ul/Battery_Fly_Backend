const { Schema, model } = require('mongoose');

// Картка товару Prom, про який питає покупець у чаті.
//
// ⚠️ Кеш, а не дзеркало каталогу. У повідомленні Prom дає сам лише номер
// товару й мініатюру — ні назви, ні ціни. Тягнути `/products/{id}` на кожне
// відкриття розмови означало б зайвий похід у чужий API (≈400 мс) щоразу,
// коли менеджер гортає історію, і в одній довгій розмові таких походів було
// б стільки ж, скільки звернень покупця.
//
// ⚠️ Ціна тут МОЖЕ відстати: оновлюємо раз на добу. Для чату цього досить —
// менеджер бачить, про що мова, а не виставляє рахунок. Де рахується
// грошима, беремо дані з Prom наживо.
const promProductSchema = new Schema(
  {
    productId: { type: Number, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    price: { type: Number, default: 0 },
    currency: { type: String, default: 'UAH' },
    sku: { type: String, default: '' },
    imageUrl: { type: String, default: '' },
    presence: { type: String, default: '' },
    // Коли востаннє питали Prom. За ним вирішуємо, чи час оновити.
    refreshedAt: { type: Date, default: Date.now },
  },
  { versionKey: false, timestamps: true }
);

const PromProduct = model('promProduct', promProductSchema);

module.exports = { PromProduct };
