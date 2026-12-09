// Lets the app use the plain TypeScript in ../shared (stays/trips, transport modes, exports),
// the same code the server runs.
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const config = getDefaultConfig(__dirname);
config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, '../shared')];

module.exports = config;
