/**
 * Разовий скрипт: рознести покупця й отримувача в замовленнях із Prom.
 *
 * Навіщо. Prom віддає ТРИ різні набори даних про людей, а ми зберігали з них
 * суміш: ім'я з `client` (власник акаунта, тобто покупець) і телефон із
 * верхнього рівня (а там Prom віддає дані ОТРИМУВАЧА). Накладна через це
 * виписувалась на ім'я однієї людини з номером іншої — у 13 замовленнях із
 * 340. У CRM клієнтом ставав той, хто просто забирав посилку.
 *
 * Скрипт робить три речі:
 *   1. firstName / lastName / tel  → ПОКУПЕЦЬ (`client` із promRaw);
 *   2. promRecipient               → ОТРИМУВАЧ (`delivery_recipient`), або
 *                                    null, якщо його не задали;
 *   3. contactId                   → клієнт CRM за телефоном ПОКУПЦЯ.
 *
 * ⚠️ У PROM НЕ ХОДИТЬ ЖОДНОГО ЗАПИТУ. Усе береться з `promRaw` — сирого
 * замовлення, яке імпорт зберіг разом із рештою полів. Це важливо не лише
 * заради швидкості: ковзне вікно імпорту — сім днів, тож замовлення, яке
 * давно не мінялось, наступний прохід не перечитає НІКОЛИ, і без цього
 * скрипта воно лишилось би з переплутаними даними назавжди.
 *
 * ⚠️ Ідемпотентний: другий запуск нічого не змінює, бо порівнює з тим, що
 * вже лежить у базі, і пропускає збіги.
 *
 * ⚠️ ПЕРЕПРИВ'ЯЗКА CRM — рішення власника, і воно не безкоштовне. Замовлення
 * переїде з картки отримувача на картку покупця, а якщо покупця в CRM ще
 * немає — заведеться новий клієнт. Саме тому спершу --dry-run: він показує
 * кожну таку пару поіменно.
 *
 * ЗАПУСК (з кореня бека, DB_HOST у .env вказує на потрібну базу):
 *   node scripts/backfill-prom-recipient.js --dry-run
 *   node scripts/backfill-prom-recipient.js
 *   node scripts/backfill-prom-recipient.js --no-crm   (без переприв'язки)
 */

require('dotenv').config();
const mongoose = require('mongoose');

const { Order } = require('../models/order');
const { Contact } = require('../models/contact');
const { покупець, отримувач, PROM_SOURCE } = require('../helpers/prom');
const { attachContactToOrder } = require('../helpers/contacts');
const { normalizePhone } = require('../helpers/phone');

const сухий = process.argv.includes('--dry-run');
const безCRM = process.argv.includes('--no-crm');

const обрізати = (т, n = 26) => String(т || '—').slice(0, n);

// Чи змінився отримувач. Порівнюємо по полях, а не JSON.stringify: у базі
// лежить документ Mongoose із власними службовими ключами.
function такийСамийОтримувач(було, стало) {
  if (!було && !стало) {
    return true;
  }

  if (!було || !стало) {
    return false;
  }

  return ['lastName', 'firstName', 'middleName', 'phone'].every(
    поле => String(було[поле] || '') === String(стало[поле] || '')
  );
}

(async () => {
  const { DB_HOST } = process.env;

  if (!DB_HOST) {
    console.error('DB_HOST не заданий — нема до чого підключатись');
    process.exit(1);
  }

  await mongoose.connect(DB_HOST);
  console.info(сухий ? '— СУХИЙ ПРОГІН, нічого не змінюю —\n' : '— БОЙОВИЙ ПРОГІН —\n');

  const замовлення = await Order.find({ source: PROM_SOURCE }).lean();

  const підсумок = {
    усього: замовлення.length,
    безСирого: 0,
    людиниЗмінились: 0,
    отримувачЗаведений: 0,
    отримувачівРізних: 0,
    crmПереприв: 0,
    crmНовихКлієнтів: 0,
    безЗмін: 0,
  };

  const рядки = [];
  const crmРядки = [];

  for (const з of замовлення) {
    if (!з.promRaw) {
      // Такого бути не повинно: promRaw пишеться з першого ж імпорту. Але
      // мовчки пропустити — гірше, ніж сказати вголос: без сирого замовлення
      // відновити покупця з отримувача вже нізвідки.
      підсумок.безСирого += 1;
      рядки.push(`  ⚠️ №${з.numberOfOrder}: немає promRaw — пропущено`);
      continue;
    }

    const { first, last, phone } = покупець(з.promRaw);
    const новийОтримувач = отримувач(з.promRaw);

    const людинаІнша =
      String(з.firstName || '') !== (first || '—') ||
      String(з.lastName || '') !== (last || '—') ||
      String(з.tel || '') !== String(phone || '');

    const отримувачІнший = !такийСамийОтримувач(з.promRecipient, новийОтримувач);

    // ⚠️ CRM перевіряємо НЕЗАЛЕЖНО від того, чи змінились поля людини.
    // Замовлення може мати вже правильного покупця й при цьому висіти без
    // клієнта (або на чужому) — і раннім виходом ми б його не побачили.
    const crm = безCRM ? null : await перевіритиCRM(з, { first, last, phone });

    if (!людинаІнша && !отримувачІнший && !crm) {
      підсумок.безЗмін += 1;
      continue;
    }

    const $set = {
      firstName: first || '—',
      lastName: last || '—',
      tel: phone || '',
      promRecipient: новийОтримувач,
    };

    if (людинаІнша) {
      підсумок.людиниЗмінились += 1;
      рядки.push(
        `  №${з.numberOfOrder}: покупець «${обрізати(з.lastName + ' ' + з.firstName)}» ${обрізати(з.tel, 14)}` +
          ` → «${обрізати(last + ' ' + first)}» ${обрізати(phone, 14)}`
      );
    }

    if (новийОтримувач) {
      підсумок.отримувачЗаведений += 1;

      // Отримувач, який НЕ збігається з покупцем, — саме той випадок, заради
      // якого все це робиться: тільки в ньому накладна виписувалась не на ту
      // людину.
      const різний =
        normalizePhone(новийОтримувач.phone) !== normalizePhone(phone) ||
        новийОтримувач.name !== [last, first].filter(Boolean).join(' ');

      if (різний) {
        підсумок.отримувачівРізних += 1;
        рядки.push(
          `     ↳ ІНШИЙ ОТРИМУВАЧ: «${обрізати(новийОтримувач.name)}» ${обрізати(новийОтримувач.phone, 14)}`
        );
      }
    }

    let новийContactId = null;

    if (crm) {
      підсумок.crmПереприв += 1;
      if (crm.новий) підсумок.crmНовихКлієнтів += 1;

      crmРядки.push(
        `  №${з.numberOfOrder}: «${обрізати(crm.булоІмʼя, 28)}»` +
          ` → «${обрізати(last + ' ' + first, 28)}» ${обрізати(phone, 14)}${crm.новий ? '  (НОВИЙ клієнт)' : ''}`
      );

      if (!сухий) {
        новийContactId = await attachContactToOrder({
          tel: phone,
          firstName: first,
          lastName: last,
          email: з.email || '',
          type: 'prom',
        });
      }
    }

    if (!сухий) {
      if (новийContactId) {
        $set.contactId = новийContactId;
      }

      await Order.updateOne({ _id: з._id }, { $set });
    }
  }

  console.info('ЗМІНИ В ЗАМОВЛЕННЯХ:');
  console.info(рядки.join('\n') || '  (нічого — усе вже рознесено)');

  if (!безCRM) {
    console.info('\nПЕРЕПРИВ\'ЯЗКА CRM (за телефоном ПОКУПЦЯ):');
    console.info(crmРядки.join('\n') || '  (нічого)');
  }

  console.info('');
  console.info(`  замовлень Prom              : ${підсумок.усього}`);
  console.info(`  без змін                    : ${підсумок.безЗмін}`);
  console.info(`  покупця виправлено          : ${підсумок.людиниЗмінились}`);
  console.info(`  отримувача записано         : ${підсумок.отримувачЗаведений}`);
  console.info(`  з них ІНШИЙ отримувач       : ${підсумок.отримувачівРізних}`);
  console.info(`  переприв'язано в CRM        : ${підсумок.crmПереприв}`);
  console.info(`  з них нових клієнтів        : ${підсумок.crmНовихКлієнтів}`);

  if (підсумок.безСирого) {
    console.info(`  ⚠️ без promRaw (пропущено)  : ${підсумок.безСирого}`);
  }

  console.info('');
  console.info('⚠️ У Prom не пішло жодного запиту — усе бралося з promRaw.');

  if (сухий) {
    console.info('⚠️ Це був сухий прогін. Запустіть без --dry-run, щоб застосувати.');
  }

  await mongoose.disconnect();
})().catch(error => {
  console.error('ВПАЛО:', error);
  process.exit(1);
});

// Чи той самий це клієнт: серед його номерів є телефон покупця.
function цеТойКлієнт(contact, цифри) {
  if (!contact || !цифри) {
    return false;
  }

  return (contact.phones || []).some(p => p.digits === цифри);
}

// Чи треба переприв'язувати замовлення до іншого клієнта CRM.
//
// ⚠️ Переприв'язуємо ЛИШЕ коли поточний клієнт НЕ має телефону покупця.
// Інакше ми б дарма смикали кожне з трьохсот сорока замовлень і могли б
// затерти прив'язку, яку менеджер виставив руками.
//
// Повертає null, якщо все гаразд, або { булоІмʼя, новий } — що саме зміниться.
async function перевіритиCRM(замовлення, { first, last, phone }) {
  const цифри = normalizePhone(phone);

  if (!цифри) {
    return null;
  }

  const поточний = замовлення.contactId
    ? await Contact.findById(замовлення.contactId).lean()
    : null;

  if (цеТойКлієнт(поточний, цифри)) {
    return null;
  }

  return {
    булоІмʼя: (поточний && поточний.name) || 'без клієнта',
    // Клієнта з таким номером у CRM ще немає — заведеться новий.
    новий: !(await Contact.findOne({ 'phones.digits': цифри }).lean()),
    імʼя: [last, first].filter(Boolean).join(' '),
  };
}
