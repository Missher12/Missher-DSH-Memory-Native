/** Keep large derived index builds and writes off the host event loop. */
import { parentPort, workerData } from 'node:worker_threads'
import { buildBackgroundCache } from './startup.js'

const result = buildBackgroundCache(workerData)
if (result) parentPort.postMessage(result)
