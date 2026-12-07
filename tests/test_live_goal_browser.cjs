// CHROMIUM_EXECUTABLE=/usr/bin/chromium node tests/test_live_goal_browser.cjs
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const vm = require('node:vm');
const { setTimeout: sleep } = require('node:timers/promises');

const fixture = String.raw`
import asyncio, sys
from slbot.connectors.platforms import twitch_events
from slbot.connectors.tiktok import normalize_tikfinity
from slbot.core.config import Config
from slbot.core.events import Event
from slbot.runtime import Runtime

async def main():
    rt = Runtime(config=Config.defaults(), port=0)
    await rt._startup()
    print(rt.port, flush=True)
    try:
        while raw := await asyncio.to_thread(sys.stdin.readline):
            command = raw.strip()
            if command == "events":
                tiktok = rt.connectors["tiktok"]
                twitch = rt.connectors["twitch"]
                like = Event("tiktok", "like", data={"count": 4, "total": 100})
                bridge = normalize_tikfinity({"event": "like", "data": {"likeCount": 6}})
                cheer = twitch_events("channel.cheer", {"bits": 50})
                for _ in range(2):
                    await tiktok._publish(like, "direct-1", metrics_only=True)
                    await tiktok._publish(bridge, "bridge-1")
                    await twitch.publish("cheer-1", cheer)
                await rt.bus.publish(Event("tiktok", "gift", data={"count": 3}))
            elif command == "demo":
                await rt.preview_overlay("live-goal")
            elif command == "during-demo":
                await rt.connectors["twitch"].publish("cheer-2", twitch_events("channel.cheer", {"bits": 25}))
            print("OK", flush=True)
    finally:
        await rt._shutdown()

asyncio.run(main())
`;

// Node mode exercises the production SDK and overlay JS against actual WebSockets.
// It does not check layout, rendering, or OBS compatibility.
function nodePages() {
  const pages = [];
  return {
    async newPage() {
      let url, socket;
      const nodes = {title: {}, total: {}, progress: {}};
      const timers = new Set();
      // Capture sockets and timers so closing this simulated page does not reconnect.
      const close = () => {
        if (socket) {
          socket.onclose = null;
          socket.close();
        }
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
      };
      const page = {
        async goto(next) {
          close();
          url = new URL(next);
          nodes.title.textContent = nodes.total.textContent = '';
          const scripts = await Promise.all(['/sdk/overlay-sdk.js', '/overlay/live-goal/script.js'].map(
            async route => {
              const response = await fetch(new URL(route, url));
              assert.equal(response.status, 200);
              return response.text();
            }));
          const window = {location: url};
          const context = vm.createContext({
            window, URLSearchParams, clearTimeout, console,
            setTimeout(callback, delay) {
              const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
              timers.add(timer);
              return timer;
            },
            WebSocket: function (endpoint) { return socket = new WebSocket(endpoint); },
            document: {
              documentElement: {style: {setProperty() {}}},
              getElementById: id => nodes[id],
              querySelector: selector => nodes[selector.slice(1)],
            },
          });
          vm.runInContext(scripts[0], context);
          context.SLB = window.SLB;
          vm.runInContext(scripts[1], context);
          page.context = context;
        },
        reload() { return page.goto(url); },
        async waitForFunction(fn, arg, {timeout}) {
          page.context.argument = arg;
          const deadline = Date.now() + timeout;
          while (!vm.runInContext('(' + fn + ')(argument)', page.context)) {
            if (Date.now() >= deadline) throw new Error('Overlay state not reached: ' + arg);
            await sleep(20);
          }
        },
        locator(selector) { return {textContent: () => nodes[selector.slice(1)].textContent}; },
        close,
      };
      pages.push(page);
      return page;
    },
    async close() { pages.forEach(page => page.close()); },
  };
}

(async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'slb-live-goal-'));
  const server = spawn(process.env.PYTHON || 'python3', ['-u', '-c', fixture], {
    cwd: path.resolve(__dirname, '..'),
    env: {...process.env, SLB_CONFIG_DIR: tmp, SLB_DATA_DIR: tmp},
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(server, 'exit');
  const lines = createInterface({input: server.stdout})[Symbol.asyncIterator]();
  let browser;
  const command = async (value) => {
    server.stdin.write(value + '\n');
    assert.equal((await lines.next()).value, 'OK');
  };
  const expectTotal = (page, total) => page.waitForFunction(
    text => document.querySelector('#total')?.textContent === text, total, {timeout: 7000});
  try {
    const port = Number((await lines.next()).value);
    assert(port > 0);
    const nodeOnly = process.argv.includes('--node');
    browser = nodeOnly ? nodePages() : await require('playwright').chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
    });
    const likes = await browser.newPage();
    const bits = await browser.newPage();
    const legacy = await browser.newPage();
    const url = `http://127.0.0.1:${port}/overlay/live-goal/`;
    await Promise.all([
      likes.goto(url + '?' + new URLSearchParams({metric: 'Likes de TikTok', target: 100})),
      bits.goto(url + '?' + new URLSearchParams({metric: 'Bits de Twitch', target: 200})),
      legacy.goto(url),
    ]);
    await Promise.all([expectTotal(likes, '0 / 100'), expectTotal(bits, '0 / 200'), expectTotal(legacy, '0 / 25')]);
    await command('events');
    await Promise.all([expectTotal(likes, '10 / 100'), expectTotal(bits, '50 / 200'), expectTotal(legacy, '3 / 25')]);
    await command('demo');
    await bits.waitForFunction(() => document.querySelector('#title')?.textContent.includes('(prueba)'),
      null, {timeout: 4000});
    await command('during-demo');
    await expectTotal(bits, '75 / 200');
    assert.equal(await bits.locator('#title').textContent(), 'Meta de Bits de Twitch');
    await Promise.all([likes.reload(), bits.reload(), legacy.reload()]);
    await Promise.all([expectTotal(likes, '10 / 100'), expectTotal(bits, '75 / 200'), expectTotal(legacy, '3 / 25')]);
    console.log('TikTok likes, Twitch Bits and the legacy goal stayed independent in ' +
      (nodeOnly ? 'three Node DOM fixtures with real WebSockets.' : 'three Chromium pages.'));
  } finally {
    await browser?.close();
    server.stdin.end();
    await exited;
    await rm(tmp, {recursive: true, force: true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
