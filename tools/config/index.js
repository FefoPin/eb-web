"use strict";

const schema = require("./schema");
const secretStore = require("./secret_store");
const redaction = require("./redaction");
const configService = require("./config_service");

module.exports = { ...schema, ...secretStore, ...redaction, ...configService };
