import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('updatePrompt', {
  ready: () => ipcRenderer.send('update-confirm:ready'),
  answer: (install: boolean) => ipcRenderer.send('update-confirm:answer', install === true),
})
