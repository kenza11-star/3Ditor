'use strict';
const { handleMcp } = require('../../lib/mcp-http');
module.exports = (req, res) => handleMcp(req, res, req.query && req.query.token);
module.exports.config = { maxDuration: 60 };
