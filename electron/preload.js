'use strict';

// The only bridge between the page and the main process. File traffic goes
// through fetch() on lobotomy://; this is just sign-in and the machine list.
const { contextBridge, ipcRenderer } = require('electron');

const call = async (name, arg) => {
  const r = await ipcRenderer.invoke(name, arg);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

contextBridge.exposeInMainWorld('lobotomy', {
  desktop: true,
  account: () => call('account'),
  startSignIn: (email) => call('signin:start', { email }),
  sendEmailCode: () => call('signin:code'),
  finishSignIn: (fields) => call('signin:finish', fields),
  signOut: () => call('signout'),
  machines: () => call('machines'),
  pair: (link) => call('pair', { link }),
  forget: (id) => call('forget', { id }),
  disconnect: (id) => call('disconnect', { id }),
  openExternal: (url) => call('open-external', { url }),
  onMachines: (fn) => ipcRenderer.on('machines', (_e, list) => fn(list)),
});
