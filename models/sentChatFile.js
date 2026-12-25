const { Schema, model } = require('mongoose');

// Що саме ми надіслали покупцю в чат Prom.
//
// ⚠️ Ця колекція існує лише тому, що Prom НЕ повертає метадані наших файлів.
// Перевірено живою пробою: у відповідь на send_file приходить сам message_id,
// а в історії такий запис виглядає як
//   { type: 'context', context_item_type: 'file', context_item_image_url: … }
// без імені, розміру й типу. Більше того, справжню назву Prom і не приймає:
// поля name/filename він відхиляє («Unknown field»), а filename із multipart
// ігнорує — у сховищі файл завжди лежить як «file».
//
// Тож назву бачить лише той, хто її прикріпив. Без цього дзеркала менеджер
// після перезавантаження сторінки отримував би безіменний прямокутник і не
// знав би, який документ він уже відправив.
//
// ⚠️ Файли, надіслані З ВЕБІНТЕРФЕЙСУ Prom, сюди не потрапляють — і не
// потрібні: вони приходять звичайним type:'attachment' з повними метаданими.
const sentChatFileSchema = new Schema(
  {
    // message_id з відповіді Prom — ключ, за яким запис знаходить історія.
    messageId: { type: Number, required: true, unique: true },
    roomIdent: { type: String, required: true },
    fileName: { type: String, default: '' },
    fileSize: { type: Number, default: 0 },
    mimeType: { type: String, default: '' },
    // Той самий uid, що й у komora.prom.ua/file/<uid> — щоб знайти запис і
    // тоді, коли історія віддасть посилання без message_id.
    fileUid: { type: String, default: '' },
  },
  { versionKey: false, timestamps: true }
);

const SentChatFile = model('sentChatFile', sentChatFileSchema);

module.exports = { SentChatFile };
