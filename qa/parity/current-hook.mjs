import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
const root = pathToFileURL(process.env.TRIAL_ROOT+'/')
const tests = new URL('../scenarios/',import.meta.url).href
registerHooks({resolve(spec,context,next) {
 if((context.parentURL?.startsWith(tests)||context.parentURL?.startsWith(new URL('./',import.meta.url).href)) && /^\.\.\/\.\.\/(?:index|bridge\/(?:process|host))\.js$/.test(spec))
  return {url:new URL(spec.replace(/^\.\.\/\.\.\//,''),root).href,shortCircuit:true}
 return next(spec,context)
}})
