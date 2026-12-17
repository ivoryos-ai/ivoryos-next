'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DownloadCard, canOpen, cardFor, cardBounds } = require('../src/downloads');

const ids = (card) => card.actions.map((a) => a.id);

test('a saved CSV can be opened or shown in its folder', () => {
    const card = cardFor('completed', '/lab/ivoryos_data_7.csv', 'darwin');
    assert.equal(card.name, 'ivoryos_data_7.csv');
    assert.deepEqual(card.actions.map((a) => a.label), ['Open file', 'Show in Finder']);
    assert.equal(cardFor('completed', '/lab/a.csv', 'win32').actions[1].label, 'Show in Explorer');
});

test('a file that could run is only shown in its folder', () => {
    for (const name of ['deck.py', 'a.exe', 'a.command', 'a.html', 'results.csv.bat', 'noextension']) {
        assert.equal(canOpen(name), false, name);
        assert.deepEqual(ids(cardFor('completed', `/lab/${name}`)), ['reveal'], name);
    }
    assert.equal(canOpen('RESULTS.CSV'), true);
});

test('a cancelled save says nothing, a failed one says so and offers nothing', () => {
    assert.equal(cardFor('cancelled', ''), null);
    const failed = cardFor('interrupted', '/lab/a.csv');
    assert.equal(failed.error, true);
    assert.deepEqual(failed.actions, []);
});

test('the card stays inside a small window', () => {
    const b = cardBounds([1080, 600]);
    assert.ok(b.x + b.width <= 1080 && b.y + b.height <= 600);
    assert.deepEqual([cardBounds([100, 50]).x, cardBounds([100, 50]).y], [0, 0]);
});

/** The card with the Electron parts it touches faked, and what it did with them recorded. */
function harness({ openPath = async () => '' } = {}) {
    const did = [];
    const ipcMain = new EventEmitter();
    const children = [];
    const win = {
        isDestroyed: () => false, getContentSize: () => [1400, 900],
        contentView: {
            addChildView: (v) => { const i = children.indexOf(v); if (i >= 0) children.splice(i, 1); children.push(v); },
            removeChildView: (v) => { const i = children.indexOf(v); if (i >= 0) children.splice(i, 1); },
        },
    };
    class WebContentsView {
        constructor() {
            this.webContents = {
                isDestroyed: () => false, close: () => {}, setWindowOpenHandler: () => {},
                loadFile: async () => {}, send: (_channel, card) => did.push(['show', card.title]),
            };
        }
        setBackgroundColor() {}
        setBounds() {}
    }
    const shell = {
        showItemInFolder: (f) => did.push(['reveal', f]),
        openPath: (f) => { did.push(['open', f]); return openPath(f); },
    };
    const card = new DownloadCard({ WebContentsView, ipcMain, shell }, () => win);
    const session = new EventEmitter();
    card.watch(session);
    const download = async (state, file) => {
        const item = Object.assign(new EventEmitter(), { getSavePath: () => file, getFilename: () => path.basename(file) });
        session.emit('will-download', {}, item);
        item.emit('done', {}, state);
        await new Promise((r) => setImmediate(r));
    };
    const click = async (action, sender = card.view.webContents) => {
        ipcMain.emit('download-card:action', { sender }, action);
        await new Promise((r) => setImmediate(r));
    };
    return { card, did, children, download, click };
}

const saved = (name) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ivoryos-downloads-')), name);
    fs.writeFileSync(file, 'a,b\n1,2\n');
    return file;
};

test('Open file opens the saved file and the card goes', async () => {
    const h = harness();
    const file = saved('run.csv');
    await h.download('completed', file);
    assert.equal(h.children.length, 1);
    await h.click('open');
    assert.deepEqual(h.did, [['show', 'Saved'], ['open', file]]);
    assert.equal(h.children.length, 0);
});

test('only the card itself can ask, and it cannot open a script', async () => {
    const h = harness();
    const file = saved('deck.py');
    await h.download('completed', file);
    await h.click('reveal', { some: 'other page' });
    assert.deepEqual(h.did, [['show', 'Saved']]);
    await h.click('open');
    assert.deepEqual(h.did.at(-1), ['reveal', file]);
});

test('a file that cannot be opened, or is gone, is said on the card', async () => {
    const h = harness({ openPath: async () => 'no application' });
    const file = saved('run.csv');
    await h.download('completed', file);
    await h.click('open');
    assert.deepEqual(h.did.at(-1), ['show', 'No app could open this file']);
    fs.rmSync(file);
    await h.click('reveal');
    assert.deepEqual(h.did.at(-1), ['show', 'The file has been moved or deleted']);
});

test('a cancelled save shows no card, and a tab laid out later stays under it', async () => {
    const h = harness();
    await h.download('cancelled', '/lab/a.csv');
    assert.equal(h.children.length, 0);
    await h.download('completed', saved('run.csv'));
    h.children.push('a deck tab');
    h.card.layout();
    assert.equal(h.children.at(-1), h.card.view);
});
