'use strict';
// What happens after a file is saved from a page: a small card in the corner of the window saying
// so, with Open file and Show in Finder, which goes away by itself.
//
// A browser has its own download button; here the save dialog closed and nothing said where the
// file was or that it had been written. Every page the app shows (decks, Cloud, plugins) shares one
// session, so one listener covers them all and no export button had to change.
//
// The card is a small view of its own laid over the window. Drawn by the launcher page it would be
// under the open deck, whose page is a view laid over the launcher's (main.js layoutTabs). It has
// its own preload and is the only page its one message is accepted from, and it names no path: it
// can only ask to open or show the file it was last shown for.

const fs = require('node:fs');
const path = require('node:path');

// Files that open in a viewer or an editor. Anything else is only shown in its folder: opening a
// .py runs it on Windows, and a deck's script run by a double click would start its instruments.
const OPENS = new Set(['.csv', '.tsv', '.json', '.txt', '.log', '.md', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.xlsx']);
const canOpen = (file) => OPENS.has(path.extname(String(file)).toLowerCase());

/** What the system calls showing a file in its folder. */
function revealLabel(platform = process.platform) {
    if (platform === 'darwin') return 'Show in Finder';
    return platform === 'win32' ? 'Show in Explorer' : 'Show in folder';
}

/** What the card says for a download that ended, or null for one the person cancelled. */
function cardFor(state, file, platform = process.platform) {
    if (state === 'cancelled') return null;
    const name = path.basename(file || '') || 'The file';
    if (state !== 'completed') return { title: 'Could not save the file', name, error: true, actions: [] };
    return {
        title: 'Saved',
        name,
        actions: [
            ...(canOpen(file) ? [{ id: 'open', label: 'Open file' }] : []),
            { id: 'reveal', label: revealLabel(platform) },
        ],
    };
}

const WIDTH = 348;
const HEIGHT = 128;
const RIGHT = 4;
const ABOVE_QUEUE = 52; // a deck page's queue button sits in this corner; the card goes above it

/** Where the card goes in a window of this size. */
const cardBounds = ([width, height]) => ({
    x: Math.max(0, width - WIDTH - RIGHT),
    y: Math.max(0, height - HEIGHT - ABOVE_QUEUE),
    width: WIDTH,
    height: HEIGHT,
});

class DownloadCard {
    /**
     * @param {object} electron  `{ WebContentsView, ipcMain, shell }`
     * @param {() => import('electron').BrowserWindow | null} window  the window to show it in
     */
    constructor({ WebContentsView, ipcMain, shell }, window) {
        this.WebContentsView = WebContentsView;
        this.shell = shell;
        this.window = window;
        this.view = null;
        this.file = null;
        this.shown = false;
        ipcMain.on('download-card:action', (event, action) => {
            if (this.view && event.sender === this.view.webContents) this.act(action);
        });
    }

    /** Listen to a session's downloads. The save dialog stays Electron's own. */
    watch(session) {
        session.on('will-download', (_event, item) => {
            item.once('done', (_e, state) => this.ended(state, item.getSavePath() || item.getFilename()));
        });
    }

    ended(state, file) {
        const card = cardFor(state, file);
        if (!card) return;
        this.file = state === 'completed' ? file : null;
        this.show(card);
    }

    show(card) {
        const win = this.window();
        if (!win || win.isDestroyed()) return;
        if (!this.view || this.view.webContents.isDestroyed()) {
            const view = new this.WebContentsView({
                webPreferences: { preload: path.join(__dirname, 'downloadCardPreload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
            });
            view.setBackgroundColor('#00000000'); // its rounded corners show what is behind them
            view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            this.view = view;
            this.loaded = view.webContents.loadFile(path.join(__dirname, 'downloadCard.html'));
        }
        const { view } = this;
        this.loaded.then(() => {
            if (view.webContents.isDestroyed()) return;
            view.webContents.send('download-card:show', card);
            this.shown = true;
            this.layout();
        }).catch(() => {});
    }

    /** Over whatever tab is open, which may have just been laid over it. */
    layout() {
        const win = this.window();
        if (!this.shown || !this.view || !win || win.isDestroyed()) return;
        win.contentView.addChildView(this.view); // again moves it to the top
        this.view.setBounds(cardBounds(win.getContentSize()));
    }

    hide() {
        this.shown = false;
        const win = this.window();
        if (win && !win.isDestroyed() && this.view) win.contentView.removeChildView(this.view);
    }

    /** The window closed: its views go with it, and the next download makes a new card. */
    closed() {
        this.shown = false;
        if (this.view && !this.view.webContents.isDestroyed()) this.view.webContents.close();
        this.view = null;
    }

    async act(action) {
        const { file } = this;
        if ((action !== 'open' && action !== 'reveal') || !file) return this.hide();
        const name = path.basename(file);
        if (!fs.existsSync(file)) return this.show({ title: 'The file has been moved or deleted', name, error: true, actions: [] });
        if (action === 'reveal' || !canOpen(file)) {
            this.shell.showItemInFolder(file);
            return this.hide();
        }
        // An empty answer is success; anything else is why (usually no app for this kind of file).
        const problem = await this.shell.openPath(file);
        if (this.file !== file) return undefined; // another download took the card meanwhile
        if (problem) return this.show({ title: 'No app could open this file', name, error: true, actions: [{ id: 'reveal', label: revealLabel() }] });
        return this.hide();
    }
}

module.exports = { DownloadCard, canOpen, cardFor, cardBounds, revealLabel };
