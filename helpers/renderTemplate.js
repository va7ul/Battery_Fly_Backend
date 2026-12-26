// Підстановка плейсхолдерів у текст повідомлення.
//
// Використовується Блоком 3 (модалка з готовим текстом), але живе тут, бо
// значення беруться і з замовлення, і з налаштувань — місце йому поруч із
// шаблонами, а не в UI.

const PLACEHOLDERS = [
  'orderNumber',
  'clientName',
  'amount',
  // ⚠️ Синонім {amount}, а не нове значення. Сайтові шаблони власник уже
  // написав під {amount}; автоповідомлення Prom описані в ТЗ через {sum}.
  // Тримати два імені дешевше, ніж переписувати чужі шаблони або сперечатись
  // із ТЗ — головне, щоб рахували вони одне й те саме.
  'sum',
  'prepayment',
  'codAmount',
  'prepaymentPercent',
  'requisites',
  'ttn',
  'paymentPurpose',
  // ── Лише для автоповідомлень Prom ──
  'date',
  'shippingDays',
  'reviewUrl',
];

// Магазин у Prom. Сталий — саме він стоїть у посиланні на відгук.
const PROM_COMPANY_ID = '4153366';

// Посилання на форму відгуку. order_id — номер замовлення В PROM, тобто наш
// numberOfOrder для таких замовлень (він і є id Prom рядком).
function buildReviewUrl(order = {}) {
  const promId = order.promOrderId || order.numberOfOrder;

  return promId
    ? `https://prom.ua/ua/opinions/create/${PROM_COMPANY_ID}` +
        `?order_id=${promId}&page_type=portal-link_from_cabinet`
    : '';
}

// Дата замовлення по-людськи: 26.12.2026.
//
// ⚠️ Київський час, а не UTC. Замовлення, зроблене о 01:30 ночі, інакше
// показувало б учорашню дату — і клієнт шукав би в банку платіж не за той день.
function formatDate(value) {
  const дата = value ? new Date(value) : null;

  if (!дата || Number.isNaN(дата.getTime())) {
    return '';
  }

  return new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(дата);
}

function formatAmount(value) {
  const amount = Number(value);

  return Number.isFinite(amount) && amount > 0
    ? String(Math.round(amount))
    : '';
}

// Значення для кожного плейсхолдера. Порожній рядок означає «для цього
// замовлення такого немає» — рядок з ним буде викинутий (див. нижче).
function buildValues(order = {}, settings = {}) {
  const orderNumber = order.numberOfOrder ? String(order.numberOfOrder) : '';
  const clientName = [order.firstName, order.lastName].filter(Boolean).join(' ');
  const together = Number(order.together);
  const prepayment = Number(order.prepaymentAmount);
  const hasPrepayment = Number.isFinite(prepayment) && prepayment > 0;

  return {
    orderNumber,
    clientName,
    amount: formatAmount(together),
    sum: formatAmount(together),
    date: formatDate(order.createdAt),
    shippingDays:
      settings.promAutoMessages && settings.promAutoMessages.shippingDays
        ? String(settings.promAutoMessages.shippingDays)
        : '',
    reviewUrl: buildReviewUrl(order),
    prepayment: hasPrepayment ? formatAmount(prepayment) : '',
    // Решта до сплати накладеним. Рахуємо лише коли передоплата справді є:
    // інакше «решта» дорівнювала б повній сумі й вводила б в оману.
    codAmount:
      hasPrepayment && Number.isFinite(together)
        ? formatAmount(together - prepayment)
        : '',
    prepaymentPercent:
      settings.prepaymentPercent === undefined || settings.prepaymentPercent === null
        ? ''
        : String(settings.prepaymentPercent),
    requisites: settings.requisites || '',
    // ⚠️ {ttn} — це СПИСОК номерів, а не один. Замовлення може їхати кількома
    // коробками, і клієнт, якому назвали лише перший номер, знайде за ним
    // третину свого замовлення й вирішить, що решту загубили.
    //
    // ⚠️ Плейсхолдер лишився тим самим навмисно: власник уже написав під нього
    // свої шаблони, і новий {ttnList} означав би, що всі вони мовчки
    // перестануть показувати номер.
    ttn: (order.parcels || [])
      .map(parcel => parcel.ttn)
      .filter(Boolean)
      .join(', '),
    paymentPurpose: orderNumber ? `Оплата за замовлення №${orderNumber}` : '',
  };
}

// Рядок, у якому лишився плейсхолдер без значення, викидається ЦІЛКОМ.
//
// Альтернатива — підставити порожній рядок — дає «Номер ТТН: » у повідомленні
// клієнту, що виглядає як недороблене повідомлення. Ціна рішення: рядок із
// двома плейсхолдерами, де порожній лише один, зникне повністю.
function renderTemplate(templateText, order, settings) {
  if (!templateText) {
    return '';
  }

  const values = buildValues(order, settings);

  return String(templateText)
    .split('\n')
    .filter(line => {
      const used = line.match(/\{(\w+)\}/g) || [];

      return used.every(token => {
        const name = token.slice(1, -1);

        // Невідомий плейсхолдер лишаємо як є: це друкарська помилка власника,
        // і мовчки з'їдати через неї цілий рядок було б гірше.
        if (!PLACEHOLDERS.includes(name)) {
          return true;
        }

        return values[name] !== '';
      });
    })
    .map(line =>
      line.replace(/\{(\w+)\}/g, (match, name) =>
        PLACEHOLDERS.includes(name) ? values[name] : match
      )
    )
    .join('\n')
    .trim();
}

module.exports = {
  PLACEHOLDERS,
  PROM_COMPANY_ID,
  buildReviewUrl,
  renderTemplate,
};
