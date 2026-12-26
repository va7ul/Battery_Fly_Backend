/**
 * Разовий скрипт: заповнити promClientId і promPaymentOptionId у вже
 * імпортованих замовленнях Prom.
 *
 * Навіщо. Обидва поля з'явились разом з автоповідомленнями. Нові замовлення
 * імпорт заповнює сам, а в тих, що вже лежать у базі, вони порожні — і без
 * них автоповідомлення не знало б ні до якого діалогу писати (promClientId),
 * ні який текст готувати (promPaymentOptionId).
 *
 * ⚠️ Беремо з promRaw, яке ми зберігаємо цілком, — тобто в Prom скрипт НЕ
 * ходить узагалі. Жодного мережевого запиту, жодного ліміту, і прогнати його
 * можна скільки завгодно разів.
 *
 * ⚠️ Нічого не надсилає. Чернетки готує крон, і лише для свіжих замовлень
 * (вікно в jobs/promAutoMessagesJob) — історія після цього скрипта мовчки
 * лишиться історією, а не перетвориться на чергу з сотень повідомлень.
 *
 * ⚠️ Ідемпотентний: заповнює лише там, де порожньо. Замовлення, де поле вже
 * стоїть, не чіпає — навіть якщо promRaw каже інше (його могли виправити
 * руками, і це рішення людини).
 *
 * ЗАПУСК (з кореня бека, DB_HOST у .env вказує на потрібну базу):
 *   node scripts/backfill-prom-client-id.js --dry-run
 *   node scripts/backfill-prom-client-id.js
 */

require('dotenv').config();
const mongoose = require('mongoose');

const { Order } = require('../models/order');
const { PROM_SOURCE } = require('../helpers/prom');

const сухий = process.argv.includes('--dry-run');

// Що можна дістати з сирого замовлення Prom.
function зPromRaw(raw) {
  if (!raw || typeof raw !== 'object') {
    return { clientId: null, paymentOptionId: null };
  }

  return {
    clientId: Number(raw.client_id || (raw.client && raw.client.id)) || null,
    paymentOptionId: (raw.payment_option && Number(raw.payment_option.id)) || null,
  };
}

async function main() {
  const { DB_HOST } = process.env;

  if (!DB_HOST) {
    console.error('DB_HOST не заданий — нема куди підключатись');
    process.exit(1);
  }

  await mongoose.connect(DB_HOST);
  console.log(сухий ? '— СУХИЙ ПРОГІН, нічого не змінюю —\n' : '— БОЙОВИЙ ПРОГІН —\n');

  const кандидати = await Order.find({
    source: PROM_SOURCE,
    $or: [
      { promClientId: null },
      { promPaymentOptionId: null },
      { promClientId: { $exists: false } },
      { promPaymentOptionId: { $exists: false } },
    ],
  });

  console.log(`замовлень Prom із порожніми полями: ${кандидати.length}`);

  if (кандидати.length === 0) {
    console.log('усе вже заповнено — робити нічого');
    await mongoose.disconnect();

    return;
  }

  const підсумок = { заповнено: 0, безRaw: 0, частково: 0 };

  for (const замова of кандидати) {
    const { clientId, paymentOptionId } = зPromRaw(замова.promRaw);
    const поля = {};

    if (!замова.promClientId && clientId) {
      поля.promClientId = clientId;
    }

    if (!замова.promPaymentOptionId && paymentOptionId) {
      поля.promPaymentOptionId = paymentOptionId;
    }

    if (Object.keys(поля).length === 0) {
      // ⚠️ Таке буває й це не помилка: promRaw з'явилось пізніше за частину
      // замовлень. Їх автоповідомлення просто обходять — історію ми все одно
      // не вітаємо.
      підсумок.безRaw += 1;
      continue;
    }

    if (!поля.promClientId && !замова.promClientId) {
      підсумок.частково += 1;
    }

    if (сухий) {
      console.log(
        `  [сухий] №${замова.numberOfOrder}: ${Object.entries(поля)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')}`
      );
      підсумок.заповнено += 1;
      continue;
    }

    // eslint-disable-next-line no-await-in-loop
    await Order.updateOne({ _id: замова._id }, { $set: поля });
    підсумок.заповнено += 1;
  }

  console.log(
    `\nпідсумок: ${сухий ? 'заповнилось би' : 'заповнено'} ${підсумок.заповнено}, ` +
      `без даних у promRaw ${підсумок.безRaw}`
  );

  if (підсумок.частково > 0) {
    console.log(
      `⚠️ у ${підсумок.частково} замовленнях немає client_id навіть у promRaw — ` +
        'їм автоповідомлення не підуть (нема до якого діалогу писати)'
    );
  }

  await mongoose.disconnect();
}

main().catch(async error => {
  console.error('ПОМИЛКА:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
