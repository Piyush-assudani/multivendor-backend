// npm run demo -- add 26.9124,75.7873   or   npm run demo -- remove
import { loadConfig } from '../src/config.js';
import { makeServices } from '../src/services.js';
import { makeDemo } from '../src/modules/demo.js';

const s = makeServices(loadConfig()), demo = makeDemo(s), [what, at] = process.argv.slice(2);
try { console.log(what === 'add' ? await demo.add(at ?? process.env.DEMO_AT) : what === 'remove' ? await demo.remove() : 'Say add or remove.'); } catch (e) { console.error(e.message); process.exitCode = 1; } finally { await s.close(); }
