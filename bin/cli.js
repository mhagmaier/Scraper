#!/usr/bin/env node
// trawl <url> [--render] [--output markdown] [--country de] [--extract '{"title":"h1"}'] [--json] [-o file]
import fs from 'node:fs';
import { scrape, ScrapeError, browserPool } from '../src/index.js';

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.log(`usage: trawl <url> [options]
  --render                 use headless Chromium
  --output <fmt>           raw | html | text | markdown | json   (default raw)
  --extract <json>         CSS extract rules, e.g. '{"title":"h1","links":{"selector":"a","attr":"href","all":true}}'
  --country <cc>           geotarget (needs matching proxies)
  --premium | --ultra      use premium / ultra proxy tier
  --device mobile          mobile browser profile
  --session <id>           sticky proxy + cookies
  --wait-for <css>         wait for selector (implies --render)
  --wait <ms>              extra wait after load
  --scroll <n>             scroll n screens (implies --render)
  --screenshot [full]      save PNG (implies --render), use with -o
  --retries <n>  --timeout <ms>  --no-escalate
  --json                   print metadata envelope instead of body
  -o <file>                write body (or screenshot) to file`);
  process.exit(0);
}

const input = {};
let outFile, envelope = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const next = () => args[++i];
  if (!a.startsWith('-')) input.url = a;
  else if (a === '--render') input.render = true;
  else if (a === '--output') input.output = next();
  else if (a === '--extract') input.extract = next();
  else if (a === '--country') input.country_code = next();
  else if (a === '--premium') input.premium = true;
  else if (a === '--ultra') input.ultra_premium = true;
  else if (a === '--device') input.device_type = next();
  else if (a === '--session') input.session_number = next();
  else if (a === '--wait-for') input.wait_for_selector = next();
  else if (a === '--wait') input.wait = next();
  else if (a === '--scroll') input.scroll = next();
  else if (a === '--screenshot') input.screenshot = args[i + 1] === 'full' ? next() : true;
  else if (a === '--retries') input.retries = next();
  else if (a === '--timeout') input.timeout = next();
  else if (a === '--no-escalate') input.escalate = false;
  else if (a === '--allow-private') input.allowPrivate = true;
  else if (a === '--json') envelope = true;
  else if (a === '-o') outFile = next();
  else { console.error(`unknown option ${a}`); process.exit(2); }
}

try {
  const r = await scrape(input, { log: (e) => process.stderr.write(`[attempt ${e.attempt}] ${e.render ? 'render' : 'http'} tier=${e.tier} ${e.status ?? ''}${e.blocked ? ' BLOCKED ' + e.reason : ''}${e.error ? ' ERROR ' + e.error : ''} ${e.ms}ms\n`) });
  const payload = r.screenshot && !input.output ? r.screenshot : (input.extract && !input.output ? Buffer.from(JSON.stringify(r.data, null, 2)) : r.body);
  if (envelope) {
    const { body, screenshot, ...meta } = r;
    console.log(JSON.stringify({ ...meta, bodyBytes: body?.length }, null, 2));
  }
  if (outFile) fs.writeFileSync(outFile, payload);
  else if (!envelope) process.stdout.write(payload);
  process.exitCode = r.status >= 400 ? 1 : 0;
} catch (e) {
  console.error(e instanceof ScrapeError ? `error ${e.status}: ${e.message}` : e);
  process.exitCode = 1;
} finally {
  await browserPool.close();
}
