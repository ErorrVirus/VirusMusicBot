'use strict';
// Shoukaku 4.3.0 retains the previous failed connection error even after a retry succeeds.
// Fail closed on an unexpected upstream implementation rather than patching blindly.
const fs = require('node:fs');
const file = require.resolve('shoukaku');
const old = 'this.ws = await createConnection();\n        break;';
const fixed = 'this.ws = await createConnection();\n        connectError = undefined;\n        break;';
const source = fs.readFileSync(file, 'utf8');
if (source.includes(fixed)) process.exit(0);
if (source.split(old).length !== 2) throw Error('Unexpected Shoukaku implementation; review retry patch');
fs.writeFileSync(file, source.replace(old, fixed));
console.log('Applied Shoukaku successful-retry fix');
