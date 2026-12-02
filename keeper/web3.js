// Loads @solana/web3.js 1.x without npm: the official browser bundle (vendor/web3.iife.min.js)
// runs fine in Node 18+ (global fetch + WebSocket). Set WEB3_PATH to use an installed package instead.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
module.exports = function loadWeb3() {
  if (process.env.WEB3_PATH) return require(process.env.WEB3_PATH);
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis; // the bundle's WebSocket client looks for window
  const file = path.join(__dirname, '..', 'vendor', 'web3.iife.min.js');
  const code = fs.readFileSync(file, 'utf8') + '\n;globalThis.solanaWeb3 = solanaWeb3;';
  vm.runInThisContext(code, { filename: file });
  return globalThis.solanaWeb3;
};
