'use strict';

const path = require('path');
const { tests } = require('@iobroker/testing');

// Boots a real js-controller in a temporary directory, installs the adapter and
// starts it with its default configuration. Without an API key the adapter must
// still come up cleanly and stay alive instead of crashing — that is exactly
// what this standard suite verifies.
tests.integration(path.join(__dirname, '..'));
