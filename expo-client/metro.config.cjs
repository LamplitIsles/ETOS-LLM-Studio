const { getDefaultConfig } = require('expo/metro-config');
const path = require('node:path');

const config = getDefaultConfig(__dirname);
const nanoidBrowser = path.join(path.dirname(require.resolve('nanoid/package.json', {
  paths: [path.dirname(require.resolve('@livestore/utils/nanoid'))],
})), 'index.browser.js');
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform !== 'web' && moduleName === 'nanoid' && context.originModulePath.includes('/@livestore/utils/')) {
    return { type: 'sourceFile', filePath: path.join(__dirname, 'livestore-nanoid.js') };
  }
  if (moduleName === '@etos/livestore-nanoid-browser') {
    return { type: 'sourceFile', filePath: nanoidBrowser };
  }
  return context.resolveRequest(context, moduleName, platform);
};
module.exports = config;
