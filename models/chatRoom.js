const { Schema, model } = require('mongoose');

// Дзеркало діалогів чату Prom.
//
// ⚠️ Навіщо власна колекція, якщо чат живе в Prom. В API НЕМАЄ ОЗНАКИ
// НЕПРОЧИТАНОГО: у кімнати є тільки last_message_id, а поле `status` у
// повідомлення в усіх перевірених діалогах дорівнює 'read' — навіть у щойно
// отриманих. Поки ми не тримаємо власний водяний знак, питання «чи бачив це
// менеджер» не має де зберігатись.
//
// ⚠️ Друга причина — стеля limit=20 і відсутність пошуку в API. Список
// діалогів з пошуком за іменем чи номером замовлення й зі своєю пагінацією
// збирається лише з власної бази; сам Prom такого зрізу не вміє.
//
// ⚠️ Це ДЗЕРКАЛО, а не джерело істини. Тексти повідомлень тут не зберігаються
// (крім короткого снапшоту для списку): історію завжди читаємо з Prom, щоб не
// розійтись із тим, що бачить покупець.
const chatRoomSchema = new Schema(
  {
    // ident із Prom, напр. '32899768_4153366_buyer'. Саме він потрібен і для
    // історії, і для надсилання — тому він, а не uuid, є нашим ключем.
    roomIdent: { type: String, required: true, unique: true, index: true },
    roomId: { type: String, default: '' },

    // 0 означає гостя без акаунта Prom — таких 84 зі 187. Для них ім'я й
    // телефон беруться з повідомлень, іншого джерела немає.
    buyerClientId: { type: Number, default: 0 },

    // active | archived — дзеркалимо, бо адмінка фільтрує по цьому.
    status: { type: String, default: 'active' },

    // ── Прив'язка до замовлення ──
    //
    // ⚠️ Діалог починається службовим повідомленням type:'context', і саме
    // воно несе номер замовлення Prom. Третина діалогів такого повідомлення
    // не має (контекст товару або взагалі нічого) — вони лишаються без
    // прив'язки, і це нормальний стан, а не збій імпорту.
    contextItemType: { type: String, default: null },
    contextItemId: { type: Number, default: null },
    orderRef: { type: Schema.Types.ObjectId, ref: 'order', default: null },
    // Номер нашого замовлення рядком — щоб список діалогів і пошук по ньому
    // не вимагали populate на кожен рядок.
    orderNumber: { type: String, default: '' },

    // ── Водяні знаки ──
    //
    // ⚠️ id повідомлень Prom монотонно зростають (перевірено на живій
    // стрічці), тому порівняння «більше за бачене» працює як вододіл. На
    // дати покладатись не можна: date_sent приходить в UTC і однакові
    // секунди в кількох повідомленнях — звичайна справа.
    lastMessageId: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: null },
    lastMessageSnippet: { type: String, default: '' },
    lastMessageIsSender: { type: Boolean, default: false },

    // Останнє ВХІДНЕ окремо від останнього взагалі.
    //
    // ⚠️ Без цього поля діалог, де покупець написав, а менеджер відповів із
    // застосунку Prom, назавжди лишався б «непрочитаним»: останнє
    // повідомлення наше, але воно більше за lastReadMessageId.
    lastIncomingMessageId: { type: Number, default: 0 },

    // Що менеджер уже бачив в адмінці. Піднімається при відкритті діалогу.
    lastReadMessageId: { type: Number, default: 0 },

    // З повідомлень: у кімнаті цих полів немає взагалі.
    buyerName: { type: String, default: '' },
    buyerPhone: { type: String, default: '' },
  },
  { versionKey: false, timestamps: true }
);

// Список завжди йде свіжими вперед — індекс під єдиний порядок, яким його
// читають.
chatRoomSchema.index({ lastMessageAt: -1 });

const ChatRoom = model('chatroom', chatRoomSchema);

module.exports = { ChatRoom };
