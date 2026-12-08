'use strict';
const { handleMcp } = require('../../lib/mcp-http');
module.exports = (req, res) => handleMcp(req, res, null);
module.exports.config = { maxDuration: 60 };
