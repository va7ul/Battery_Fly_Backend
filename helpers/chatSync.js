const { ChatRoom } = require('../models/chatRoom');
const { Order } = require('../models/order');
const { PROM_SOURCE } = require('./prom');
const { снапшот } = require('./promChat');

// Оновлення дзеркала діалогів за повідомленнями з Prom.
//
// ⚠️ Джерело правди — ПОВІДОМЛЕННЯ, а не список кімнат. У кімнаті немає ні
// імені покупця, ні номера замовлення, ні тексту: лише ident, статус,
// buyer_client_id і last_message_id. Усе, що показує адмінка, доводиться
// збирати з повідомлень цієї кімнати.

// Прив'язка діалогу до нашого замовлення.
//
// ⚠️ Три шляхи, і саме в цьому порядку:
//   1. context_item_id — номер замовлення Prom, який Prom сам поклав у
//      службове повідомлення. Найточніше, що є.
//   2. buyer_client_id — той самий id, що лежить у замовленні (client.id).
//      Бере діалоги, де контексту немає, але покупець упізнаваний.
//   3. телефон з повідомлення — остання надія для гостей (buyer_client_id 0).
// Нижче другого й третього шляху беремо НАЙСВІЖІШЕ замовлення: у покупця їх
// може бути кілька, і прив'язати діалог до торішнього було б гірше, ніж до
// сьогоднішнього.
async function знайтиЗамовлення({ contextItemType, contextItemId, buyerClientId, buyerPhone }) {
  if (contextItemType === 'order' && contextItemId) {
    const заНомером = await Order.findOne({
      numberOfOrder: String(contextItemId),
      source: PROM_SOURCE,
    }).select('_id numberOfOrder firstName lastName tel');

    if (заНомером) {
      return заНомером;
    }
  }

  if (buyerClientId) {
    const заКлієнтом = await Order.findOne({
      source: PROM_SOURCE,
      'promRaw.client_id': buyerClientId,
    })
      .sort({ createdAt: -1 })
      .select('_id numberOfOrder firstName lastName tel');

    if (заКлієнтом) {
      return заКлієнтом;
    }
  }

  if (buyerPhone) {
    const заТелефоном = await Order.findOne({
      source: PROM_SOURCE,
      tel: buyerPhone,
    })
      .sort({ createdAt: -1 })
      .select('_id numberOfOrder firstName lastName tel');

    if (заТелефоном) {
      return заТелефоном;
    }
  }

  return null;
}

// Що з пачки повідомлень варто запам'ятати про діалог.
function вичавити(повідомлення) {
  const заЗростанням = [...повідомлення].sort((a, b) => Number(a.id) - Number(b.id));
  const останнє = заЗростанням[заЗростанням.length - 1];
  const вхідні = заЗростанням.filter(m => !m.is_sender);
  const контекст = заЗростанням.find(m => m.context_item_id);
  // Ім'я й телефон беремо з ВХІДНОГО: у вихідних user_name — це менеджер.
  const людина = [...вхідні].reverse().find(m => m.user_name);

  return {
    останнє,
    останнєВхідне: вхідні[вхідні.length - 1] || null,
    контекст: контекст || null,
    buyerName: людина ? людина.user_name : '',
    buyerPhone: людина ? людина.user_phone || '' : '',
    buyerClientId: Number((останнє && останнє.buyer_client_id) || 0),
    roomId: (останнє && останнє.room_id) || '',
  };
}

// Один діалог: створити або підняти водяні знаки.
//
// Повертає { doc, нові } — нові вхідні повідомлення (ті, що більші за
// бачений водяний знак). Саме з них крон збирає чергу сповіщень.
async function оновитиКімнату(roomIdent, повідомлення, { status } = {}) {
  if (!roomIdent || !повідомлення || повідомлення.length === 0) {
    return { doc: null, нові: [] };
  }

  const дані = вичавити(повідомлення);
  const було = await ChatRoom.findOne({ roomIdent });

  // ⚠️ Нові — відносно lastMessageId, а не lastReadMessageId: сповіщення має
  // піти один раз, коли повідомлення ПРИЙШЛО. Прочитаність — окрема вісь, і
  // менеджер, який ще не відкрив діалог, не має отримувати той самий
  // Telegram кожні три хвилини.
  const бачили = було ? було.lastMessageId : 0;
  const нові = повідомлення.filter(m => !m.is_sender && Number(m.id) > бачили);

  const $set = {
    roomId: дані.roomId || (було && було.roomId) || '',
    buyerClientId: дані.buyerClientId || (було && було.buyerClientId) || 0,
  };

  if (status) {
    $set.status = status;
  }

  if (дані.buyerName) {
    $set.buyerName = дані.buyerName;
  }

  if (дані.buyerPhone) {
    $set.buyerPhone = дані.buyerPhone;
  }

  if (дані.контекст) {
    $set.contextItemType = дані.контекст.context_item_type || null;
    $set.contextItemId = дані.контекст.context_item_id || null;
  }

  // ⚠️ Водяний знак тільки ВГОРУ. Крон читає ковзне вікно й регулярно бачить
  // ті самі повідомлення вдруге; якби знак ішов за кожною пачкою, він
  // стрибав би назад і старі повідомлення ставали б «новими» знову.
  if (дані.останнє && Number(дані.останнє.id) > бачили) {
    $set.lastMessageId = Number(дані.останнє.id);
    $set.lastMessageAt = дані.останнє.date_sent
      ? new Date(`${String(дані.останнє.date_sent).replace('Z', '')}Z`)
      : new Date();
    $set.lastMessageSnippet = снапшот(дані.останнє);
    $set.lastMessageIsSender = Boolean(дані.останнє.is_sender);
  }

  if (
    дані.останнєВхідне &&
    Number(дані.останнєВхідне.id) > ((було && було.lastIncomingMessageId) || 0)
  ) {
    $set.lastIncomingMessageId = Number(дані.останнєВхідне.id);
  }

  const doc = await ChatRoom.findOneAndUpdate(
    { roomIdent },
    { $set, $setOnInsert: { roomIdent } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  // Прив'язка шукається, лише поки її немає: знайдене замовлення не
  // перезаписуємо щопроходу — зайві запити й ризик перекинути діалог на
  // свіжіше замовлення того ж покупця.
  //
  // ⚠️ Другий привід зазирнути в замовлення — ІМ'Я. Воно збирається з
  // повідомлень ПОКУПЦЯ, а в діалозі, де говорили тільки ми (надіслали
  // реквізити, а він ще не відповів), таких повідомлень немає зовсім — і в
  // картці світився «Покупець 380250632» поруч із замовленням, де ім'я
  // написано великими літерами. Замовлення знає і ім'я, і телефон.
  if (!doc.orderRef || !doc.buyerName) {
    const замовлення = await знайтиЗамовлення({
      contextItemType: doc.contextItemType,
      contextItemId: doc.contextItemId,
      buyerClientId: doc.buyerClientId,
      buyerPhone: doc.buyerPhone,
    });

    if (замовлення) {
      let змінено = false;

      if (!doc.orderRef) {
        doc.orderRef = замовлення._id;
        doc.orderNumber = замовлення.numberOfOrder;
        змінено = true;
      }

      // ⚠️ Лише якщо свого імені немає: те, яким покупець підписався в чаті,
      // точніше за те, що він надиктував при замовленні, і затирати його
      // даними з картки не можна.
      const зЗамовлення = [замовлення.lastName, замовлення.firstName]
        .filter(Boolean)
        .join(' ')
        .trim();

      if (!doc.buyerName && зЗамовлення) {
        doc.buyerName = зЗамовлення;
        змінено = true;
      }

      if (!doc.buyerPhone && замовлення.tel) {
        doc.buyerPhone = замовлення.tel;
        змінено = true;
      }

      if (змінено) {
        await doc.save();
      }
    }
  }

  return { doc, нові };
}

// Чи є в діалозі непрочитане менеджером.
//
// ⚠️ Рахується з ВХІДНОГО водяного знака, а не з останнього повідомлення
// взагалі. Інакше діалог, де покупець написав, а менеджер відповів із
// застосунку Prom, лишався б непрочитаним назавжди.
function єНепрочитане(doc) {
  return Number(doc.lastIncomingMessageId || 0) > Number(doc.lastReadMessageId || 0);
}

module.exports = { оновитиКімнату, знайтиЗамовлення, єНепрочитане };
