// Claude Bridge for Photoshop. Loaded at Photoshop startup (manifest host.data.loadEvent "startup"),
// no panel: one menu command, Plugins > Claude Bridge > Claude Bridge status.
const uxp = require('uxp');
const photoshop = require('photoshop');
const bridgeModule = require('./bridge.js');

const bridge = new bridgeModule.Bridge();

uxp.entrypoints.setup({
  plugin: {
    // Adobe's sample says create may only run on install: the bridge is also started below, at load.
    create: function () {
      bridge.start();
    },
    destroy: function () {
      bridge.stop();
    }
  },
  commands: {
    showStatus: function () {
      return photoshop.app.showAlert(bridge.summary());
    }
  }
});

bridge.start();
