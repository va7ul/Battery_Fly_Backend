const validateBody = require('./validateBody');
const isValidId = require('./isValidId');
const auth = require('./auth');
const upload = require('./upload');
const uploadProductImages = require('./uploadProductImages');
const { приймати: приймитиФайлЧату } = require('./uploadChatFile');
const authAdm = require('./authAdm')

module.exports = {
  validateBody,
  isValidId,
  auth,
  upload,
  uploadProductImages,
  приймитиФайлЧату,
  authAdm
};
