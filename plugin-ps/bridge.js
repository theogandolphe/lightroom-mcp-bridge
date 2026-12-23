// The connection to the Claude server. UXP can only open WebSocket clients, so the server listens and publishes
// its port and a token in photoshop.json; while not connected, the plugin reads that file every second and connects
// when it says running. First frame: hello with the token; the server answers welcome, then sends cmd frames
// (docs/protocol.md). On bye or close the plugin goes back to reading the file.
const fs = require('fs');
const uxp = require('uxp');
const paths = require('./paths.js');
const log = require('./log.js');
const dispatcher = require('./dispatcher.js');

const VERSION = '0.12.1';
const PROTOCOL = 1;
const POLL_MS = 1000;

function readAttachInfo() {
  return fs.readFile(paths.attachFile, { encoding: 'utf-8' }).then(function (text) {
    return JSON.parse(String(text).replace(/^﻿/, ''));
  }, function () {
    return null;
  });
}

class Bridge {
  constructor() {
    this.running = false;
    this.socket = null;
    this.timer = null;
    this.state = 'stopped';
    this.session = null;
    this.port = null;
    this.lastProblem = null;
    this.reported = new Set();
    this.connectedAt = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.state = 'waiting';
    log.info('Claude Bridge ' + VERSION + ' started in Photoshop ' + uxp.host.version + '; waiting for ' + paths.attachFile);
    this.tick();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.socket) this.socket.close(1000, 'plugin stopping');
    this.socket = null;
    this.state = 'stopped';
    log.setForward(null);
  }

  /**
   * Logs each problem once until the next connection, not on every retry (a server that was killed leaves
   * photoshop.json saying "running": the plugin then retries every second, with two alternating messages).
   */
  problem(text) {
    this.lastProblem = text;
    if (this.reported.has(text)) return;
    this.reported.add(text);
    log.warn(text);
  }

  tick() {
    if (!this.running) return;
    const self = this;
    const next = function () {
      if (self.running) self.timer = setTimeout(function () { self.tick(); }, POLL_MS);
    };
    if (this.socket) {
      next();
      return;
    }
    readAttachInfo()
      .then(function (info) {
        if (!info) return self.problem('No ' + paths.attachFile + ' yet: no Claude server is using Photoshop.');
        if (!info.running || !info.port || !info.token) return self.problem('The Claude server is not using Photoshop now (photoshop.json says stopped).');
        self.connect(info);
        return null;
      })
      .catch(function (error) {
        self.problem('Cannot read ' + paths.attachFile + ': ' + error);
      })
      .then(next, next);
  }

  connect(info) {
    const self = this;
    const url = 'ws://127.0.0.1:' + info.port;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.problem('Cannot open ' + url + ' (check requiredPermissions.network in manifest.json): ' + error);
      return;
    }
    this.socket = socket;
    this.state = 'connecting';
    this.port = info.port;
    socket.onopen = function () {
      socket.send(JSON.stringify({ type: 'hello', token: info.token, protocol: PROTOCOL, pluginVersion: VERSION, psVersion: uxp.host.version }));
    };
    socket.onmessage = function (event) {
      self.onMessage(socket, event.data);
    };
    socket.onerror = function (event) {
      self.problem('WebSocket error on ' + url + ': ' + (event && (event.message || event.reason || event.type)));
    };
    socket.onclose = function (event) {
      if (self.socket !== socket) return;
      self.socket = null;
      self.session = null;
      log.setForward(null);
      const was = self.state;
      self.state = 'waiting';
      if (was === 'connected') {
        log.info('Disconnected from the Claude server (' + event.code + (event.reason ? ' ' + event.reason : '') + ')');
      } else {
        self.problem('Connection to ' + url + ' closed before the welcome (' + event.code + (event.reason ? ' ' + event.reason : '') + ')');
      }
    };
  }

  onMessage(socket, data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch (error) {
      log.warn('Unreadable frame from the server');
      return;
    }
    if (message.type === 'welcome') {
      this.state = 'connected';
      this.session = message.session || null;
      this.connectedAt = new Date().toISOString();
      this.lastProblem = null;
      this.reported.clear();
      log.setForward(function (level, text) {
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'evt', name: 'log', payload: { level: level, message: text } }));
      });
      log.info('Connected to the Claude server on port ' + this.port + ' (session ' + this.session + ')');
      return;
    }
    if (message.type === 'bye') {
      log.info('The Claude server released Photoshop (' + (message.reason || 'no reason') + ')');
      return;
    }
    if (message.type !== 'cmd' || typeof message.id !== 'string' || typeof message.name !== 'string') return;
    dispatcher.dispatch(message, { version: VERSION, bridge: this }).then(function (response) {
      if (socket.readyState === 1) socket.send(JSON.stringify(response));
    });
  }

  summary() {
    return 'Claude Bridge ' + VERSION + ' — ' + this.state +
      (this.state === 'connected' ? ' to port ' + this.port + ' since ' + this.connectedAt : '') +
      (this.lastProblem && this.state !== 'connected' ? '\nLast problem: ' + this.lastProblem : '') +
      '\nLog: ' + paths.logFile;
  }
}

module.exports = { Bridge: Bridge, VERSION: VERSION };
