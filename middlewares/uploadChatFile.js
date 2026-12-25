const multer = require('multer');
const HttpError = require('../helpers/HttpError');

// Прийом файлу, який менеджер шле покупцю в чат.
//
// ⚠️ Пам'ять, а не диск (на відміну від middlewares/upload.js для товарів).
// Файл живе рівно стільки, скільки триває пересилання в Prom; класти його на
// диск Render означало б лишати по собі сміття, яке ніхто не прибирає.
//
// ⚠️ Межу ставимо СВОЮ. Prom своєї не оголошує: 5,3 МБ жива проба пропустила
// без зауважень, де обрив — невідомо. 20 МБ — стеля, за якою вже явно не
// «фото квитанції», а чиясь помилка; краще відмовити зрозуміло тут, ніж
// чекати невідомої поведінки Prom.
const МЕЖА_БАЙТІВ = 20 * 1024 * 1024;

const ДОЗВОЛЕНІ = [/^image\//, /^application\/pdf$/];

const uploadChatFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: МЕЖА_БАЙТІВ, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ДОЗВОЛЕНІ.some(ш => ш.test(file.mimetype))) {
      cb(null, true);

      return;
    }

    cb(HttpError(400, 'Можна надсилати лише зображення або PDF'));
  },
});

// ⚠️ Multer кидає свою помилку БЕЗ поля status, і загальний обробник у app.js
// перетворив би «файл завеликий» на 500 Server error. Менеджер побачив би
// «щось зламалось» замість «файл більший за 20 МБ» — і надсилав би ще раз.
const приймати = (req, res, next) => {
  uploadChatFile.single('file')(req, res, помилка => {
    if (!помилка) {
      next();

      return;
    }

    if (помилка.code === 'LIMIT_FILE_SIZE') {
      next(HttpError(400, `Файл більший за ${Math.round(МЕЖА_БАЙТІВ / (1024 * 1024))} МБ`));

      return;
    }

    if (помилка.code === 'LIMIT_FILE_COUNT' || помилка.code === 'LIMIT_UNEXPECTED_FILE') {
      next(HttpError(400, 'За раз можна надіслати один файл'));

      return;
    }

    next(помилка);
  });
};

module.exports = { uploadChatFile, приймати, МЕЖА_БАЙТІВ };
