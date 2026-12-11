'use strict';

const fs = require('fs');
const path = require('path');

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'data.json');
    this.data = null;
  }

  defaults() {
    return {
      shelf: [],
      progress: {},
      settings: {
        theme: 'dark',
        fontSize: 20,
        lineHeight: 1.95,
        fontFamily: 'serif',
        ttsRate: 1,
      },
      history: [],
    };
  }

  load() {
    if (this.data) return this.data;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...this.defaults(), ...raw };
    } catch (_) {
      this.data = this.defaults();
    }
    return this.data;
  }

  save(data) {
    this.data = { ...this.defaults(), ...(data || this.data) };
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    return true;
  }
}

module.exports = { Store };
