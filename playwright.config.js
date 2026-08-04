const { defineConfig } = require('@playwright/test');
const path = require('path');

const EXTENSION_PATH = path.resolve(__dirname);

module.exports = defineConfig({
  testDir: './tests',
  timeout: 30_000,
  retries: 1,
  workers: 2,
  reporter: [['list'], ['html', { open: 'never' }]],

  projects: [
    {
      name: 'popup',
      testMatch: /popup\.spec\.js|vault\.spec\.js|wiki\.spec\.js/,
      use: extensionContext(),
    },
    {
      name: 'content',
      testMatch: /content\.spec\.js|panel\.spec\.js/,
      use: extensionContext(),
    },
  ],
});

function extensionContext() {
  return {
    browserName: 'chromium',
    launchOptions: {
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        '--no-sandbox',
      ],
    },
  };
}
