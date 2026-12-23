// Paths of the folder shared with the server: %USERPROFILE%\.claude-lightroom-bridge (outside AppData on purpose,
// which the packaged Claude app cannot share). Plain Windows paths work with require('fs') since Photoshop 24.4.
const os = require('os');

const SEP = '\\';
const home = os.homedir() + SEP + '.claude-lightroom-bridge';

module.exports = {
  home: home,
  attachFile: home + SEP + 'photoshop.json',
  logDir: home + SEP + 'logs',
  logFile: home + SEP + 'logs' + SEP + 'photoshop.log'
};
