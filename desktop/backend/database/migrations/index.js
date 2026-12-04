const coreMessaging = require('./01_coreMessaging');
const campaignsAndRichMedia = require('./02_campaignsAndRichMedia');
const enterpriseAndPageApi = require('./03_enterpriseAndPageApi');

module.exports = [
  ...coreMessaging,
  ...campaignsAndRichMedia,
  ...enterpriseAndPageApi,
];
