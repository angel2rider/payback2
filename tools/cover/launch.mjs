import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const puppeteer = require("/Users/thegt/.npm/_npx/0f94ee7615faf582/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js");
// Offscreen, unfocused, and explicitly exempt from occlusion throttling: the
// window must never appear over the user's apps, but an occluded renderer would
// be backgrounded and throttle RAF/audio, which is exactly what these probes
// measure - so both properties are required, not one.
export const launch = () => puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: false,
  args: [
    "--no-sandbox",
    "--autoplay-policy=no-user-gesture-required",
    "--window-position=-4000,-4000",
    "--window-size=1280,760",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--no-first-run",
    "--no-default-browser-check",
  ],
  protocolTimeout: 900000,
});
