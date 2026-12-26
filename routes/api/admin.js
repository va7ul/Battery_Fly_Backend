const express = require('express');
const {
  validateBody,
  authAdm,
  upload,
  uploadProductImages,
  приймитиФайлЧату,
} = require('../../middlewares');
const { schemas } = require('../../models/admin');
const ctrl = require('../../controllers/admin');
const promCtrl = require('../../controllers/prom');
const chatCtrl = require('../../controllers/chat');

const router = express.Router();

router.post('/signin', validateBody(schemas.loginSchema), ctrl.login);
router.post('/signout', authAdm, ctrl.logout);
router.get('/current', authAdm, ctrl.getCurrent);
router.post('/product-add', authAdm, uploadProductImages.array('files', 15), ctrl.addProduct);
router.put('/product-edit/:id', authAdm, uploadProductImages.array('files', 15), ctrl.editProduct);
router.post('/assemblies-add', authAdm, uploadProductImages.array('files', 15), ctrl.addProductZbirky);
router.put('/assemblies-edit/:id', authAdm, uploadProductImages.array('files', 15), ctrl.editProductZbirky);
router.delete('/product/:id', authAdm, ctrl.deleteProduct);
router.delete('/assemblies/:id', authAdm, ctrl.deleteZbirka);
router.put('/hero/:id', authAdm, upload.single('image'), ctrl.changeHeaderInfo);
router.post('/hero/', authAdm, upload.single('image'), ctrl.addHeaderInfo);
router.delete('/hero/:id', authAdm, ctrl.deleteHeaderInfo);
router.get('/get-orders', authAdm, ctrl.getOrders);
router.get('/get-order/:id', authAdm, ctrl.getOrderById);
router.get('/3dprint-orders', authAdm, ctrl.get3dPrintOrders);
router.get('/3dprint-orders/:id', authAdm, ctrl.get3dPrintOrderById);
router.get('/quick-orders', authAdm, ctrl.getQuickOrders);
router.get('/quick-order/:id', authAdm, ctrl.getQuickOrderById);
router.get('/users', authAdm, ctrl.getUsers);
router.get('/user/:id', authAdm, ctrl.getUserById);
router.get('/promo-codes', authAdm, ctrl.getPromocode);
router.post('/promo-code', authAdm, ctrl.addPromocode);
router.put('/promo-code/:id', authAdm, ctrl.updatePromocode);
router.delete('/promo-code/:id', authAdm, ctrl.deletePromocode);
router.get('/feedback', authAdm, ctrl.getFeedback);
router.put('/put-order/:id', authAdm, ctrl.updateOrderById);
router.get('/dashboard', authAdm, ctrl.getDashboard);
router.get('/order-message/:numberOfOrder', authAdm, ctrl.getOrderMessage);
router.put('/products/reorder', authAdm, ctrl.reorderProducts);
// ⚠️ Повний товар для картки адмінки. Публічна /products/:id зрізає внутрішні
// поля синхронізації з Prom, а картці вони потрібні.
router.get('/products/:id', authAdm, ctrl.getProductByIdAdm);
router.get('/counters', authAdm, ctrl.getCounters);
router.patch('/orders/:numberOfOrder/viewed', authAdm, ctrl.markOrderViewed);
router.patch('/print3d/:id/viewed', authAdm, ctrl.markPrint3dViewed);
router.patch('/feedback/:id/viewed', authAdm, ctrl.markFeedbackViewed);
router.get('/settings', authAdm, ctrl.getShopSettings);
router.put('/settings', authAdm, ctrl.updateShopSettings);

// Довідник відправників Нової Пошти для налаштувань (контрагенти + контакти).
router.get('/np/senders', authAdm, ctrl.getNovaPoshtaSenders);
// Коли крон трекінгу проходив востаннє і чим закінчив. Без цього «Пошта не
// оновлює статуси» і «крон не запускався» виглядають однаково.
router.get('/np/tracking-status', authAdm, ctrl.getNpTrackingStatus);

// ─── Prom.ua ────────────────────────────────────────────────────────────────
// Імпорт замовлень із Prom. Той самий прохід, що в крона кожні 10 хв, —
// кнопка лише просить зробити це зараз.
//
// ⚠️ POST, хоч у Prom нічого не пишеться: прохід змінює НАШУ базу. GET тут
// означав би, що браузер чи проксі може повторити його сам.
router.post('/prom/sync', authAdm, ctrl.syncPromOrders);
// Коли імпорт проходив востаннє і чим закінчив.
router.get('/prom/status', authAdm, ctrl.getPromSyncStatus);

// ─── Дії менеджера над Prom-замовленням ───
//
// ⚠️ БІЛИЙ СПИСОК, а не послаблення сторожа. Редагування Prom-замовлення
// через /put-order/:id лишається закритим (409): правку цілим об'єктом
// затер би наступний прохід імпорту. Тут — три вузькі дії, кожна робить рівно
// одне й перечитує дзеркало з Prom.
router.post('/prom/orders/:numberOfOrder/status', authAdm, promCtrl.setPromStatus);
router.post('/prom/orders/:numberOfOrder/cancel', authAdm, promCtrl.cancelPromOrder);
router.post('/prom/orders/:numberOfOrder/ttn', authAdm, promCtrl.createPromTtn);
// Повторна передача номера накладної: накладна створена, а Prom її не прийняв.
router.post('/prom/orders/:numberOfOrder/ttn/resend', authAdm, promCtrl.resendPromTtn);

// ─── Відповідності «наш товар + ємність → позиція Prom» ───
// Каталог Prom для вибору позиції; мапа й залишки — читання та збереження.
router.get('/prom/catalog', authAdm, promCtrl.getPromCatalog);
router.get('/prom/mapping', authAdm, promCtrl.getPromMapping);
router.put('/prom/mapping', authAdm, promCtrl.updatePromMapping);

// Посилки замовлення: формування накладних, скидання, контроль повноти.
//
// ⚠️ Ручок create-ttn і reset-ttn рівня ЗАМОВЛЕННЯ більше немає. Вони вміли
// працювати рівно з одним номером, а номери тепер живуть у посилках: /parcels
// і згенерує накладну, і прийме введену руками, і скине окрему коробку.
router.get('/orders/:numberOfOrder/fulfillment', authAdm, ctrl.getOrderFulfillment);
router.post('/orders/:numberOfOrder/parcels', authAdm, ctrl.createOrderParcel);
router.post('/orders/:numberOfOrder/parcels/:parcelId/reset', authAdm, ctrl.resetOrderParcel);

// Автоповідомлення в чат Prom: чернетку готує крон, надсилає менеджер.
//
// ⚠️ Тип приходить у тілі, а не в шляху: типів три, а дії дві, і шлях на
// кшталт /auto-message/requisites/send розрісся б на шість маршрутів, які
// роблять те саме.
router.patch('/orders/:numberOfOrder/auto-message', authAdm, ctrl.saveAutoMessage);
router.post('/orders/:numberOfOrder/auto-message/send', authAdm, ctrl.sendAutoMessage);

// ─── Клієнти CRM ────────────────────────────────────────────────────────────
// Не плутати з /users: там акаунти на сайті, тут — усі, хто замовляв.
router.get('/contacts', authAdm, ctrl.getContacts);
router.post('/contacts', authAdm, ctrl.createContact);
router.get('/contacts/:id', authAdm, ctrl.getContactById);
router.put('/contacts/:id', authAdm, ctrl.updateContact);
router.delete('/contacts/:id', authAdm, ctrl.deleteContact);

// Ручна прив'язка замовлення до клієнта.
router.patch('/orders/:numberOfOrder/contact', authAdm, ctrl.setOrderContact);

// Воронка продажів. Дошка окремим роутом, а не параметром до /contacts:
// повертає інший формат (згруповано за стадіями) і інший набір клієнтів.
router.get('/funnel', authAdm, ctrl.getFunnel);
router.patch('/contacts/:id/stage', authAdm, ctrl.setContactStage);

// Хронологія клієнта. Окремим ресурсом, а не полем картки: записів десятки, і
// вантажити їх щоразу разом з іменем і телефоном ні до чого.
router.get('/contacts/:id/activities', authAdm, ctrl.getContactActivities);

// Журнал замовлення: автоподії (статус, ТТН) + внутрішні нотатки менеджера.
// ⚠️ Не плутати з order.comment — то коментар клієнта з оформлення.
router.get('/orders/:numberOfOrder/journal', authAdm, ctrl.getOrderJournal);
router.post('/orders/:numberOfOrder/journal', authAdm, ctrl.createOrderJournalNote);
// Внутрішня примітка — одне поточне значення замовлення (історія — у журналі).
router.patch('/orders/:numberOfOrder/note', authAdm, ctrl.setOrderNote);
router.post('/contacts/:id/activities', authAdm, ctrl.createContactActivity);

// Чат із покупцями Prom.
//
// ⚠️ Під /adm і за authAdm, хоч у ТЗ шлях писався як /api/chat: усе,
// що ходить у Prom нашим токеном, живе за адмінською автентифікацією. Чат —
// це листування з покупцями й право писати їм від імені магазину; відкритий
// шлях тут був би дірою, а не зручністю.
router.get('/chat/rooms', authAdm, chatCtrl.getChatRooms);
// Перед /chat/rooms/:roomIdent — щоб лічильник не читався як ident діалогу.
router.get('/chat/unread-count', authAdm, chatCtrl.getChatUnreadCount);
// Файл вкладення — через нас, бо komora віддає його лише з токеном Prom.
router.get('/chat/attachment/:uid', authAdm, chatCtrl.getChatAttachment);
router.get('/chat/rooms/:roomIdent/history', authAdm, chatCtrl.getChatHistory);
router.post('/chat/rooms/:roomIdent/send', authAdm, chatCtrl.sendChatReply);
// Файл покупцю: приймаємо в пам'ять і одразу пересилаємо в Prom.
router.post(
  '/chat/rooms/:roomIdent/send-file',
  authAdm,
  приймитиФайлЧату,
  chatCtrl.sendChatFileReply
);
















module.exports = router;
