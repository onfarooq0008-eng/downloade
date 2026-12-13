'use strict';

// Vercel caps a single function invocation at 300s on the Hobby plan. Leave a
// little headroom so the media proxy aborts before the platform kills it.
if (!process.env.MEDIA_TIMEOUT_MS) {
  process.env.MEDIA_TIMEOUT_MS = '290000';
}

const { handleRequest } = require('../server.js');

module.exports = handleRequest;
