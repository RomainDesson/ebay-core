// Preloaded (node --require) in a gateway test process: replaces the HTTP adapter of axios, which
// ebay-api uses, so no call reaches eBay. Answers an empty order list and appends the
// Authorization header of each call to the file FAKE_EBAY_LOG.
const { appendFileSync } = require('node:fs');
const axios = require('axios');

axios.defaults.adapter = async (config) => {
  appendFileSync(process.env.FAKE_EBAY_LOG, `${config.headers.get('Authorization')}\n`);
  return {
    data: { orders: [], total: 0 },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  };
};
