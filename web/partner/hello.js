addEventListener('flutter-first-frame', () => { const h = document.getElementById('hello'); h?.classList.add('gone'); setTimeout(() => h?.remove(), 400); });
