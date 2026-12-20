const { app, BrowserWindow, ipcMain, desktopCapturer, session, shell, net } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const HELPER = path.join(__dirname, '..', 'helper.exe');
let win = null;
let captureProc = null;
let wantedSourceId = null;
const knownPids = new Set(); // pids vistos no list-sources (validacao do start-audio)
let captureWantedPid = null; // pid que deveria estar capturando (null = parado de proposito)
let captureRestarts = 0;
let pcmLeftover = Buffer.alloc(0);

function validSender(e){
  try {
    const url = e && e.senderFrame && e.senderFrame.url;
    return typeof url === 'string' && url.startsWith('file://') && url.includes('index.html');
  } catch { return false; }
}
function sendLog(msg){
  if (win && !win.isDestroyed()) win.webContents.send('helper-log', msg);
}

function createWindow() {
  win = new BrowserWindow({
    width: 980, height: 820, resizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: '#0b0d11', title: 'TELA PRIVE', icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string' && url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Renderer nunca navega pra fora do arquivo do app (senao herdaria o window.prive)
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://') || !url.includes('index.html')) e.preventDefault();
  });
  win.webContents.on('will-attach-webview', e => e.preventDefault());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
  // Video da janela/tela escolhida no nosso seletor, sem picker do sistema.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer.getSources({ types: ['window', 'screen'] }).then(sources => {
      const src = sources.find(s => s.id === wantedSourceId);
      if (!src) { callback({}); return; } // nunca cair em outra janela sem avisar
      callback({ video: src }); // sem audio daqui: o audio vem do helper nativo
    }).catch(() => callback({}));
  });
  createWindow();
  checkForUpdate();
  });
}

// Atualizacao automatica ASSINADA: so aceita arquivos com assinatura valida
// da chave do TELA PRIVE (a chave privada nunca vai no programa nem no site).
const UPDATE_PUBKEY = 'MCowBQYDK2VwAyEA8nxwUhD9FEi9mtNCa6j5B+VEm5ADGYyWO0rL1IO4VHw=';
async function checkForUpdate() {
  try {
    const base = 'https://playprive.github.io/update/';
    const localFile = path.join(__dirname, 'update.json');
    let local = 0;
    try { local = JSON.parse(fs.readFileSync(localFile, 'utf8')).version || 0; } catch {}
    const r = await net.fetch(base + 'manifest.json?t=' + Date.now());
    if (!r.ok) return;
    const manifest = await r.json();
    if (!manifest.version || manifest.version <= local || !manifest.files || !manifest.signature) return;
    const names = ['index.html', 'main.js', 'preload.js'];
    const canonical = [manifest.version, ...names.map(n => n + ':' + (manifest.files[n] || ''))].join(String.fromCharCode(10));
    const pub = crypto.createPublicKey({ key: Buffer.from(UPDATE_PUBKEY, 'base64'), format: 'der', type: 'spki' });
    if (!crypto.verify(null, Buffer.from(canonical), pub, Buffer.from(manifest.signature, 'base64'))) return;
    const downloaded = {};
    for (const name of names) {
      const f = await net.fetch(base + name + '?t=' + Date.now());
      if (!f.ok) return;
      const buf = Buffer.from(await f.arrayBuffer());
      if (crypto.createHash('sha256').update(buf).digest('hex') !== manifest.files[name]) return;
      downloaded[name] = buf;
    }
    for (const name of names) fs.writeFileSync(path.join(__dirname, name), downloaded[name]);
    fs.writeFileSync(localFile, JSON.stringify({ version: manifest.version }));
    app.relaunch(); app.exit(0);
  } catch {}
}
app.on('window-all-closed', () => { stopCapture(); app.quit(); });

// Lista janelas (helper nativo: hwnd+pid+titulo+exe) e telas (Electron)
ipcMain.handle('list-sources', async (e) => {
  if (!validSender(e)) return { windows: [], screens: [] };
  const windows = await new Promise(resolve => {
    execFile(HELPER, ['list'], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err) return resolve([]);
      try { resolve(JSON.parse(stdout)); } catch { resolve([]); }
    });
  });
  let screens = [];
  try {
    const srcs = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 320, height: 180 } });
    screens = srcs.map(s => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() }));
  } catch {}
  // miniaturas das janelas casando pelo hwnd
  try {
    const srcs = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 320, height: 180 } });
    const byId = new Map(srcs.map(s => [s.id, s.thumbnail.toDataURL()]));
    for (const w of windows) w.thumb = byId.get(`window:${w.hwnd}:0`) || null;
  } catch {}
  for (const w of windows) if (Number.isInteger(w.pid) && w.pid > 0) knownPids.add(w.pid);
  return { windows, screens };
});

ipcMain.handle('set-window-live', (e, live) => {
  if (!validSender(e) || !win || win.isDestroyed()) return false;
  const on = live === true;
  win.setResizable(on); win.setMaximizable(on); win.setFullScreenable(on);
  if (!on){
    if (win.isFullScreen()) win.setFullScreen(false);
    if (win.isMaximized()) win.unmaximize();
    win.setSize(980, 820); win.center();
  }
  return true;
});
ipcMain.handle('set-source', (e, id) => { if (!validSender(e)) return false; wantedSourceId = typeof id === 'string' ? id : null; return true; });

// Audio so do processo do jogo: helper.exe capture <pid> -> PCM no stdout -> renderer
function spawnCapture(pid){
  pcmLeftover = Buffer.alloc(0);
  const proc = spawn(HELPER, ['capture', String(pid)], { windowsHide: true });
  captureProc = proc;
  proc.stdout.on('data', chunk => {
    if (captureProc !== proc) return; // processo velho nao intercala PCM no novo
    // stdout entrega bytes arbitrarios: so manda frames inteiros (multiplo de 4)
    let buf = pcmLeftover.length ? Buffer.concat([pcmLeftover, chunk]) : chunk;
    const usable = buf.length - (buf.length % 4);
    pcmLeftover = usable < buf.length ? Buffer.from(buf.subarray(usable)) : Buffer.alloc(0);
    if (!usable) return;
    buf = buf.subarray(0, usable);
    if (win && !win.isDestroyed())
      win.webContents.send('audio-pcm', buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  });
  proc.stderr.on('data', d => sendLog(d.toString()));
  proc.on('exit', code => {
    if (captureProc === proc) captureProc = null;
    if (captureWantedPid === pid) {
      // morreu sem ninguem mandar parar
      if (captureRestarts < 1) {
        captureRestarts++;
        sendLog('O audio caiu (codigo ' + code + '), tentando reiniciar uma vez...');
        setTimeout(() => { if (captureWantedPid === pid && !captureProc) spawnCapture(pid); }, 600);
      } else {
        sendLog('O audio parou e nao voltou. Encerra e comeca a transmissao de novo.');
      }
    } else {
      sendLog('helper encerrou (codigo ' + code + ')');
    }
  });
  proc.on('error', err => sendLog('helper nao abriu: ' + err.message));
  return proc;
}
function stopCapture(){
  captureWantedPid = null;
  const proc = captureProc;
  captureProc = null;
  pcmLeftover = Buffer.alloc(0);
  if (!proc) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    proc.once('exit', finish);
    try { proc.kill(); } catch { finish(); }
    setTimeout(finish, 2000); // nao trava pra sempre se o exit nao vier
  });
}
ipcMain.handle('start-audio', async (e, pid) => {
  if (!validSender(e)) return false;
  if (!Number.isInteger(pid) || pid <= 0 || !knownPids.has(pid)) {
    sendLog('Audio nao iniciado: processo nao esta na lista de janelas. Atualiza a lista e escolhe de novo.');
    return false;
  }
  await stopCapture(); // espera o helper antigo sair: nunca dois vivos
  captureWantedPid = pid;
  captureRestarts = 0;
  spawnCapture(pid);
  return true;
});
ipcMain.handle('stop-audio', async (e) => { if (!validSender(e)) return false; await stopCapture(); return true; });
