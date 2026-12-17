'use strict';
// Draws the download card (downloads.js, downloadCard.html) and reports what was clicked. The page
// has no script of its own, and file names are set as text, never as HTML.
const { ipcRenderer } = require('electron');

const STAYS_MS = 8000;
let timer = null;
const act = (action) => ipcRenderer.send('download-card:action', action);
const leaveSoon = () => { clearTimeout(timer); timer = setTimeout(() => act('dismiss'), STAYS_MS); };

ipcRenderer.on('download-card:show', (_event, card) => {
    const $ = (id) => document.getElementById(id);
    $('card').classList.toggle('error', !!card.error);
    $('title').textContent = card.title;
    $('name').textContent = card.name;
    $('name').title = card.name;
    $('actions').replaceChildren(...card.actions.map(({ id, label }, i) => {
        const button = document.createElement('button');
        button.textContent = label;
        if (i === 0) button.className = 'primary';
        button.addEventListener('click', () => act(id));
        return button;
    }));
    leaveSoon();
});

window.addEventListener('DOMContentLoaded', () => {
    const card = document.getElementById('card');
    // It stays while the pointer is on it.
    card.addEventListener('mouseenter', () => clearTimeout(timer));
    card.addEventListener('mouseleave', leaveSoon);
    document.getElementById('close').addEventListener('click', () => act('dismiss'));
});
