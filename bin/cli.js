#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');
const COMMAND_NAME = 'claude-statusline';

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
}

function writeSettings(settings) {
  const dir = path.dirname(SETTINGS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n');
}

function doInit() {
  const settings = readSettings();
  const existing = settings.statusLine;
  if (
    existing &&
    existing.type === 'command' &&
    typeof existing.command === 'string' &&
    existing.command.includes(COMMAND_NAME)
  ) {
    console.log(`\u2713 ${COMMAND_NAME} already wired in ${SETTINGS_PATH}`);
    return;
  }
  if (existing) {
    console.log(`! Existing statusLine found in ${SETTINGS_PATH}:`);
    console.log('  ' + JSON.stringify(existing));
    console.log('  Overwriting to point at ' + COMMAND_NAME + '.');
  }
  settings.statusLine = { type: 'command', command: COMMAND_NAME };
  writeSettings(settings);
  console.log(`\u2713 Wired ${COMMAND_NAME} into ${SETTINGS_PATH}`);
  console.log('  Open a new Claude Code session (or /reload) to see it.');
}

function doUninstall() {
  const settings = readSettings();
  const existing = settings.statusLine;
  if (
    !existing ||
    existing.type !== 'command' ||
    typeof existing.command !== 'string' ||
    !existing.command.includes(COMMAND_NAME)
  ) {
    console.log(`- ${COMMAND_NAME} is not wired in ${SETTINGS_PATH}; nothing to do.`);
    return;
  }
  delete settings.statusLine;
  writeSettings(settings);
  console.log(`\u2713 Removed ${COMMAND_NAME} from ${SETTINGS_PATH}`);
}

function showHelp() {
  const msg = [
    'claude-statusline — rich statusline for Claude Code',
    '',
    'Usage:',
    '  claude-statusline init       Wire into ~/.claude/settings.json',
    '  claude-statusline uninstall  Remove from ~/.claude/settings.json',
    '  claude-statusline chart      Open a chart of logged limit usage (--no-open: just write it)',
    '  claude-statusline --version  Show version',
    '',
    'Normally invoked by Claude Code with stdin piped in. Run `init` once',
    'and Claude Code will call it automatically for each render.',
  ].join('\n');
  process.stdout.write(msg + '\n');
}

function showVersion() {
  const pkg = require('../package.json');
  process.stdout.write(pkg.version + '\n');
}

const arg = process.argv[2];

if (arg === 'init') {
  doInit();
} else if (arg === 'uninstall') {
  doUninstall();
} else if (arg === 'chart') {
  require('../src/chart').runChart({ open: !process.argv.includes('--no-open') });
} else if (arg === '--version' || arg === '-v') {
  showVersion();
} else if (arg === '--help' || arg === '-h') {
  showHelp();
} else if (process.stdin.isTTY && !arg) {
  showHelp();
} else {
  const { render } = require('../src/statusline');
  render();
}
