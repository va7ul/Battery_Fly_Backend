const {
    ctrlWrapper,
    HttpError,
    notifyNewOrder,
    getSettings,
    isPaymentEnabled,
} = require('../helpers');
const { monopayPost, buildCreatePayload, buildOrderIdPayload, buildReturnPayload, verifyCallbackSignature } = require('../helpers/monopay');
const { Order } = require('../models/order');
const { attachContactToOrder } = require('../helpers/contacts');
const { перевіритиНаявність, поясненняНестачі } = require('../helpers/stock');
const { logOrderCreated } = require('../helpers/activities');
const { скасуватиЗаВідмовоюБанку } = require('../helpers/paymentRefusal');
const { NumberOfOrders } = require('../models/numberOfOrders');

function logMonopayError(context, error) {
    if (error.response) {
        console.error(`monopay ${context} failed: status=${error.response.status} body=${JSON.stringify(error.response.data)}`);
    } else {
        console.error(`monopay ${context} failed: ${error.message}`);
    }
}

const createMonopayOrder = async (req, res) => {
    // ⚠️ ДО інкременту номера: відхилена спроба не має з'їдати номер із
    // наскрізного лічильника. Спосіб міг бути вимкнений власником, поки
    // клієнт заповнював форму, а фронт на Cloudflare викладається вручну й
    // може відставати — тож рішення ухвалюється тут.
    if (!isPaymentEnabled(await getSettings(), 'monopay_parts')) {
        throw HttpError(400, 'Цей спосіб оплати тимчасово недоступний');
    }

    // ⚠️ Наявність — ТЕЖ до інкременту номера, і з тієї самої причини.
    // Перевіряє лише ємності з рядками: товар без ємнісного обліку живе зі
    // старим числом і сюди не потрапляє (див. helpers/stock.js).
    const нестача = await перевіритиНаявність(req.body.cartItems);

    if (нестача.length > 0) {
        throw HttpError(400, `Товар закінчився: ${поясненняНестачі(нестача)}. Оновіть кошик.`);
    }

    const number = await NumberOfOrders.findOne({});
    const numberOfOrder = number.numberOrder += 1;

    const result = await number.save();

    if (!result) {
        throw HttpError(500, 'Internal server error, write orderNumber in DB');
    }

    const { userData: { firstName, lastName, email, text, tel }, total, cartItems, deliveryType, city, warehouse, promoCode, promoCodeDiscount, discountValue, together, payParts } = req.body;

    // Клієнт CRM. Шукаємо за телефоном, не знайшли — заводимо нового.
    // Збій тут замовлення не валить: прив'язка внутрішня, і незв'язане
    // замовлення лагодиться ручною прив'язкою або скриптом.
    const contactId = await attachContactToOrder({ tel, firstName, lastName, email });

    const order = await Order.create({
        numberOfOrder,
        contactId,
        firstName,
        lastName,
        email,
        comment: text,
        tel,
        total,
        promoCode,
        promoCodeDiscount,
        discountValue,
        together,
        cartItems,
        deliveryType,
        city,
        warehouse,
        payment: 'monopay_parts',
        payParts,
        monopayState: 'pending',
        isTest: true,
    });

    if (!order) {
        throw HttpError(500, 'Internal server error, write order in DB');
    }

    await logOrderCreated(order);

    const payload = buildCreatePayload({
        storeOrderId: numberOfOrder,
        clientPhone: tel,
        totalSum: together,
        payParts,
        resultCallback: `${process.env.PUBLIC_URL}/api/monopay/callback`,
    });

    let monobankResponse;
    try {
        monobankResponse = await monopayPost('/api/order/create', payload);
    } catch (error) {
        logMonopayError('create', error);
        throw HttpError(502, 'Monobank create order request failed');
    }

    const monopayOrderId = monobankResponse.data && monobankResponse.data.order_id;

    if (!monopayOrderId) {
        throw HttpError(502, 'Monobank did not return order_id');
    }

    order.monopayOrderId = monopayOrderId;
    await order.save();

    notifyNewOrder(order);

    res.status(200).json({
        orderNum: numberOfOrder,
        status: order.monopayState,
    });
};

const monopayCallback = async (req, res) => {
    const signatureHeader = req.headers.signature;

    if (!verifyCallbackSignature(req.rawBody, signatureHeader)) {
        throw HttpError(401, 'Invalid signature');
    }

    const { order_id, state, order_sub_state } = req.body;

    const order = await Order.findOneAndUpdate(
        { monopayOrderId: order_id },
        { monopayState: state, monopaySubState: order_sub_state },
        // ⚠️ new: true — інакше далі ми б вирішували долю замовлення за
        // станом ДО оновлення, тобто за позаминулою відповіддю банку.
        { new: true }
    );

    if (!order) {
        console.log(`monopay callback: order with monopayOrderId=${order_id} not found`);
    }

    // Банк відмовив остаточно — замовлення скасовується само. Повторювані
    // відмови («клієнт не встиг», «клієнт відхилив») сюди не входять: там
    // менеджер ще може надіслати запит повторно.
    await скасуватиЗаВідмовоюБанку(order);

    res.status(200).json({ message: 'ok' });
};

const findMonopayOrder = async (id) => {
    const order = await Order.findOne({ numberOfOrder: id });

    if (!order || !order.monopayOrderId) {
        throw HttpError(404, 'Monopay order not found');
    }

    return order;
};

const getMonopayState = async (req, res) => {
    const order = await findMonopayOrder(req.params.id);

    let monobankResponse;
    try {
        monobankResponse = await monopayPost('/api/order/state', buildOrderIdPayload(order.monopayOrderId));
    } catch (error) {
        logMonopayError('state', error);
        throw HttpError(502, 'Monobank state request failed');
    }

    const { state, order_sub_state } = monobankResponse.data;

    order.monopayState = state;
    order.monopaySubState = order_sub_state;
    await order.save();

    // Якщо банк відмовив остаточно, кнопка «Оновити статус» одночасно й
    // закриває замовлення: вебхук міг не дійти, і доти воно висіло б у
    // роботі.
    await скасуватиЗаВідмовоюБанку(order);

    res.status(200).json({
        state: order.monopayState,
        subState: order.monopaySubState,
    });
};

const confirmMonopayOrder = async (req, res) => {
    const order = await findMonopayOrder(req.params.id);

    let monobankResponse;
    try {
        monobankResponse = await monopayPost('/api/order/confirm', buildOrderIdPayload(order.monopayOrderId));
    } catch (error) {
        logMonopayError('confirm', error);
        throw HttpError(502, 'Monobank confirm request failed');
    }

    const { state, order_sub_state } = monobankResponse.data;
    await Order.findOneAndUpdate(
        { numberOfOrder: req.params.id },
        { monopayState: state, monopaySubState: order_sub_state },
        { new: true }
    );

    res.status(200).json({ result: monobankResponse.data });
};

const rejectMonopayOrder = async (req, res) => {
    const order = await findMonopayOrder(req.params.id);

    let monobankResponse;
    try {
        monobankResponse = await monopayPost('/api/order/reject', buildOrderIdPayload(order.monopayOrderId));
    } catch (error) {
        logMonopayError('reject', error);
        throw HttpError(502, 'Monobank reject request failed');
    }

    const { state, order_sub_state } = monobankResponse.data;
    const оновлене = await Order.findOneAndUpdate(
        { numberOfOrder: req.params.id },
        { monopayState: state, monopaySubState: order_sub_state },
        { new: true }
    );

    await скасуватиЗаВідмовоюБанку(оновлене);

    res.status(200).json({ result: monobankResponse.data });
};

// Найкраще наближення: пісочниця з канонічними тестовими номерами телефону не
// відтворює цей сценарій наживо (повторний create з тим самим номером телефону
// просто повертає той самий канонічний order_id замість реальної відмови), тож
// точний формат відповіді monobank для EXISTS_OTHER_OPEN_ORDER не звірений і
// вартий перевірки на першому реальному випадку в проді.
function isExistsOtherOpenOrderError(error) {
    const message = error.response && error.response.data && error.response.data.message;
    if (!message) {
        return false;
    }
    return /EXISTS_OTHER_OPEN_ORDER|незаверш/i.test(message);
}

const resendMonopayOrder = async (req, res) => {
    const order = await findMonopayOrder(req.params.id);

    let stateResponse;
    try {
        stateResponse = await monopayPost('/api/order/state', buildOrderIdPayload(order.monopayOrderId));
    } catch (error) {
        logMonopayError('resend-state', error);
        throw HttpError(502, 'Monobank state request failed');
    }

    const { state: currentState, order_sub_state: currentSubState } = stateResponse.data;

    order.monopayState = currentState;
    order.monopaySubState = currentSubState;
    await order.save();

    if (currentState !== 'FAIL') {
        throw HttpError(409, 'Повторний запис доступний лише для відхилених замовлень');
    }

    // Той самий store_order_id, що й у createMonopayOrder — monobank ідемпотентний
    // за цим полем: не створює дубль, а повертає наявне замовлення.
    const payload = buildCreatePayload({
        storeOrderId: order.numberOfOrder,
        clientPhone: order.tel,
        totalSum: order.together,
        payParts: order.payParts,
        resultCallback: `${process.env.PUBLIC_URL}/api/monopay/callback`,
    });

    let monobankResponse;
    try {
        monobankResponse = await monopayPost('/api/order/create', payload);
    } catch (error) {
        logMonopayError('resend', error);

        if (isExistsOtherOpenOrderError(error)) {
            throw HttpError(409, 'У клієнта є інше незавершене замовлення. Зачекайте 15 хвилин або попросіть клієнта скасувати його.');
        }

        throw HttpError(502, 'Monobank create order request failed');
    }

    const monopayOrderId = monobankResponse.data && monobankResponse.data.order_id;

    if (!monopayOrderId) {
        throw HttpError(502, 'Monobank did not return order_id');
    }

    order.monopayOrderId = monopayOrderId;
    order.monopayState = 'pending';
    order.monopaySubState = null;
    await order.save();

    res.status(200).json({
        orderNum: order.numberOfOrder,
        status: order.monopayState,
    });
};

// Викликає monobank state і синхронізує monopayState/monopaySubState в Order.
// Локальний хелпер лише для returnMonopayOrder — існуючий getMonopayState (роут)
// не займаємо, щоб не ризикувати регресом.
async function checkAndSyncMonopayState(order, context) {
    let stateResponse;
    try {
        stateResponse = await monopayPost('/api/order/state', buildOrderIdPayload(order.monopayOrderId));
    } catch (error) {
        logMonopayError(context, error);
        throw HttpError(502, 'Monobank state request failed');
    }

    const { state, order_sub_state } = stateResponse.data;

    order.monopayState = state;
    order.monopaySubState = order_sub_state;
    await order.save();

    await скасуватиЗаВідмовоюБанку(order);

    return { state, order_sub_state };
}

const returnMonopayOrder = async (req, res) => {
    const order = await Order.findOne({ numberOfOrder: req.params.id });

    if (!order || order.payment !== 'monopay_parts') {
        throw HttpError(404, 'Monopay order not found');
    }

    const sum = Number(req.body.sum);
    const returnMoneyToCard = req.body.return_money_to_card === undefined
        ? true
        : Boolean(req.body.return_money_to_card);

    if (!Number.isFinite(sum) || sum < 1) {
        throw HttpError(400, 'sum must be a number >= 1');
    }

    const remaining = order.together - order.monopayReturnedSum;
    if (sum > remaining) {
        throw HttpError(400, `sum exceeds remaining refundable amount (${remaining})`);
    }

    const { state } = await checkAndSyncMonopayState(order, 'return-state-check');

    if (state !== 'SUCCESS') {
        throw HttpError(409, 'Повернення доступне лише для активної розстрочки');
    }

    const storeReturnId = `${order.numberOfOrder}-R${Date.now()}`;

    let monobankResponse;
    try {
        monobankResponse = await monopayPost('/api/order/return', buildReturnPayload({
            orderId: order.monopayOrderId,
            sum,
            storeReturnId,
            returnMoneyToCard,
        }));
    } catch (error) {
        logMonopayError('return', error);
        throw HttpError(502, 'Monobank return request failed');
    }

    order.monopayReturnedSum += sum;
    order.monopayReturns.push({
        store_return_id: storeReturnId,
        sum,
        date: new Date(),
        return_money_to_card: returnMoneyToCard,
    });
    await order.save();

    const { state: newState, order_sub_state: newSubState } = await checkAndSyncMonopayState(order, 'return-state-refresh');

    res.status(200).json({
        ok: true,
        returnedSum: order.monopayReturnedSum,
        state: newState,
        subState: newSubState,
    });
};

module.exports = {
    createMonopayOrder: ctrlWrapper(createMonopayOrder),
    monopayCallback: ctrlWrapper(monopayCallback),
    getMonopayState: ctrlWrapper(getMonopayState),
    confirmMonopayOrder: ctrlWrapper(confirmMonopayOrder),
    rejectMonopayOrder: ctrlWrapper(rejectMonopayOrder),
    resendMonopayOrder: ctrlWrapper(resendMonopayOrder),
    returnMonopayOrder: ctrlWrapper(returnMonopayOrder),
};
