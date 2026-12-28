// Loaded only by the disposable DSH subprocess, after dependencies are installed.
import net from 'node:net'
const local = h => !h || ['localhost', '::1', '[::1]', '127.0.0.1'].includes(h)
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0] : args
  const host = typeof opts[0] === 'object' ? opts[0].host : typeof opts[0] === 'number' && typeof opts[1] === 'string' ? opts[1] : undefined
  if (!local(host)) throw Error('External socket blocked during offline test')
  return Reflect.apply(connect, this, args)
}
const fetchLocal = globalThis.fetch
globalThis.fetch = (req,...opts) => {
  if (!local(new URL(req?.url ?? req).hostname)) throw Error('External HTTP blocked during offline test')
  return fetchLocal(req,...opts)
}
