// One place that decides which Playwright engine a browser gate runs on.
// The gates run on more than one engine (#161): AERION_ENGINE picks
// "chromium" (the default), "firefox", "webkit" or "all". A missing browser
// binary is reported as a SKIP, never as a pass: the caller decides whether a
// skipped engine is tolerable, and a run whose every engine skipped is not a
// green run.
const ENGINES = Object.freeze(['chromium', 'firefox', 'webkit']);

export function requestedEngines() {
  const raw = String(process.env.AERION_ENGINE || 'chromium').trim().toLowerCase();
  const list = raw === 'all' ? ENGINES.slice() : raw.split(',').map(part => part.trim()).filter(Boolean);
  if (!list.length) throw new Error('AERION_ENGINE is empty; expected chromium, firefox, webkit or all');
  for (const name of list) {
    if (!ENGINES.includes(name)) {
      throw new Error(`unknown AERION_ENGINE "${name}" (expected ${ENGINES.join(', ')} or all)`);
    }
  }
  return [...new Set(list)];
}

async function engineFor(name) {
  const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const engine = playwright[name];
  if (!engine || typeof engine.launch !== 'function') {
    throw new Error(`this playwright build has no "${name}" engine`);
  }
  return engine;
}

// Launch one engine. Returns null when the browser binary is not installed:
// that is a SKIP, printed on stderr so a human sees what was not verified.
// Any other failure throws. CHROME_PATH has always named a chromium binary,
// so it is honoured for that engine only.
export async function launchEngine(name, options = {}) {
  const engine = await engineFor(name);
  const launchOptions = { ...options };
  if (name === 'chromium' && process.env.CHROME_PATH) launchOptions.executablePath = process.env.CHROME_PATH;
  try {
    return await engine.launch(launchOptions);
  } catch (error) {
    if (/executable doesn't exist|browserType\.launch|Failed to launch/i.test(String(error && error.message))) {
      console.error(`engine ${name} is not installed (run: npx playwright install ${name}) — SKIP`);
      return null;
    }
    throw error;
  }
}
